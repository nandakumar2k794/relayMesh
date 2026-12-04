import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { openStorage, type Bundle, type OutgoingQueueRow } from "@relaymesh/core";
import { createNeighborRegistry } from "../neighbor-registry.js";
import { OutcomeLedger } from "../outcome-ledger.js";
import { runStartupRecovery, type StartupRecoveryResult } from "../recovery.js";
import { SenderLoop } from "../sender-loop.js";
import { fakeMessageId, makeReceipt } from "./helpers/bundles.js";
import { createFailingStorage } from "./helpers/failing-storage.js";
import { createManualClock } from "./helpers/manual-clock.js";
import { createRecordingLogger } from "./helpers/recording-logger.js";
import {
  DEFAULT_SENDER_CONFIG,
  LOCAL,
  PEER_B,
  PEER_C,
  SECRET_PAYLOAD,
  createSenderHarness,
  type SenderHarness,
} from "./helpers/sender-harness.js";

let h: SenderHarness;

beforeEach(async () => {
  h = await createSenderHarness();
});

afterEach(async () => {
  await h.cleanup();
});

/** An `in_flight` row with attempt data that recovery must preserve. */
function inFlight(): Bundle {
  const b = h.enqueue();
  const u = h.real.updateOutgoingState(b.messageId, { state: "in_flight", attemptCount: 2, nextAttemptAt: 777 });
  if (!u.ok) throw new Error(`updateOutgoingState failed: ${u.error.kind}`);
  return b;
}

function withReceipt(issuer = PEER_B): Bundle {
  const b = inFlight();
  const r = h.real.appendDeliveryReceipt(makeReceipt({ messageId: b.messageId, issuingNodeId: issuer }));
  if (!r.ok) throw new Error(`appendDeliveryReceipt failed: ${r.error.kind}`);
  return b;
}

function startup(): StartupRecoveryResult {
  return runStartupRecovery({ storage: h.fs.storage, ledger: h.ledger, sender: h.loop, clock: h.clock.now, log: h.logger });
}

function allRows(): OutgoingQueueRow[] {
  const r = h.real.listOutgoing();
  if (!r.ok) throw new Error("listOutgoing failed");
  return r.value;
}

describe("runStartupRecovery without protected entries", () => {
  it("runs the guard with nothing to recover and does not defer", () => {
    h.enqueue();
    expect(startup()).toEqual({ ok: true, recoveryDeferred: false });
    expect(h.fs.callCount("recoverInFlight")).toBe(1);
    expect(h.loop.isRecoveryDeferred()).toBe(false);
    expect(h.logger.at("info").map((r) => r.fields)).toContainEqual({ recovered: 0 });
  });

  it("resets unprotected in_flight rows to pending and keeps attemptCount and nextAttemptAt", () => {
    const a = inFlight();
    const b = inFlight();
    expect(startup()).toEqual({ ok: true, recoveryDeferred: false });
    for (const x of [a, b]) expect(h.row(x)).toMatchObject({ state: "pending", attemptCount: 2, nextAttemptAt: 777 });
    expect(h.logger.at("info").map((r) => r.fields)).toContainEqual({ recovered: 2 });
    expect(h.calls).toEqual([]);
  });

  it("treats wrong issuer, destination receipt and invalid shape as unprotected and recovers them", () => {
    const wrongIssuer = withReceipt(PEER_C);
    const destination = inFlight();
    h.real.appendDeliveryReceipt(makeReceipt({ messageId: destination.messageId, issuingNodeId: PEER_B, receiptType: "destination" }));
    const badShape = inFlight();
    // listOutgoing returns rows in enqueue order, so the third getDeliveryReceipts call belongs to badShape.
    h.fs.override("getDeliveryReceipts", { calls: [3], result: { ok: true, value: [{ junk: 1 }] } });

    expect(startup()).toEqual({ ok: true, recoveryDeferred: false });
    for (const x of [wrongIssuer, destination, badShape]) expect(h.row(x).state).toBe("pending");
    expect(h.ledger.entries()).toEqual([]);
    const warned = new Set(h.logger.at("warn").filter((r) => r.message.includes("unusable")).map((r) => r.fields?.messageId));
    expect(warned).toEqual(new Set([wrongIssuer.messageId, destination.messageId, badShape.messageId]));
  });

  it("treats a receipt for a different messageId as unprotected", () => {
    const b = inFlight();
    h.fs.override("getDeliveryReceipts", { calls: [1], result: { ok: true, value: [makeReceipt({ messageId: fakeMessageId(424242), issuingNodeId: PEER_B })] } });
    expect(startup()).toEqual({ ok: true, recoveryDeferred: false });
    expect(h.row(b).state).toBe("pending");
  });
});

