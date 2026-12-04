import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { createNeighborRegistry } from "../neighbor-registry.js";
import { SenderLoop } from "../sender-loop.js";
import { makeReceipt } from "./helpers/bundles.js";
import {
  DEFAULT_SENDER_CONFIG,
  PEER_B,
  SECRET_PAYLOAD,
  createSenderHarness,
  okFrom,
  type SenderHarness,
} from "./helpers/sender-harness.js";

let h: SenderHarness;

beforeEach(async () => {
  h = await createSenderHarness();
});

afterEach(async () => {
  await h.cleanup();
});

describe("partial-write failures of the success Settlement", () => {
  it("receipt write fails: entry stays unsettled, no resend, next pass retries Settlement before new rows", async () => {
    const a = h.enqueue();
    h.fs.failNth("appendDeliveryReceipt", 1);

    await h.loop.runPass();

    expect(h.callsFor(a)).toHaveLength(1);
    expect(h.row(a).state).toBe("in_flight");
    expect(h.ledger.get(a.messageId)?.ops).toEqual({
      receiptPersistence: "pending",
      historyPersistence: "pending",
      stateUpdate: "pending",
    });
    expect(h.ledger.isProtected(a.messageId)).toBe(false);
    expect(h.fs.callCount("appendForwardingHistory")).toBe(0);

    const b = h.enqueue();
    const logStart = h.fs.methodOrder().length;
    await h.loop.runPass();

    const order = h.fs.methodOrder().slice(logStart);
    expect(order.indexOf("appendDeliveryReceipt")).toBeGreaterThanOrEqual(0);
    expect(order.indexOf("appendDeliveryReceipt")).toBeLessThan(order.indexOf("listPendingOutgoing"));
    expect(order.indexOf("appendForwardingHistory")).toBeLessThan(order.indexOf("listPendingOutgoing"));
    expect(h.row(a).state).toBe("done");
    expect(h.callsFor(a)).toHaveLength(1);
    expect(h.callsFor(b)).toHaveLength(1);
    expect(h.receipts(a)).toHaveLength(1);
    expect(h.history(a)).toHaveLength(1);
    expect(h.ledger.entries()).toEqual([]);
  });

  it("history write fails: entry becomes protected, receipt is not repeated, row ends done without a second send", async () => {
    const a = h.enqueue();
    h.fs.failNth("appendForwardingHistory", 1);

    await h.loop.runPass();

    expect(h.row(a).state).toBe("in_flight");
    expect(h.ledger.get(a.messageId)?.ops).toEqual({
      receiptPersistence: "completed",
      historyPersistence: "pending",
      stateUpdate: "pending",
    });
    expect(h.ledger.isProtected(a.messageId)).toBe(true);
    expect(h.receipts(a)).toHaveLength(1);
    expect(h.fs.callCount("updateOutgoingState")).toBe(1); // only the in_flight mark: done never started

    await h.loop.runPass();

    expect(h.row(a).state).toBe("done");
    expect(h.callsFor(a)).toHaveLength(1);
    expect(h.fs.callCount("appendDeliveryReceipt")).toBe(1);
    expect(h.fs.callCount("appendForwardingHistory")).toBe(2);
    expect(h.history(a)).toHaveLength(1);
  });

  it("final state update fails: receipt and history are not repeated and the row ends done", async () => {
    const a = h.enqueue();
    h.fs.failNth("updateOutgoingState", 2); // call 1 is the in_flight mark

    await h.loop.runPass();

    expect(h.row(a).state).toBe("in_flight");
    expect(h.ledger.get(a.messageId)?.ops).toEqual({
      receiptPersistence: "completed",
      historyPersistence: "completed",
      stateUpdate: "pending",
    });

    await h.loop.runPass();

    expect(h.row(a).state).toBe("done");
    expect(h.fs.callCount("appendDeliveryReceipt")).toBe(1);
    expect(h.fs.callCount("appendForwardingHistory")).toBe(1);
    expect(h.callsFor(a)).toHaveLength(1);
    expect(h.ledger.entries()).toEqual([]);
  });

  it("starts no operation while an earlier operation is pending and never writes done without a stored receipt", async () => {
    const a = h.enqueue();
    h.fs.fail("appendDeliveryReceipt", { always: true });

    // Two passes: the entry is created in pass 1 (counts as the first unsettled pass) and reaches
    // Max_Settlement_Passes in pass 3, where Safe_Recovery (task 10.4) legitimately resets and resends it.
    // That path is covered in sender-recovery.test.ts.
    for (let i = 0; i < 2; i++) await h.loop.runPass();

    expect(h.fs.callCount("appendDeliveryReceipt")).toBe(2);
    expect(h.fs.callCount("appendForwardingHistory")).toBe(0);
    expect(h.fs.callCount("updateOutgoingState")).toBe(1);
    expect(h.row(a).state).toBe("in_flight");
    expect(h.receipts(a)).toEqual([]);
    expect(h.callsFor(a)).toHaveLength(1);
  });

  it("absorbs a throwing storage call and retries it on the next pass", async () => {
    const a = h.enqueue();
    h.fs.override("appendDeliveryReceipt", { calls: [1], result: undefined });

    await expect(h.loop.runPass()).resolves.toBeUndefined();
    expect(h.ledger.isUnsettled(a.messageId)).toBe(true);

    await h.loop.runPass();
    expect(h.row(a).state).toBe("done");
    expect(h.callsFor(a)).toHaveLength(1);
  });

  it("takes forwardTime from the clock at the time the history write runs", async () => {
    const a = h.enqueue();
    h.fs.failNth("appendForwardingHistory", 1);
    await h.loop.runPass();
    h.clock.advance(500);

    await h.loop.runPass();

    expect(h.history(a)).toEqual([
      { messageId: a.messageId, forwardedToNodeId: PEER_B, forwardTime: h.clock.now() },
    ]);
  });
});

