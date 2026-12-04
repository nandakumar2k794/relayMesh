import { readdirSync, readFileSync, statSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  openStorage,
  type Bundle,
  type DeliveryReceipt,
  type NodeId,
  type OutgoingQueueRow,
  type OutgoingState,
  type Storage,
} from "@relaymesh/core";
import { OutcomeLedger } from "../outcome-ledger.js";
import { guardedRecoverInFlight, reconstructProtectedEntries } from "../recovery.js";
import { fakeNodeId, makeBundle, makeReceipt } from "./helpers/bundles.js";
import { createFailingStorage, type FailingStorage } from "./helpers/failing-storage.js";
import { createManualClock } from "./helpers/manual-clock.js";
import { createRecordingLogger, type RecordingLogger } from "./helpers/recording-logger.js";
import { createTempDir, type TempDir } from "./helpers/temp.js";

const LOCAL = fakeNodeId(1);
const PEER_B = fakeNodeId(2);
const PEER_C = fakeNodeId(3);
const SECRET_PAYLOAD = "DISTINCTIVE-PAYLOAD-9a7c";

let dir: TempDir;
let real: Storage;
let fs: FailingStorage;
let ledger: OutcomeLedger;
let logger: RecordingLogger;
const clock = createManualClock();

beforeEach(async () => {
  dir = await createTempDir();
  const opened = openStorage({ path: dir.file("node.db"), localNodeId: LOCAL });
  if (!opened.ok) throw new Error(`openStorage failed: ${opened.error.kind}`);
  real = opened.value;
  fs = createFailingStorage(real);
  ledger = new OutcomeLedger();
  logger = createRecordingLogger();
});

afterEach(async () => {
  real.close();
  await dir.cleanup();
});

function row(state: OutgoingState, nextHop: NodeId = PEER_B): Bundle {
  const bundle = makeBundle({ originNodeId: LOCAL, destinationNodeId: nextHop, payload: { text: SECRET_PAYLOAD } });
  const e = real.enqueueOutgoing(bundle, nextHop);
  if (!e.ok) throw new Error(`enqueueOutgoing failed: ${e.error.kind}`);
  if (state !== "pending") {
    const u = real.updateOutgoingState(bundle.messageId, { state, attemptCount: 2, nextAttemptAt: 777 });
    if (!u.ok) throw new Error(`updateOutgoingState failed: ${u.error.kind}`);
  }
  return bundle;
}

function store(receipt: DeliveryReceipt): void {
  const r = real.appendDeliveryReceipt(receipt);
  if (!r.ok) throw new Error(`appendDeliveryReceipt failed: ${r.error.kind}`);
}

function rows(): OutgoingQueueRow[] {
  const r = real.listOutgoing();
  if (!r.ok) throw new Error("listOutgoing failed");
  return r.value;
}

function stateOf(b: Bundle): OutgoingQueueRow {
  const found = rows().find((r) => r.messageId === b.messageId);
  if (found === undefined) throw new Error("row missing");
  return found;
}

function run(isSenderActive: () => boolean = () => false) {
  return guardedRecoverInFlight(fs.storage, ledger, clock.now, logger, isSenderActive);
}

function createProtected(b: Bundle, history: "pending" | "completed" = "pending"): DeliveryReceipt {
  const receipt = makeReceipt({ messageId: b.messageId, issuingNodeId: PEER_B });
  ledger.create({
    messageId: b.messageId,
    outcome: { kind: "success", receipt, nextHopNodeId: PEER_B },
    ops: { receiptPersistence: "completed", historyPersistence: history, stateUpdate: "pending" },
  });
  return receipt;
}