describe("runStartupRecovery with protected entries", () => {
  it("never trusts an empty ledger: a stored valid receipt is reconstructed and settled with no transport call", () => {
    const b = withReceipt();
    expect(h.ledger.entries()).toEqual([]);

    expect(startup()).toEqual({ ok: true, recoveryDeferred: false });

    expect(h.row(b).state).toBe("done");
    expect(h.history(b)).toHaveLength(1);
    expect(h.receipts(b)).toHaveLength(1);
    expect(h.ledger.entries()).toEqual([]);
    expect(h.calls).toEqual([]);
  });

  it("when Settlement cannot complete: skips recoverInFlight, marks Recovery_Deferred, keeps the row in_flight and the entry protected", () => {
    const b = withReceipt();
    h.fs.fail("appendForwardingHistory", { always: true });

    expect(startup()).toEqual({ ok: true, recoveryDeferred: true });

    expect(h.fs.callCount("recoverInFlight")).toBe(0);
    expect(h.loop.isRecoveryDeferred()).toBe(true);
    expect(h.row(b)).toMatchObject({ state: "in_flight", attemptCount: 2, nextAttemptAt: 777 });
    expect(h.ledger.isProtected(b.messageId)).toBe(true);
    expect(h.ledger.get(b.messageId)?.ops).toEqual({
      receiptPersistence: "completed",
      historyPersistence: "pending",
      stateUpdate: "pending",
    });
    expect(h.calls).toEqual([]);
  });

  it("retains several protected entries and leaves every row in_flight", () => {
    const a = withReceipt();
    const b = withReceipt();
    h.fs.fail("updateOutgoingState", { always: true });

    expect(startup()).toEqual({ ok: true, recoveryDeferred: true });
    expect(h.fs.callCount("recoverInFlight")).toBe(0);
    expect(h.ledger.entries().map((e) => e.messageId).sort()).toEqual([a.messageId, b.messageId].sort());
    for (const x of [a, b]) expect(h.row(x).state).toBe("in_flight");
  });

  it("mixed set with Settlement failing: nothing is recovered and all rows stay in_flight", () => {
    const prot = withReceipt();
    const bare = inFlight();
    h.fs.fail("updateOutgoingState", { always: true });
    const before = allRows();

    expect(startup()).toEqual({ ok: true, recoveryDeferred: true });

    expect(h.fs.callCount("recoverInFlight")).toBe(0);
    expect(allRows()).toEqual(before);
    expect(h.row(bare).state).toBe("in_flight");
    expect(h.ledger.entries().map((e) => e.messageId)).toEqual([prot.messageId]);
  });

  it("mixed set with Settlement succeeding: the protected row is done and only the unprotected row is recovered", () => {
    const prot = withReceipt();
    const bare = inFlight();

    expect(startup()).toEqual({ ok: true, recoveryDeferred: false });

    expect(h.row(prot).state).toBe("done");
    expect(h.row(bare)).toMatchObject({ state: "pending", attemptCount: 2, nextAttemptAt: 777 });
    expect(h.fs.callCount("recoverInFlight")).toBe(1);
  });

  it("is idempotent: a second call after a settled startup recovers nothing and changes nothing", () => {
    const prot = withReceipt();
    inFlight();
    expect(startup()).toEqual({ ok: true, recoveryDeferred: false });
    const rowsAfterFirst = allRows();
    expect(startup()).toEqual({ ok: true, recoveryDeferred: false });
    expect(allRows()).toEqual(rowsAfterFirst);
    expect(h.history(prot)).toHaveLength(1);
    expect(h.receipts(prot)).toHaveLength(1);
  });

  it("a repeated deferred call keeps the entry and still skips recoverInFlight", () => {
    const b = withReceipt();
    h.fs.fail("appendForwardingHistory", { always: true });
    startup();
    expect(startup()).toEqual({ ok: true, recoveryDeferred: true });
    expect(h.fs.callCount("recoverInFlight")).toBe(0);
    expect(h.row(b).state).toBe("in_flight");
    expect(h.ledger.entries()).toHaveLength(1);
  });
});