describe("protected entries are never resent", () => {
  it("a persisted receipt keeps the row unsent over many passes while later writes keep failing, then done on first success", async () => {
    const a = h.enqueue();
    h.fs.fail("appendForwardingHistory", { always: true });

    for (let i = 0; i < 12; i++) {
      await h.loop.runPass();
      h.clock.advance(100_000);
    }

    expect(h.callsFor(a)).toHaveLength(1);
    expect(h.row(a)).toMatchObject({ state: "in_flight", attemptCount: 0 });
    expect(h.ledger.isProtected(a.messageId)).toBe(true);
    expect(h.ledger.get(a.messageId)?.unsettledPasses).toBe(12);
    expect(h.fs.callCount("recoverInFlight")).toBe(0);

    h.fs.clearRules();
    await h.loop.runPass();

    expect(h.row(a).state).toBe("done");
    expect(h.callsFor(a)).toHaveLength(1);
    expect(h.ledger.entries()).toEqual([]);
  });

  it("skips a pending row whose messageId has an unsettled entry and makes no transport call", async () => {
    const a = h.enqueue();
    h.ledger.create({
      messageId: a.messageId,
      outcome: { kind: "success", receipt: makeReceipt({ messageId: a.messageId, issuingNodeId: PEER_B }), nextHopNodeId: PEER_B },
      ops: { receiptPersistence: "completed", historyPersistence: "pending", stateUpdate: "pending" },
    });
    h.fs.fail("appendForwardingHistory", { always: true });

    await h.loop.runPass();
    await h.loop.runPass();

    expect(h.row(a).state).toBe("pending"); // listPendingOutgoing still returns it, the ledger guard skips it
    expect(h.calls).toHaveLength(0);
    expect(h.fs.callCount("updateOutgoingState")).toBe(0);
  });

  it("skips a pending row whose failure entry is unsettled, even though the row is not in_flight", async () => {
    const a = h.enqueue();
    h.ledger.create({
      messageId: a.messageId,
      outcome: { kind: "failure", patch: { state: "pending", attemptCount: 1, nextAttemptAt: 1 } },
      ops: { stateUpdate: "pending" },
    });
    h.fs.fail("updateOutgoingState", { always: true });

    await h.loop.runPass();

    expect(h.calls).toHaveLength(0);
    expect(h.ledger.isUnsettled(a.messageId)).toBe(true);
  });
});