describe("guardedRecoverInFlight", () => {
  it("runs with recovered 0 when no row is in_flight", () => {
    row("pending");
    expect(run()).toEqual({ ran: true, recovered: 0 });
    expect(fs.callCount("recoverInFlight")).toBe(1);
  });

  it("resets unprotected in_flight rows (no receipt, wrong issuer, destination receipt) and keeps attempt data", () => {
    const none = row("in_flight");
    const wrongIssuer = row("in_flight");
    store(makeReceipt({ messageId: wrongIssuer.messageId, issuingNodeId: PEER_C }));
    const destination = row("in_flight");
    store(makeReceipt({ messageId: destination.messageId, issuingNodeId: PEER_B, receiptType: "destination" }));

    expect(run()).toEqual({ ran: true, recovered: 3 });
    for (const b of [none, wrongIssuer, destination]) {
      expect(stateOf(b)).toMatchObject({ state: "pending", attemptCount: 2, nextAttemptAt: 777 });
    }
    expect(ledger.entries()).toEqual([]);
    expect(fs.callCount("recoverInFlight")).toBe(1);
  });

  it("blocks and reconstructs an entry when a valid receipt is in storage but the ledger is empty", () => {
    const b = row("in_flight");
    store(makeReceipt({ messageId: b.messageId, issuingNodeId: PEER_B }));
    expect(ledger.entries()).toEqual([]);

    expect(run()).toEqual({ ran: false, reason: "protected_entries" });
    expect(fs.callCount("recoverInFlight")).toBe(0);
    expect(stateOf(b).state).toBe("in_flight");
    expect(ledger.isProtected(b.messageId)).toBe(true);
  });

  it("blocks for an already protected ledger entry and leaves it and its progress untouched", () => {
    const b = row("in_flight");
    store(makeReceipt({ messageId: b.messageId, issuingNodeId: PEER_B }));
    createProtected(b, "completed");
    const before = ledger.entries();

    expect(run()).toEqual({ ran: false, reason: "protected_entries" });
    expect(fs.callCount("recoverInFlight")).toBe(0);
    expect(ledger.entries()).toEqual(before);
    expect(stateOf(b).state).toBe("in_flight");
  });

  it("blocks a mixed set and leaves the unprotected row in_flight too", () => {
    const prot = row("in_flight");
    store(makeReceipt({ messageId: prot.messageId, issuingNodeId: PEER_B }));
    const bare = row("in_flight");
    const before = rows();

    expect(run()).toEqual({ ran: false, reason: "protected_entries" });
    expect(fs.callCount("recoverInFlight")).toBe(0);
    expect(stateOf(bare).state).toBe("in_flight");
    expect(rows()).toEqual(before);
    expect(ledger.entries().map((e) => e.messageId)).toEqual([prot.messageId]);
  });

  it("writes nothing to storage while blocked", () => {
    const b = row("in_flight");
    store(makeReceipt({ messageId: b.messageId, issuingNodeId: PEER_B }));
    row("in_flight");
    fs.resetCounts();

    run();

    const writes = fs.methodOrder().filter((m) => m !== "listOutgoing" && m !== "getDeliveryReceipts");
    expect(writes).toEqual([]);
  });

  it("blocks with scan_error when listOutgoing fails and does not call recoverInFlight", () => {
    row("in_flight");
    fs.fail("listOutgoing", { always: true, error: { kind: "io", path: "x", cause: "boom" } });

    expect(run()).toEqual({ ran: false, reason: "scan_error", error: { step: "listOutgoing", kind: "io" } });
    expect(fs.callCount("recoverInFlight")).toBe(0);
    expect(ledger.entries()).toEqual([]);
  });

  it("blocks with scan_error when getDeliveryReceipts fails and does not call recoverInFlight", () => {
    const b = row("in_flight");
    fs.fail("getDeliveryReceipts", { always: true });

    expect(run()).toEqual({
      ran: false,
      reason: "scan_error",
      error: { step: "getDeliveryReceipts", kind: "io", messageId: b.messageId },
    });
    expect(fs.callCount("recoverInFlight")).toBe(0);
    expect(stateOf(b).state).toBe("in_flight");
  });

  it("reports a recoverInFlight storage failure without throwing and leaves the ledger unchanged", () => {
    const b = row("in_flight");
    fs.fail("recoverInFlight", { always: true, error: { kind: "io", path: "x", cause: "boom" } });
    const before = ledger.entries();

    expect(run()).toEqual({ ran: false, reason: "recover_error", error: "io" });
    expect(fs.callCount("recoverInFlight")).toBe(1);
    expect(ledger.entries()).toEqual(before);
    expect(stateOf(b).state).toBe("in_flight");
  });

  it("does not throw when recoverInFlight itself throws", () => {
    row("in_flight");
    fs.override("recoverInFlight", { calls: [1], result: undefined });
    // result undefined makes `.ok` access throw inside the guard
    expect(run()).toEqual({ ran: false, reason: "recover_error" });
  });

  it("calls recoverInFlight at most once and only after the scan", () => {
    row("in_flight");
    run();
    const order = fs.methodOrder();
    expect(order.filter((m) => m === "recoverInFlight")).toHaveLength(1);
    expect(order.indexOf("recoverInFlight")).toBe(order.length - 1);
    expect(order[0]).toBe("listOutgoing");
  });

  it("never retires or resets protected entries across repeated calls", () => {
    const b = row("in_flight");
    store(makeReceipt({ messageId: b.messageId, issuingNodeId: PEER_B }));
    run();
    ledger.markOpCompleted(b.messageId, "historyPersistence");
    const before = ledger.entries();
    run();
    run();
    expect(ledger.entries()).toEqual(before);
    expect(fs.callCount("recoverInFlight")).toBe(0);
  });

  it("logs no payload", () => {
    const b = row("in_flight");
    store(makeReceipt({ messageId: b.messageId, issuingNodeId: PEER_B }));
    run();
    expect(logger.records.length).toBeGreaterThan(0);
    expect(logger.contains(SECRET_PAYLOAD)).toBe(false);
  });
});

