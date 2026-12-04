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
import { reconstructProtectedEntries } from "../recovery.js";
import { fakeNodeId, makeBundle, makeReceipt } from "./helpers/bundles.js";
import { createFailingStorage, type FailingStorage } from "./helpers/failing-storage.js";
import { createManualClock } from "./helpers/manual-clock.js";
import { createRecordingLogger, type RecordingLogger } from "./helpers/recording-logger.js";
import { createTempDir, type TempDir } from "./helpers/temp.js";

const LOCAL = fakeNodeId(1);
const PEER_B = fakeNodeId(2);
const PEER_C = fakeNodeId(3);
const SECRET_PAYLOAD = "DISTINCTIVE-PAYLOAD-5d1e";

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
    const u = real.updateOutgoingState(bundle.messageId, { state });
    if (!u.ok) throw new Error(`updateOutgoingState failed: ${u.error.kind}`);
  }
  return bundle;
}

function store(receipt: DeliveryReceipt): void {
  const r = real.appendDeliveryReceipt(receipt);
  if (!r.ok) throw new Error(`appendDeliveryReceipt failed: ${r.error.kind}`);
}

function snapshotRows(): OutgoingQueueRow[] {
  const r = real.listOutgoing();
  if (!r.ok) throw new Error("listOutgoing failed");
  return r.value;
}

function run(storage: Storage = fs.storage) {
  return reconstructProtectedEntries(storage, ledger, clock.now, logger);
}