describe("idempotent Settlement", () => {
  it("creates no second receipt or history row when the earlier writes had already taken effect", async () => {
    const a = h.enqueue();
    h.real.updateOutgoingState(a.messageId, { state: "in_flight" });
    const firstReceipt = makeReceipt({ messageId: a.messageId, issuingNodeId: PEER_B, receiptTime: 1111 });
    h.ledger.create({
      messageId: a.messageId,
      outcome: { kind: "success", receipt: firstReceipt, nextHopNodeId: PEER_B },
      ops: { receiptPersistence: "pending", historyPersistence: "pending", stateUpdate: "pending" },
    });
    // The calls reported errors although the writes took effect.
    h.real.appendDeliveryReceipt(firstReceipt);
    h.real.appendForwardingHistory({ messageId: a.messageId, forwardedToNodeId: PEER_B, forwardTime: 2222 });

    h.loop.retrySettlement();
    h.loop.retrySettlement();

    expect(h.row(a).state).toBe("done");
    expect(h.receipts(a)).toEqual([firstReceipt]);
    expect(h.history(a)).toEqual([{ messageId: a.messageId, forwardedToNodeId: PEER_B, forwardTime: 2222 }]);
    expect(h.ledger.entries()).toEqual([]);
    expect(h.calls).toHaveLength(0);
  });

  it("retrySettlement never calls the transport and counts one unsettled pass per failed retry", () => {
    const a = h.enqueue();
    h.real.updateOutgoingState(a.messageId, { state: "in_flight" });
    h.ledger.create({
      messageId: a.messageId,
      outcome: { kind: "success", receipt: makeReceipt({ messageId: a.messageId, issuingNodeId: PEER_B }), nextHopNodeId: PEER_B },
      ops: { receiptPersistence: "pending", historyPersistence: "pending", stateUpdate: "pending" },
    });
    h.fs.fail("appendDeliveryReceipt", { always: true });

    h.loop.retrySettlement();
    h.loop.retrySettlement();

    expect(h.ledger.get(a.messageId)?.unsettledPasses).toBe(2);
    expect(h.calls).toHaveLength(0);
  });
});

describe("failure patch is computed once", () => {
  it("increments attemptCount exactly once across repeated failed state updates and keeps nextAttemptAt", async () => {
    const a = h.enqueue();
    h.setTransport(() => ({ ok: false, kind: "temporary", reason: "http_503" }));
    const recordedAt = h.clock.now();
    h.fs.fail("updateOutgoingState", { calls: [2, 3] }); // call 1 is the in_flight mark

    await h.loop.runPass(); // call 2 fails
    expect(h.ledger.get(a.messageId)?.outcome).toEqual({
      kind: "failure",
      patch: { state: "pending", attemptCount: 1, nextAttemptAt: recordedAt + 1000 },
    });
    expect(h.row(a)).toMatchObject({ state: "in_flight", attemptCount: 0 });

    h.clock.advance(200);
    await h.loop.runPass(); // call 3 fails
    expect(h.row(a)).toMatchObject({ state: "in_flight", attemptCount: 0 });

    h.clock.advance(200);
    await h.loop.runPass(); // call 4 succeeds (pass 3, before Safe_Recovery would be considered)
    expect(h.row(a)).toMatchObject({ state: "pending", attemptCount: 1, nextAttemptAt: recordedAt + 1000 });
    expect(h.calls).toHaveLength(1);
    expect(h.ledger.entries()).toEqual([]);
  });

  it("a successful send leaves attemptCount unchanged", async () => {
    const a = h.enqueue();
    h.real.updateOutgoingState(a.messageId, { attemptCount: 3 });
    await h.loop.runPass();
    expect(h.row(a)).toMatchObject({ state: "done", attemptCount: 3 });
  });

  it("keeps a permanent failure entry unsettled while its state update fails, without resending", async () => {
    const a = h.enqueue();
    h.setTransport(() => ({ ok: false, kind: "permanent", reason: "http_404" }));
    h.fs.fail("updateOutgoingState", { calls: [2, 3] });

    await h.loop.runPass();
    await h.loop.runPass();
    expect(h.row(a)).toMatchObject({ state: "in_flight", attemptCount: 0 });
    expect(h.logger.records.some((r) => r.message === "outgoing row failed")).toBe(false);

    await h.loop.runPass();
    expect(h.row(a)).toMatchObject({ state: "failed", attemptCount: 1 });
    expect(h.calls).toHaveLength(1);
    expect(h.logger.records.filter((r) => r.message === "outgoing row failed")).toHaveLength(1);
  });
});

describe("logging", () => {
  it("never logs the payload through failed and retried settlements and never calls recoverInFlight", async () => {
    const a = h.enqueue();
    h.setTransport((call) => okFrom(call));
    h.fs.failNth("appendDeliveryReceipt", 1);
    h.fs.failNth("appendForwardingHistory", 1);
    await h.loop.runPass();
    await h.loop.runPass();
    await h.loop.runPass();

    expect(h.row(a).state).toBe("done");
    expect(h.logger.records.length).toBeGreaterThan(0);
    expect(h.logger.contains(SECRET_PAYLOAD)).toBe(false);
    expect(h.fs.callCount("recoverInFlight")).toBe(0);
  });
});