describe("guardedRecoverInFlight isSenderActive", () => {
  it("returns sender_active with zero storage calls when no protected entry exists and rows stay in_flight", () => {
    const a = row("in_flight");
    const b = row("in_flight");
    fs.resetCounts();

    expect(run(() => true)).toEqual({ ran: false, reason: "sender_active" });
    expect(fs.methodOrder()).toEqual([]);
    expect(stateOf(a).state).toBe("in_flight");
    expect(stateOf(b).state).toBe("in_flight");
    expect(ledger.entries()).toEqual([]);
  });

  it("returns sender_active, not protected_entries, when protected entries exist (activity check wins)", () => {
    const b = row("in_flight");
    store(makeReceipt({ messageId: b.messageId, issuingNodeId: PEER_B }));
    createProtected(b);
    const before = ledger.entries();
    fs.resetCounts();

    expect(run(() => true)).toEqual({ ran: false, reason: "sender_active" });
    expect(fs.methodOrder()).toEqual([]);
    expect(ledger.entries()).toEqual(before);
    expect(stateOf(b).state).toBe("in_flight");
  });

  it("treats a throwing predicate as active and does not throw", () => {
    row("in_flight");
    fs.resetCounts();

    expect(
      run(() => {
        throw new Error("predicate boom");
      }),
    ).toEqual({ ran: false, reason: "sender_active" });
    expect(fs.methodOrder()).toEqual([]);
  });

  it("proceeds to the scan and recovery when the predicate returns false", () => {
    const b = row("in_flight");
    fs.resetCounts();

    expect(run(() => false)).toEqual({ ran: true, recovered: 1 });
    expect(fs.methodOrder()[0]).toBe("listOutgoing");
    expect(stateOf(b).state).toBe("pending");
  });

  it("evaluates the predicate before any storage call", () => {
    row("in_flight");
    fs.resetCounts();
    let callsAtPredicate = -1;

    run(() => {
      callsAtPredicate = fs.methodOrder().length;
      return false;
    });

    expect(callsAtPredicate).toBe(0);
    expect(fs.methodOrder().length).toBeGreaterThan(0);
  });
});