describe("runStartupRecovery failures", () => {
  it("listOutgoing failure: { ok: false }, no recoverInFlight, empty ledger, no further storage call", () => {
    inFlight();
    h.fs.fail("listOutgoing", { always: true });
    h.fs.resetCounts();

    expect(startup()).toEqual({ ok: false, error: "listOutgoing: io" });

    expect(h.fs.methodOrder()).toEqual(["listOutgoing"]);
    expect(h.ledger.entries()).toEqual([]);
    expect(h.loop.isRecoveryDeferred()).toBe(false);
  });

  it("getDeliveryReceipts failure for one row: { ok: false }, no partial reconstruction, no recoverInFlight", () => {
    const prot = withReceipt();
    const second = inFlight();
    h.fs.fail("getDeliveryReceipts", { calls: [2] });

    expect(startup()).toEqual({ ok: false, error: "getDeliveryReceipts: io" });

    expect(h.fs.callCount("recoverInFlight")).toBe(0);
    expect(h.ledger.entries()).toEqual([]);
    expect(h.row(prot).state).toBe("in_flight");
    expect(h.row(second).state).toBe("in_flight");
  });

  it("recoverInFlight storage failure: { ok: false } and rows stay in_flight", () => {
    const b = inFlight();
    h.fs.fail("recoverInFlight", { always: true });

    expect(startup()).toEqual({ ok: false, error: "recoverInFlight: io" });
    expect(h.row(b).state).toBe("in_flight");
    expect(h.fs.callCount("recoverInFlight")).toBe(1);
  });

  it("a throwing storage is mapped to { ok: false } and never thrown", () => {
    inFlight();
    h.fs.override("listOutgoing", { calls: [1], result: undefined });
    expect(startup()).toEqual({ ok: false, error: "internal_error" });
    expect(h.fs.callCount("recoverInFlight")).toBe(0);
  });

  it("an error in the guard's own scan (after a clean first scan) is a failure with no recoverInFlight", () => {
    inFlight();
    h.fs.fail("listOutgoing", { calls: [2] });
    expect(startup()).toEqual({ ok: false, error: "listOutgoing: io" });
    expect(h.fs.callCount("recoverInFlight")).toBe(0);
  });
});

describe("runStartupRecovery ordering and logging", () => {
  it("calls listOutgoing, getDeliveryReceipts, settlement retry, then the guard's scan and recoverInFlight last", () => {
    withReceipt();
    inFlight();
    let atRetry: string[] = [];
    const sender = {
      retrySettlement: (): void => {
        atRetry = h.fs.methodOrder();
        h.loop.retrySettlement();
      },
      markRecoveryDeferred: (): void => h.loop.markRecoveryDeferred(),
    };
    h.fs.resetCounts();

    expect(runStartupRecovery({ storage: h.fs.storage, ledger: h.ledger, sender, clock: h.clock.now, log: h.logger })).toEqual({
      ok: true,
      recoveryDeferred: false,
    });

    expect(atRetry).toEqual(["listOutgoing", "getDeliveryReceipts", "getDeliveryReceipts"]);
    const order = h.fs.methodOrder();
    expect(order.at(-1)).toBe("recoverInFlight");
    expect(order.filter((m) => m === "recoverInFlight")).toHaveLength(1);
    // The guard's own scan starts only after the settlement retry.
    expect(order.slice(atRetry.length)[0]).not.toBe("recoverInFlight");
    expect(order.slice(atRetry.length).includes("listOutgoing")).toBe(true);
  });

  it("logs ids and counts only, never the payload or an error cause", () => {
    withReceipt();
    inFlight();
    h.fs.fail("appendForwardingHistory", { always: true, error: { kind: "io", path: "p", cause: "SECRET-CAUSE" } });
    startup();
    expect(h.logger.records.length).toBeGreaterThan(0);
    expect(h.logger.contains(SECRET_PAYLOAD)).toBe(false);
    expect(h.logger.contains("SECRET-CAUSE")).toBe(false);
  });
});