// ---------------------------------------------------------------------------------------------
// Task 10.3 coverage-audit additions

const seedInFlight = (b: { messageId: string }): void => {
  h.real.updateOutgoingState(b.messageId, { state: "in_flight" });
};

const successEntry = (
  messageId: string,
  ops: { receiptPersistence: "pending" | "completed"; historyPersistence: "pending" | "completed"; stateUpdate: "pending" | "completed" },
  receiptTime?: number,
): void => {
  h.ledger.create({
    messageId,
    outcome: {
      kind: "success",
      receipt: makeReceipt({ messageId, issuingNodeId: PEER_B, ...(receiptTime !== undefined ? { receiptTime } : {}) }),
      nextHopNodeId: PEER_B,
    },
    ops,
  });
};

const ALL_PENDING = { receiptPersistence: "pending", historyPersistence: "pending", stateUpdate: "pending" } as const;

describe("idempotent Settlement (additional)", () => {
  it("keeps the first stored receipt when the Receipt_Key already exists with a different receiptTime", () => {
    const a = h.enqueue();
    seedInFlight(a);
    const stored = makeReceipt({ messageId: a.messageId, issuingNodeId: PEER_B, receiptTime: 1111 });
    h.real.appendDeliveryReceipt(stored);
    successEntry(a.messageId, ALL_PENDING, 5555);

    h.loop.retrySettlement();

    expect(h.receipts(a)).toEqual([stored]);
    expect(h.history(a)).toHaveLength(1);
    expect(h.row(a).state).toBe("done");
    expect(h.ledger.entries()).toEqual([]);
  });

  it("persists the receipt received in the response unchanged after a failed first write, and sends once", async () => {
    const a = h.enqueue();
    const received = makeReceipt({ messageId: a.messageId, issuingNodeId: PEER_B, receiptTime: 777 });
    h.setTransport(() => ({ ok: true, receipt: received, duplicate: false }));
    h.fs.failNth("appendDeliveryReceipt", 1);

    await h.loop.runPass();
    await h.loop.runPass();

    expect(h.receipts(a)).toEqual([received]);
    expect(h.callsFor(a)).toHaveLength(1);
    expect(h.row(a).state).toBe("done");
  });

  it("a repeated final updateOutgoingState(done) after the write already took effect leaves the row unchanged", () => {
    const a = h.enqueue();
    seedInFlight(a);
    h.real.appendDeliveryReceipt(makeReceipt({ messageId: a.messageId, issuingNodeId: PEER_B }));
    h.real.appendForwardingHistory({ messageId: a.messageId, forwardedToNodeId: PEER_B, forwardTime: 2222 });
    h.real.updateOutgoingState(a.messageId, { state: "done" });
    const before = h.row(a);
    successEntry(a.messageId, { receiptPersistence: "completed", historyPersistence: "completed", stateUpdate: "pending" });

    h.loop.retrySettlement();

    expect(h.row(a)).toEqual(before);
    expect(h.receipts(a)).toHaveLength(1);
    expect(h.history(a)).toHaveLength(1);
    expect(h.ledger.entries()).toEqual([]);
    expect(h.calls).toHaveLength(0);
  });

  it("re-applying a failure patch that already took effect leaves the row identical and does not increment attemptCount again", () => {
    const a = h.enqueue();
    seedInFlight(a);
    const patch = { state: "pending", attemptCount: 1, nextAttemptAt: h.clock.now() + 1000 } as const;
    h.real.updateOutgoingState(a.messageId, patch);
    const before = h.row(a);
    h.ledger.create({ messageId: a.messageId, outcome: { kind: "failure", patch }, ops: { stateUpdate: "pending" } });

    h.loop.retrySettlement();

    expect(h.row(a)).toEqual(before);
    expect(h.row(a)).toMatchObject({ state: "pending", attemptCount: 1 });
    expect(h.ledger.entries()).toEqual([]);
  });

  it("processes the row normally again once its failure entry has settled, without a second attempt increment", async () => {
    const a = h.enqueue();
    h.setTransport(() => ({ ok: false, kind: "temporary", reason: "http_503" }));
    const recordedAt = h.clock.now();
    h.fs.failNth("updateOutgoingState", 2); // call 1 is the in_flight mark

    await h.loop.runPass();
    expect(h.ledger.isUnsettled(a.messageId)).toBe(true);

    await h.loop.runPass(); // retry settles the stored patch; the row is not due yet
    expect(h.row(a)).toMatchObject({ state: "pending", attemptCount: 1, nextAttemptAt: recordedAt + 1000 });
    expect(h.ledger.entries()).toEqual([]);
    expect(h.calls).toHaveLength(1);

    h.setTransport((call) => okFrom(call));
    h.clock.set(recordedAt + 1000);
    await h.loop.runPass();

    expect(h.calls).toHaveLength(2);
    expect(h.row(a)).toMatchObject({ state: "done", attemptCount: 1 });
  });
});