describe("reconstructProtectedEntries", () => {
  it("returns zero counts for an empty outgoing queue", () => {
    expect(run()).toEqual({ ok: true, value: { protectedCreated: 0, protectedTotal: 0, unprotectedInFlight: 0 } });
    expect(ledger.entries()).toEqual([]);
  });

  it("ignores pending, done and failed rows even with a valid hop receipt", () => {
    for (const state of ["pending", "done", "failed"] as const) {
      const b = row(state);
      store(makeReceipt({ messageId: b.messageId, issuingNodeId: PEER_B }));
    }
    expect(run()).toEqual({ ok: true, value: { protectedCreated: 0, protectedTotal: 0, unprotectedInFlight: 0 } });
    expect(ledger.entries()).toEqual([]);
    expect(fs.callCount("getDeliveryReceipts")).toBe(0);
  });

  it("creates a protected success entry from a valid hop receipt of the next hop", () => {
    const b = row("in_flight");
    const receipt = makeReceipt({ messageId: b.messageId, issuingNodeId: PEER_B, receiptTime: 42 });
    store(receipt);

    expect(run()).toEqual({ ok: true, value: { protectedCreated: 1, protectedTotal: 1, unprotectedInFlight: 0 } });
    expect(ledger.isProtected(b.messageId)).toBe(true);
    const entry = ledger.get(b.messageId);
    expect(entry?.ops).toEqual({ receiptPersistence: "completed", historyPersistence: "pending", stateUpdate: "pending" });
    expect(entry?.outcome).toEqual({ kind: "success", receipt, nextHopNodeId: PEER_B });
    expect(logger.records).toEqual([]);
  });

  it.each([
    ["wrong receiptType", (id: string) => makeReceipt({ messageId: id, issuingNodeId: PEER_B, receiptType: "destination" })],
    ["wrong issuer", (id: string) => makeReceipt({ messageId: id, issuingNodeId: PEER_C })],
  ])("leaves the row unprotected for a receipt with %s", (_name, build) => {
    const b = row("in_flight");
    store(build(b.messageId));

    expect(run()).toEqual({ ok: true, value: { protectedCreated: 0, protectedTotal: 0, unprotectedInFlight: 1 } });
    expect(ledger.has(b.messageId)).toBe(false);
    expect(logger.at("warn")).toHaveLength(1);
    expect(logger.at("warn")[0]?.fields).toEqual({ messageId: b.messageId });
  });

  it("leaves the row unprotected when the receipt names a different messageId", () => {
    const b = row("in_flight");
    const other = row("pending");
    // Return a receipt for another message from getDeliveryReceipts of `b`.
    fs.override("getDeliveryReceipts", {
      calls: [1],
      result: { ok: true, value: [makeReceipt({ messageId: other.messageId, issuingNodeId: PEER_B })] },
    });

    expect(run()).toEqual({ ok: true, value: { protectedCreated: 0, protectedTotal: 0, unprotectedInFlight: 1 } });
    expect(ledger.has(b.messageId)).toBe(false);
    expect(logger.at("warn")[0]?.fields).toEqual({ messageId: b.messageId });
  });

  it("leaves the row unprotected when a stored receipt fails validation", () => {
    const b = row("in_flight");
    fs.override("getDeliveryReceipts", {
      calls: [1],
      result: { ok: true, value: [{ messageId: b.messageId, receiptType: "hop" }] },
    });

    expect(run()).toEqual({ ok: true, value: { protectedCreated: 0, protectedTotal: 0, unprotectedInFlight: 1 } });
    expect(ledger.has(b.messageId)).toBe(false);
    expect(logger.at("warn")).toHaveLength(1);
  });

  it("uses a later valid receipt when an earlier one is unusable", () => {
    const b = row("in_flight");
    const good = makeReceipt({ messageId: b.messageId, issuingNodeId: PEER_B });
    fs.override("getDeliveryReceipts", {
      calls: [1],
      result: { ok: true, value: [makeReceipt({ messageId: b.messageId, issuingNodeId: PEER_C }), good] },
    });

    const r = run();
    expect(r.ok && r.value.protectedCreated).toBe(1);
    expect(ledger.get(b.messageId)?.outcome).toMatchObject({ receipt: good });
  });

  it("skips rows already in the ledger, counting an existing protected entry", () => {
    const b = row("in_flight");
    const receipt = makeReceipt({ messageId: b.messageId, issuingNodeId: PEER_B });
    store(receipt);
    ledger.create({
      messageId: b.messageId,
      outcome: { kind: "success", receipt, nextHopNodeId: PEER_B },
      ops: { receiptPersistence: "completed", historyPersistence: "completed", stateUpdate: "pending" },
    });

    expect(run()).toEqual({ ok: true, value: { protectedCreated: 0, protectedTotal: 1, unprotectedInFlight: 0 } });
    expect(fs.callCount("getDeliveryReceipts")).toBe(0);
    expect(ledger.get(b.messageId)?.ops.historyPersistence).toBe("completed");
  });

  it("is idempotent across repeated scans", () => {
    const b = row("in_flight");
    store(makeReceipt({ messageId: b.messageId, issuingNodeId: PEER_B }));
    run();
    expect(run()).toEqual({ ok: true, value: { protectedCreated: 0, protectedTotal: 1, unprotectedInFlight: 0 } });
    expect(ledger.entries()).toHaveLength(1);
  });

  it("reconstructs only the protected rows of a mixed set", () => {
    const protectedRow = row("in_flight");
    store(makeReceipt({ messageId: protectedRow.messageId, issuingNodeId: PEER_B }));
    const bare = row("in_flight");
    const wrongIssuer = row("in_flight", PEER_C);
    store(makeReceipt({ messageId: wrongIssuer.messageId, issuingNodeId: PEER_B }));

    expect(run()).toEqual({ ok: true, value: { protectedCreated: 1, protectedTotal: 1, unprotectedInFlight: 2 } });
    expect(ledger.entries().map((e) => e.messageId)).toEqual([protectedRow.messageId]);
    expect(ledger.has(bare.messageId)).toBe(false);
    expect(logger.at("warn")).toHaveLength(1);
  });

  it("returns an error and leaves the ledger unchanged when listOutgoing fails", () => {
    const b = row("in_flight");
    store(makeReceipt({ messageId: b.messageId, issuingNodeId: PEER_B }));
    fs.fail("listOutgoing", { always: true, error: { kind: "io", path: "x", cause: "boom" } });

    expect(run()).toEqual({ ok: false, error: { step: "listOutgoing", kind: "io" } });
    expect(ledger.entries()).toEqual([]);
    expect(fs.callCount("getDeliveryReceipts")).toBe(0);
  });

  it("returns an error and creates no entry when a later receipt lookup fails", () => {
    const first = row("in_flight");
    store(makeReceipt({ messageId: first.messageId, issuingNodeId: PEER_B }));
    const second = row("in_flight");
    store(makeReceipt({ messageId: second.messageId, issuingNodeId: PEER_B }));
    fs.failNth("getDeliveryReceipts", 2);

    expect(run()).toEqual({
      ok: false,
      error: { step: "getDeliveryReceipts", kind: "io", messageId: second.messageId },
    });
    expect(ledger.entries()).toEqual([]);
  });

  it("scans once, writes nothing and never calls recoverInFlight", () => {
    const a = row("in_flight");
    store(makeReceipt({ messageId: a.messageId, issuingNodeId: PEER_B }));
    row("in_flight");
    row("pending");
    const before = snapshotRows();
    const receiptsBefore = real.getDeliveryReceipts(a.messageId);
    fs.resetCounts();

    run();

    expect(fs.callCount("listOutgoing")).toBe(1);
    expect(new Set(fs.methodOrder())).toEqual(new Set(["listOutgoing", "getDeliveryReceipts"]));
    expect(fs.callCount("recoverInFlight")).toBe(0);
    expect(snapshotRows()).toEqual(before);
    expect(real.getDeliveryReceipts(a.messageId)).toEqual(receiptsBefore);
    expect(logger.contains(SECRET_PAYLOAD)).toBe(false);
  });
});