describe("runStartupRecovery after a restart on the same SQLite file", () => {
  it("rebuilds the protected entry from the persisted receipt with a fresh ledger and settles without sending", async () => {
    // Crash simulation: the receipt was persisted but history and state were not written.
    const b = withReceipt();
    h.real.close();

    const reopened = openStorage({ path: h.dir.file("node.db"), localNodeId: LOCAL });
    if (!reopened.ok) throw new Error(`reopen failed: ${reopened.error.kind}`);
    try {
      const fs = createFailingStorage(reopened.value);
      const ledger = new OutcomeLedger();
      const logger = createRecordingLogger();
      const clock = createManualClock(Date.now() + 60_000);
      const sent: string[] = [];
      const loop = new SenderLoop({
        storage: fs.storage,
        neighbors: createNeighborRegistry([{ nodeId: PEER_B, url: "http://neighbor.invalid" }]),
        ledger,
        transport: async (bundle) => {
          sent.push(bundle.messageId);
          throw new Error("transport must not be called");
        },
        clock: clock.now,
        config: DEFAULT_SENDER_CONFIG,
        log: logger,
      });

      const before = reopened.value.listOutgoing();
      if (!before.ok) throw new Error("listOutgoing failed");
      expect(before.value.find((r) => r.messageId === b.messageId)?.state).toBe("in_flight");
      const hist = reopened.value.getForwardingHistory(b.messageId);
      expect(hist.ok && hist.value).toEqual([]);

      expect(runStartupRecovery({ storage: fs.storage, ledger, sender: loop, clock: clock.now, log: logger })).toEqual({
        ok: true,
        recoveryDeferred: false,
      });

      const after = reopened.value.listOutgoing();
      if (!after.ok) throw new Error("listOutgoing failed");
      expect(after.value.find((r) => r.messageId === b.messageId)?.state).toBe("done");
      const hist2 = reopened.value.getForwardingHistory(b.messageId);
      expect(hist2.ok && hist2.value).toHaveLength(1);
      expect(sent).toEqual([]);
      expect(fs.callCount("recoverInFlight")).toBe(1);
    } finally {
      reopened.value.close();
    }
  });

  it("keeps the row in_flight with a fresh ledger when settlement still fails after the restart", async () => {
    const b = withReceipt();
    h.real.close();
    const reopened = openStorage({ path: h.dir.file("node.db"), localNodeId: LOCAL });
    if (!reopened.ok) throw new Error(`reopen failed: ${reopened.error.kind}`);
    try {
      const fs = createFailingStorage(reopened.value);
      fs.fail("appendForwardingHistory", { always: true });
      const ledger = new OutcomeLedger();
      const logger = createRecordingLogger();
      const clock = createManualClock(Date.now() + 60_000);
      const loop = new SenderLoop({
        storage: fs.storage,
        neighbors: createNeighborRegistry([{ nodeId: PEER_B, url: "http://neighbor.invalid" }]),
        ledger,
        transport: async () => {
          throw new Error("transport must not be called");
        },
        clock: clock.now,
        config: DEFAULT_SENDER_CONFIG,
        log: logger,
      });

      expect(runStartupRecovery({ storage: fs.storage, ledger, sender: loop, clock: clock.now, log: logger })).toEqual({
        ok: true,
        recoveryDeferred: true,
      });
      expect(loop.isRecoveryDeferred()).toBe(true);
      expect(fs.callCount("recoverInFlight")).toBe(0);
      expect(ledger.isProtected(b.messageId)).toBe(true);
      const after = reopened.value.listOutgoing();
      if (!after.ok) throw new Error("listOutgoing failed");
      expect(after.value.find((r) => r.messageId === b.messageId)?.state).toBe("in_flight");
    } finally {
      reopened.value.close();
    }
  });
});