describe("independent entries (additional)", () => {
  it("a stuck unprotected entry does not block other entries; only the stuck one counts an unsettled pass", async () => {
    const a = h.enqueue();
    const b = h.enqueue();
    const c = h.enqueue();
    for (const x of [a, b, c]) seedInFlight(x);
    successEntry(a.messageId, ALL_PENDING);
    const patch = { state: "pending", attemptCount: 2, nextAttemptAt: h.clock.now() + 30_000 } as const;
    h.ledger.create({ messageId: b.messageId, outcome: { kind: "failure", patch }, ops: { stateUpdate: "pending" } });
    successEntry(c.messageId, ALL_PENDING);
    h.fs.failNth("appendDeliveryReceipt", 1); // entry a

    await h.loop.runPass();

    expect(h.row(b)).toMatchObject({ state: "pending", attemptCount: 2, nextAttemptAt: patch.nextAttemptAt });
    expect(h.row(c).state).toBe("done");
    expect(h.receipts(c)).toHaveLength(1);
    expect(h.history(c)).toHaveLength(1);
    expect(h.row(a).state).toBe("in_flight");
    expect(h.receipts(a)).toEqual([]);
    expect(h.ledger.entries().map((e) => e.messageId)).toEqual([a.messageId]);
    expect(h.ledger.get(a.messageId)).toMatchObject({ ops: ALL_PENDING, unsettledPasses: 1 });
    expect(h.calls).toHaveLength(0);

    await h.loop.runPass();

    expect(h.row(a).state).toBe("done");
    expect(h.history(a)).toHaveLength(1);
    expect(h.ledger.entries()).toEqual([]);
    expect(h.calls).toHaveLength(0);
  });

  it("a protected entry stuck on history does not block another entry and is never re-persisted", async () => {
    const a = h.enqueue();
    const c = h.enqueue();
    for (const x of [a, c]) seedInFlight(x);
    h.real.appendDeliveryReceipt(makeReceipt({ messageId: a.messageId, issuingNodeId: PEER_B }));
    successEntry(a.messageId, { receiptPersistence: "completed", historyPersistence: "pending", stateUpdate: "pending" });
    successEntry(c.messageId, ALL_PENDING);
    h.fs.failNth("appendForwardingHistory", 1); // entry a

    await h.loop.runPass();

    expect(h.row(c).state).toBe("done");
    expect(h.ledger.isProtected(a.messageId)).toBe(true);
    expect(h.ledger.get(a.messageId)).toMatchObject({
      ops: { receiptPersistence: "completed", historyPersistence: "pending", stateUpdate: "pending" },
      unsettledPasses: 1,
    });
    expect(h.ledger.entries().map((e) => e.messageId)).toEqual([a.messageId]);
    expect(h.row(a).state).toBe("in_flight");

    await h.loop.runPass();

    expect(h.row(a).state).toBe("done");
    expect(h.history(a)).toHaveLength(1);
    expect(h.fs.callCount("appendDeliveryReceipt")).toBe(1); // only entry c's receipt
    expect(h.fs.callCount("recoverInFlight")).toBe(0);
    expect(h.calls).toHaveLength(0);
  });
});