describe("single call site of recoverInFlight", () => {
  it("appears only in recovery.ts among non-test sources", () => {
    const srcDir = join(dirname(fileURLToPath(import.meta.url)), "..");
    const files: string[] = [];
    const walk = (d: string): void => {
      for (const name of readdirSync(d)) {
        const p = join(d, name);
        if (statSync(p).isDirectory()) {
          if (name !== "__tests__") walk(p);
        } else if (name.endsWith(".ts") && !name.endsWith(".test.ts")) files.push(p);
      }
    };
    walk(srcDir);
    const code = (f: string): string =>
      readFileSync(f, "utf8")
        .replace(/\/\*[\s\S]*?\*\//g, "")
        .replace(/^\s*\/\/.*$/gm, "");
    const calls = (f: string): number => (code(f).match(/\.recoverInFlight\(/g) ?? []).length;
    const withCall = files.filter((f) => calls(f) > 0);
    expect(withCall.map((f) => f.replace(/\\/g, "/").split("/").pop())).toEqual(["recovery.ts"]);
    expect(calls(join(srcDir, "recovery.ts"))).toBe(1);
  });
});

describe("guardedRecoverInFlight additional guard behavior", () => {
  it("blocks on a ledger-only protected entry (no stored receipt, no scan finding) and calls no write", () => {
    const b = row("in_flight");
    createProtected(b);
    fs.resetCounts();

    expect(run()).toEqual({ ran: false, reason: "protected_entries" });
    expect(fs.callCount("recoverInFlight")).toBe(0);
    expect(stateOf(b).state).toBe("in_flight");
  });

  it("preserves a protected entry's completed operations and unsettledPasses across blocked and sender_active calls", () => {
    const b = row("in_flight");
    store(makeReceipt({ messageId: b.messageId, issuingNodeId: PEER_B }));
    createProtected(b);
    ledger.markOpCompleted(b.messageId, "historyPersistence");
    ledger.recordUnsettledPass(b.messageId);
    ledger.recordUnsettledPass(b.messageId);
    ledger.recordUnsettledPass(b.messageId);
    const before = ledger.entries();
    expect(before[0]?.unsettledPasses).toBe(3);

    expect(run()).toEqual({ ran: false, reason: "protected_entries" });
    expect(run(() => true)).toEqual({ ran: false, reason: "sender_active" });

    expect(ledger.entries()).toEqual(before);
    expect(fs.callCount("recoverInFlight")).toBe(0);
  });

  it("does not retire or alter an unprotected ledger entry when recovery runs", () => {
    const b = row("in_flight");
    ledger.create({
      messageId: b.messageId,
      outcome: { kind: "failure", patch: { state: "pending", attemptCount: 3, nextAttemptAt: 999 } },
      ops: { stateUpdate: "pending" },
    });
    ledger.recordUnsettledPass(b.messageId);
    const before = ledger.entries();

    expect(run()).toEqual({ ran: true, recovered: 1 });
    expect(ledger.entries()).toEqual(before);
  });

  it("recovered equals the number of in_flight rows reset; pending, done and failed rows are untouched", () => {
    const pending = row("pending");
    const done = row("done");
    const failed = row("failed");
    const a = row("in_flight");
    const c = row("in_flight");
    const beforeOthers = [pending, done, failed].map((x) => stateOf(x));

    expect(run()).toEqual({ ran: true, recovered: 2 });
    expect([pending, done, failed].map((x) => stateOf(x))).toEqual(beforeOthers);
    expect(stateOf(a)).toMatchObject({ state: "pending", attemptCount: 2, nextAttemptAt: 777 });
    expect(stateOf(c)).toMatchObject({ state: "pending", attemptCount: 2, nextAttemptAt: 777 });
  });

  it("after a successful call a second call recovers 0 and a protected-entry scan finds nothing", () => {
    row("in_flight");
    row("in_flight");
    expect(run()).toEqual({ ran: true, recovered: 2 });

    const scan = reconstructProtectedEntries(real, ledger, clock.now, logger);
    expect(scan).toEqual({ ok: true, value: { protectedCreated: 0, protectedTotal: 0, unprotectedInFlight: 0 } });
    expect(run()).toEqual({ ran: true, recovered: 0 });
  });

  it("reports scan_error without throwing when the scan itself throws", () => {
    row("in_flight");
    fs.override("listOutgoing", { calls: [1], result: undefined });

    expect(run()).toEqual({ ran: false, reason: "scan_error" });
    expect(fs.callCount("recoverInFlight")).toBe(0);
  });

  it("makes no write while the scan fails", () => {
    row("in_flight");
    fs.fail("listOutgoing", { always: true });
    run();
    expect(fs.methodOrder()).toEqual(["listOutgoing"]);
  });

  it("logs reason and counts only: warn when blocked, info with the recovered count on success", () => {
    const prot = row("in_flight");
    store(makeReceipt({ messageId: prot.messageId, issuingNodeId: PEER_B }));
    run();
    const blocked = logger.records.filter((r) => r.message.startsWith("guarded recovery"));
    expect(blocked).toHaveLength(1);
    expect(blocked[0]?.level).toBe("warn");
    expect(blocked[0]?.fields).toEqual({ reason: "protected_entries", protectedTotal: 1, protectedCreated: 1 });

    logger.clear();
    run(() => true);
    expect(logger.records).toHaveLength(1);
    expect(logger.records[0]?.level).toBe("warn");
    expect(logger.records[0]?.fields).toEqual({ reason: "sender_active" });
  });

  it("logs the recovered count at info level on success and the error kind at warn level on failure", () => {
    row("in_flight");
    run();
    expect(logger.at("info").map((r) => r.fields)).toEqual([{ recovered: 1 }]);
    expect(logger.at("warn")).toEqual([]);

    logger.clear();
    fs.fail("recoverInFlight", { always: true, error: { kind: "io", path: "x", cause: "SECRET-CAUSE" } });
    run();
    expect(logger.at("warn").map((r) => r.fields)).toEqual([{ reason: "recover_error", kind: "io" }]);
    expect(logger.contains("SECRET-CAUSE")).toBe(false);
    expect(logger.contains(SECRET_PAYLOAD)).toBe(false);
  });
});