describe("repeated failures of the final state update", () => {
  it("never repeats the receipt or history write, stays protected and never resends, then ends done on the first success", async () => {
    const a = h.enqueue();
    h.fs.fail("updateOutgoingState", { calls: [2, 3, 4, 5, 6, 7] }); // call 1 is the in_flight mark

    for (let i = 0; i < 6; i++) await h.loop.runPass();

    expect(h.row(a)).toMatchObject({ state: "in_flight", attemptCount: 0 });
    expect(h.ledger.isProtected(a.messageId)).toBe(true);
    expect(h.ledger.get(a.messageId)).toMatchObject({
      ops: { receiptPersistence: "completed", historyPersistence: "completed", stateUpdate: "pending" },
      unsettledPasses: 6,
    });
    expect(h.fs.callCount("appendDeliveryReceipt")).toBe(1);
    expect(h.fs.callCount("appendForwardingHistory")).toBe(1);
    expect(h.receipts(a)).toHaveLength(1);
    expect(h.history(a)).toHaveLength(1);
    expect(h.callsFor(a)).toHaveLength(1);
    expect(h.fs.callCount("recoverInFlight")).toBe(0);

    await h.loop.runPass(); // call 8 succeeds

    expect(h.row(a).state).toBe("done");
    expect(h.ledger.entries()).toEqual([]);
    expect(h.callsFor(a)).toHaveLength(1);
    expect(h.history(a)).toHaveLength(1);
  });
});

describe("storage exceptions and logging in Settlement (additional)", () => {
  it.each([
    ["receiptPersistence", "appendDeliveryReceipt", 1, { receiptPersistence: "pending", historyPersistence: "pending", stateUpdate: "pending" }],
    ["historyPersistence", "appendForwardingHistory", 1, { receiptPersistence: "completed", historyPersistence: "pending", stateUpdate: "pending" }],
    ["stateUpdate", "updateOutgoingState", 2, { receiptPersistence: "completed", historyPersistence: "completed", stateUpdate: "pending" }],
  ] as const)(
    "a throw in %s is absorbed, logged without payload data, and the next pass resumes there",
    async (opName, method, callNumber, expectedOps) => {
      const a = h.enqueue();
      h.fs.override(method, { calls: [callNumber], result: undefined }); // result.ok on undefined throws

      await expect(h.loop.runPass()).resolves.toBeUndefined();

      expect(h.ledger.get(a.messageId)?.ops).toEqual(expectedOps);
      expect(h.row(a).state).toBe("in_flight");
      const thrown = h.logger.records.filter((r) => r.message === "settlement operation threw");
      expect(thrown).toHaveLength(1);
      expect(thrown[0]?.fields).toEqual({ messageId: a.messageId, operation: opName, errorName: expect.any(String) });
      expect(h.logger.contains(SECRET_PAYLOAD)).toBe(false);

      await h.loop.runPass();

      expect(h.row(a).state).toBe("done");
      expect(h.callsFor(a)).toHaveLength(1);
      expect(h.receipts(a)).toHaveLength(1);
      expect(h.history(a)).toHaveLength(1);
      expect(h.ledger.entries()).toEqual([]);
    },
  );

  it("logs a failed operation with only messageId, operation and error kind", async () => {
    const a = h.enqueue();
    h.fs.failNth("appendDeliveryReceipt", 1);

    await h.loop.runPass();

    const failed = h.logger.records.filter((r) => r.message === "settlement operation failed");
    expect(failed).toHaveLength(1);
    expect(failed[0]).toMatchObject({ level: "warn" });
    expect(failed[0]?.fields).toEqual({ messageId: a.messageId, operation: "receiptPersistence", kind: "io" });
  });

  it("logs only the error name, never the exception message, when a storage call throws text containing the payload", async () => {
    const a = h.enqueue();
    const throwing = new Proxy(h.fs.storage, {
      get(target, prop, receiver): unknown {
        if (prop === "appendForwardingHistory") {
          return () => {
            throw new Error(`leak ${SECRET_PAYLOAD}`);
          };
        }
        return Reflect.get(target, prop, receiver);
      },
    });
    const loop = new SenderLoop({
      storage: throwing,
      neighbors: createNeighborRegistry([{ nodeId: PEER_B, url: "http://neighbor-02.invalid" }]),
      ledger: h.ledger,
      transport: (bundle, _url, neighborNodeId) => Promise.resolve(okFrom({ bundle, url: "", neighborNodeId })),
      clock: h.clock.now,
      config: DEFAULT_SENDER_CONFIG,
      log: h.logger,
    });

    await loop.runPass();

    expect(h.ledger.isProtected(a.messageId)).toBe(true);
    const thrown = h.logger.records.filter((r) => r.message === "settlement operation threw");
    expect(thrown).toHaveLength(1);
    expect(thrown[0]?.fields).toEqual({ messageId: a.messageId, operation: "historyPersistence", errorName: "Error" });
    expect(h.logger.contains(SECRET_PAYLOAD)).toBe(false);
  });
});
