import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Bundle } from "@relaymesh/core";
import { sendBundle, type TransportResult } from "../transport.js";
import { makeReceipt } from "./helpers/bundles.js";
import { startStubNeighbor, type StubNeighbor } from "./helpers/stub-neighbor.js";
import { PEER_B, SECRET_PAYLOAD, createSenderHarness, okFrom, type SenderHarness } from "./helpers/sender-harness.js";

/**
 * Task 10.6: shutdown abort handling, `drain` and `finalizeSettlement`.
 *
 * Storage is synchronous, so a pass can only be "between operations" (`isActive()` false while the pass still
 * runs) at synchronous points between rows or in microtask gaps. These tests reach such a point with the
 * failing-storage `onCall` hook, which runs inside a storage call made by the running pass.
 */

let h: SenderHarness;

beforeEach(async () => {
  h = await createSenderHarness();
});

afterEach(async () => {
  vi.useRealTimers();
  vi.restoreAllMocks();
  await h.cleanup();
});

/** Transport that holds every response until released and, like the real one, answers an abort of the Shutdown_Signal. */
function holdingTransport(): { release(result: TransportResult): void } {
  let release: (result: TransportResult) => void = () => undefined;
  h.setTransport(
    (call) =>
      new Promise<TransportResult>((resolve) => {
        release = resolve;
        call.opts?.shutdownSignal?.addEventListener("abort", () => resolve({ ok: false, kind: "aborted_by_shutdown" }), {
          once: true,
        });
      }),
  );
  return { release: (result) => release(result) };
}

function shutdownSignalOf(index = 0): AbortSignal {
  const signal = h.calls[index]?.opts?.shutdownSignal;
  if (signal === undefined) throw new Error("the loop did not pass a shutdownSignal to the transport");
  return signal;
}

const ALL_PENDING = { receiptPersistence: "pending", historyPersistence: "pending", stateUpdate: "pending" } as const;

/** A protected success entry: hop receipt stored, history and state pending, row in_flight. */
function protectedEntry(b: Bundle): void {
  h.real.updateOutgoingState(b.messageId, { state: "in_flight" });
  h.real.appendDeliveryReceipt(makeReceipt({ messageId: b.messageId, issuingNodeId: PEER_B }));
  h.ledger.create({
    messageId: b.messageId,
    outcome: { kind: "success", receipt: makeReceipt({ messageId: b.messageId, issuingNodeId: PEER_B }), nextHopNodeId: PEER_B },
    ops: { ...ALL_PENDING, receiptPersistence: "completed" },
  });
}

const stillFailing = (): Record<string, unknown>[] =>
  h.logger.records.filter((r) => r.level === "error" && r.message === "settlement still failing").map((r) => r.fields);

describe("whole-pass tracking (a, b)", () => {
  it("a: drain waits for the whole pass although isActive() is false between rows", async () => {
    h.enqueue();
    const second = h.enqueue();
    const events: string[] = [];
    let activeInGap: boolean | undefined;
    let drained: Promise<unknown> | undefined;
    h.fs.onCall("getBundle", 2, () => {
      activeInGap = h.loop.isActive(); // between rows: the pass runs, no operation does
      h.loop.stopScheduling();
      drained = h.loop.drain(60_000).then((r) => {
        events.push("drain-resolved");
        return r;
      });
    });

    const pass = h.loop.runPass().then(() => events.push("pass-ended"));
    await pass;
    expect(await drained).toEqual({ forcedAbort: false });

    expect(activeInGap).toBe(false);
    expect(events).toEqual(["pass-ended", "drain-resolved"]);
    expect(h.row(second).state).toBe("pending"); // the stop landed before the second row started
    expect(h.calls).toHaveLength(1);
  });

  it("b: finalizeSettlement called while a pass is between operations refuses and makes no storage call", async () => {
    h.enqueue();
    h.enqueue();
    const events: string[] = [];
    let refused: unknown;
    let storageCallsAcrossFinalize = -1;
    h.fs.onCall("getBundle", 2, () => {
      const before = h.fs.methodOrder().length;
      refused = h.loop.finalizeSettlement();
      storageCallsAcrossFinalize = h.fs.methodOrder().length - before;
    });

    const pass = h.loop.runPass().then(() => events.push("pass-ended"));
    await pass;

    expect(refused).toEqual({ refused: true, unsettledEntries: 0, recoveryRan: false, storageError: false });
    expect(storageCallsAcrossFinalize).toBe(0);
    expect(h.fs.callCount("recoverInFlight")).toBe(0);
    expect(h.fs.callCount("listOutgoing")).toBe(0);

    // Once the pass has ended the same call runs, and every storage call it makes comes after the pass.
    const mark = h.fs.methodOrder().length;
    expect(events).toEqual(["pass-ended"]);
    expect(h.loop.finalizeSettlement()).toMatchObject({ refused: false });
    expect(h.fs.methodOrder().length).toBeGreaterThan(mark);
  });

  it("refuses while a send is active and does nothing", async () => {
    const b = h.enqueue();
    holdingTransport();
    const pass = h.loop.runPass();
    expect(h.loop.isActive()).toBe(true);
    const mark = h.fs.methodOrder().length;

    expect(h.loop.finalizeSettlement()).toEqual({ refused: true, unsettledEntries: 0, recoveryRan: false, storageError: false });
    expect(h.fs.methodOrder().length).toBe(mark);
    expect(h.row(b).state).toBe("in_flight");

    await h.loop.drain(0);
    await pass;
  });
});

describe("stopping the schedule (c)", () => {
  it("c: arms no timer after a stop, starts no further row, and a late runPass makes no storage call", async () => {
    vi.useFakeTimers();
    const r1 = h.enqueue();
    const r2 = h.enqueue();
    const transport = holdingTransport();

    h.loop.start();
    await vi.advanceTimersByTimeAsync(0);
    expect(h.calls).toHaveLength(1);
    h.loop.stopScheduling();
    const first = h.calls[0];
    if (first === undefined) throw new Error("no call");
    transport.release(okFrom(first));
    await vi.advanceTimersByTimeAsync(0);

    expect(h.row(r1).state).toBe("done"); // the current row finished and was settled
    expect(h.row(r2).state).toBe("pending"); // no further row, no in_flight update
    expect(h.calls).toHaveLength(1);
    expect(h.loop.isActive()).toBe(false);

    await vi.advanceTimersByTimeAsync(10_000);
    expect(vi.getTimerCount()).toBe(0);
    expect(h.fs.callCount("listPendingOutgoing")).toBe(1);

    h.fs.resetCounts();
    await h.loop.runPass(); // late call
    expect(h.fs.methodOrder()).toEqual([]);
    expect(h.calls).toHaveLength(1);
  });

  it("finalizeSettlement stops scheduling for good, so no pass can touch storage after it returns", async () => {
    h.enqueue();
    expect(h.loop.finalizeSettlement()).toMatchObject({ refused: false });
    h.fs.resetCounts();
    await h.loop.runPass();
    h.loop.start();
    expect(h.fs.methodOrder()).toEqual([]);
    expect(h.calls).toEqual([]);
  });
});

describe("drain and the Shutdown_Signal (d)", () => {
  it("d: fires the signal only when the budget elapses, then waits for the aborted send", async () => {
    vi.useFakeTimers();
    const b = h.enqueue();
    holdingTransport();
    const pass = h.loop.runPass();
    h.loop.stopScheduling();
    const drained = h.loop.drain(5000);
    let settled = false;
    void drained.then(() => (settled = true));

    await vi.advanceTimersByTimeAsync(4999);
    expect(shutdownSignalOf().aborted).toBe(false);
    expect(settled).toBe(false);

    await vi.advanceTimersByTimeAsync(1);
    expect(shutdownSignalOf().aborted).toBe(true);
    expect(await drained).toEqual({ forcedAbort: true });
    await pass;
    expect(h.loop.isActive()).toBe(false);
    expect(h.row(b).state).toBe("pending");
    expect(vi.getTimerCount()).toBe(0);
  });

  it("d: timeoutMs 0 fires the signal at once", async () => {
    h.enqueue();
    holdingTransport();
    const pass = h.loop.runPass();
    h.loop.stopScheduling();

    const drained = h.loop.drain(0);
    expect(shutdownSignalOf().aborted).toBe(true);
    expect(await drained).toEqual({ forcedAbort: true });
    await pass;
  });

  it("d: a drain that finishes before the budget never fires the signal", async () => {
    vi.useFakeTimers();
    const b = h.enqueue();
    const transport = holdingTransport();
    const pass = h.loop.runPass();
    h.loop.stopScheduling();
    const drained = h.loop.drain(5000);

    await vi.advanceTimersByTimeAsync(1000);
    const first = h.calls[0];
    if (first === undefined) throw new Error("no call");
    transport.release(okFrom(first));

    expect(await drained).toEqual({ forcedAbort: false });
    await pass;
    expect(shutdownSignalOf().aborted).toBe(false);
    expect(h.row(b).state).toBe("done");
    expect(vi.getTimerCount()).toBe(0);
  });

  it("returns at once when no pass is running, and drain is safe to call repeatedly and concurrently", async () => {
    expect(await h.loop.drain(1000)).toEqual({ forcedAbort: false });
    h.enqueue();
    holdingTransport();
    const pass = h.loop.runPass();
    h.loop.stopScheduling();
    const [a, b] = await Promise.all([h.loop.drain(0), h.loop.drain(0), pass]);
    expect(a).toEqual({ forcedAbort: true });
    expect(b).toEqual({ forcedAbort: true });
    expect(await h.loop.drain(0)).toEqual({ forcedAbort: false });
  });
});

describe("aborted_by_shutdown handling (e, f)", () => {
  it("e, f: counts nothing, creates no entry or failure log, and restores only the state to pending", async () => {
    const b = h.enqueue();
    h.real.updateOutgoingState(b.messageId, { attemptCount: 3 });
    const before = h.row(b);
    const spy = vi.spyOn(h.real, "updateOutgoingState");
    holdingTransport();

    const pass = h.loop.runPass();
    h.loop.stopScheduling();
    await h.loop.drain(0);
    await pass;

    expect(h.row(b)).toEqual({ ...before, state: "pending" }); // attemptCount 3 and nextAttemptAt unchanged
    expect(spy.mock.calls.map((c) => c[1])).toEqual([{ state: "in_flight" }, { state: "pending" }]);
    expect(h.ledger.entries()).toEqual([]);
    expect(h.logger.at("warn")).toEqual([]);
    expect(h.logger.at("error")).toEqual([]);
    expect(h.logger.records.some((r) => r.message === "outgoing row failed")).toBe(false);
    expect(h.logger.at("info").map((r) => r.fields)).toEqual([{ messageId: b.messageId }]);
    expect(h.fs.callCount("recoverInFlight")).toBe(0);
  });

  it("e: starts no further row after the abort even when scheduling was not stopped", async () => {
    const first = h.enqueue();
    const second = h.enqueue();
    holdingTransport();
    const pass = h.loop.runPass();
    await h.loop.drain(0);
    await pass;
    expect(h.calls).toHaveLength(1);
    expect(h.row(first).state).toBe("pending");
    expect(h.row(second).state).toBe("pending");
  });

  it("e: a complete valid receipt that arrived before the abort took effect is settled as success", async () => {
    const b = h.enqueue();
    const spy = vi.spyOn(h.real, "updateOutgoingState");
    h.setTransport(
      (call) =>
        new Promise<TransportResult>((resolve) => {
          call.opts?.shutdownSignal?.addEventListener("abort", () => resolve(okFrom(call)), { once: true });
        }),
    );

    const pass = h.loop.runPass();
    h.loop.stopScheduling();
    const drained = await h.loop.drain(0);
    await pass;

    expect(drained.forcedAbort).toBe(true);
    expect(h.row(b)).toMatchObject({ state: "done", attemptCount: 0 });
    expect(h.receipts(b)).toHaveLength(1);
    expect(h.history(b)).toHaveLength(1);
    expect(spy.mock.calls.map((c) => c[1])).toEqual([{ state: "in_flight" }, { state: "done" }]);
    expect(h.ledger.entries()).toEqual([]);
  });

});

describe("failed targeted restore and finalizeSettlement (g, i)", () => {
  /** Runs one send, aborts it with drain(0) and leaves the row `in_flight` because the restore (call 2) failed. */
  async function abortWithFailedRestore(options: { throwing?: boolean } = {}): Promise<Bundle> {
    const b = h.enqueue();
    h.real.updateOutgoingState(b.messageId, { attemptCount: 2 });
    if (options.throwing === true) {
      const original = h.real.updateOutgoingState.bind(h.real);
      let calls = 0;
      vi.spyOn(h.real, "updateOutgoingState").mockImplementation((...args) => {
        calls += 1;
        if (calls === 2) throw new Error(`leak ${SECRET_PAYLOAD}`);
        return original(...args);
      });
    } else {
      h.fs.failNth("updateOutgoingState", 2);
    }
    holdingTransport();
    const pass = h.loop.runPass();
    h.loop.stopScheduling();
    await h.loop.drain(0);
    await pass;
    return b;
  }

  it.each([{ throwing: false }, { throwing: true }])(
    "g: a failed restore (throwing=$throwing) leaves the row in_flight with no global recovery; finalize restores it through the guard",
    async ({ throwing }) => {
      const b = await abortWithFailedRestore({ throwing });
      expect(h.row(b)).toMatchObject({ state: "in_flight", attemptCount: 2 });
      expect(h.fs.callCount("recoverInFlight")).toBe(0);
      expect(h.ledger.entries()).toEqual([]);
      expect(h.logger.records.some((r) => r.fields["messageId"] === b.messageId && r.level !== "info")).toBe(true);
      expect(h.logger.contains(SECRET_PAYLOAD)).toBe(false);
      const before = h.row(b);

      const result = h.loop.finalizeSettlement();

      expect(result).toEqual({ refused: false, unsettledEntries: 0, recoveryRan: true, storageError: false });
      expect(h.fs.callCount("recoverInFlight")).toBe(1);
      expect(h.row(b)).toEqual({ ...before, state: "pending" }); // attemptCount and nextAttemptAt unchanged
      expect(h.calls).toHaveLength(1);
    },
  );

  it("g: with a protected entry the row stays in_flight and recoverInFlight is not called", async () => {
    const p = h.enqueue();
    protectedEntry(p);
    h.fs.fail("appendForwardingHistory", { always: true });
    const r = await abortWithFailedRestore();
    h.fs.resetCounts();

    const result = h.loop.finalizeSettlement();

    expect(result).toEqual({ refused: false, unsettledEntries: 1, recoveryRan: false, storageError: true });
    expect(h.fs.callCount("recoverInFlight")).toBe(0);
    expect(h.row(r).state).toBe("in_flight");
    expect(h.row(p).state).toBe("in_flight");
    expect(h.ledger.isProtected(p.messageId)).toBe(true);
  });

  it("g: refuses with sender_active when the guard sees an active operation, with zero storage calls from the guard", async () => {
    const b = await abortWithFailedRestore();
    h.fs.resetCounts();
    vi.spyOn(h.loop, "isActive").mockReturnValueOnce(false).mockReturnValue(true); // finalize's own check, then the guard's

    const result = h.loop.finalizeSettlement();

    expect(result).toEqual({ refused: false, unsettledEntries: 0, recoveryRan: false, storageError: false });
    expect(h.fs.methodOrder()).toEqual([]);
    expect(h.row(b).state).toBe("in_flight");
    expect(h.logger.records.some((r) => r.message === "recovery did not run" && r.fields["reason"] === "sender_active")).toBe(true);
  });

  it("g: a failed scan skips recovery, reports storageError and leaves the row in_flight", async () => {
    const b = await abortWithFailedRestore();
    h.fs.resetCounts();
    h.fs.fail("listOutgoing", { calls: [1] });

    const result = h.loop.finalizeSettlement();

    expect(result).toEqual({ refused: false, unsettledEntries: 0, recoveryRan: false, storageError: true });
    expect(h.fs.callCount("recoverInFlight")).toBe(0);
    expect(h.row(b).state).toBe("in_flight");
  });

  it("i: guarded recovery runs only after the pass and its operations ended, with the predicate false", async () => {
    const events: string[] = [];
    const original = h.real.recoverInFlight.bind(h.real);
    vi.spyOn(h.real, "recoverInFlight").mockImplementation(() => {
      events.push(`recover(active=${String(h.loop.isActive())})`);
      return original();
    });
    h.enqueue();
    h.fs.failNth("updateOutgoingState", 2);
    holdingTransport();
    const pass = h.loop.runPass().then(() => events.push("pass-ended"));
    h.loop.stopScheduling();
    await h.loop.drain(0);
    await pass;
    const mark = h.fs.methodOrder().length;

    h.loop.finalizeSettlement();

    expect(events).toEqual(["pass-ended", "recover(active=false)"]);
    expect(h.fs.methodOrder().slice(mark)).toEqual(["listOutgoing", "getDeliveryReceipts", "recoverInFlight"]);
  });
});

describe("finalize settlement retry (h)", () => {
  it("h: retires a retried entry and finishes the row without a second send", async () => {
    const b = h.enqueue();
    h.fs.fail("appendDeliveryReceipt", { calls: [1] });
    await h.loop.runPass();
    expect(h.ledger.get(b.messageId)?.unsettledPasses).toBe(1);

    const result = h.loop.finalizeSettlement();

    expect(result).toMatchObject({ refused: false, unsettledEntries: 0, storageError: false });
    expect(h.row(b).state).toBe("done");
    expect(h.receipts(b)).toHaveLength(1);
    expect(h.calls).toHaveLength(1);
    expect(h.ledger.entries()).toEqual([]);
  });

  it("h: a protected entry is retried and logged per failed attempt, never retired, resent or recovered, and is reported", async () => {
    const b = h.enqueue();
    h.fs.fail("appendForwardingHistory", { always: true });
    await h.loop.runPass(); // creating pass: receipt stored, history fails => unsettledPasses 1
    h.loop.stopScheduling();
    expect(h.ledger.isProtected(b.messageId)).toBe(true);

    const first = h.loop.finalizeSettlement();
    const second = h.loop.finalizeSettlement(); // idempotent: repeats the retry and nothing else

    expect(first).toEqual({ refused: false, unsettledEntries: 1, recoveryRan: false, storageError: true });
    expect(second).toEqual(first);
    expect(stillFailing()).toEqual([1, 2, 3].map((n) => ({ messageId: b.messageId, unsettledPasses: n, protected: true })));
    expect(h.fs.callCount("recoverInFlight")).toBe(0);
    expect(h.row(b).state).toBe("in_flight");
    expect(h.receipts(b)).toHaveLength(1);
    expect(h.calls).toHaveLength(1);
    expect(h.ledger.isProtected(b.messageId)).toBe(true);
  });

  it("h: an unprotected entry that still fails is logged, then retired through the guarded recovery with the gate lifted", async () => {
    const b = h.enqueue();
    h.fs.fail("appendDeliveryReceipt", { calls: [1, 2] });
    await h.loop.runPass();

    const result = h.loop.finalizeSettlement();

    expect(stillFailing()).toEqual([
      { messageId: b.messageId, unsettledPasses: 1, protected: false },
      { messageId: b.messageId, unsettledPasses: 2, protected: false },
    ]);
    expect(result).toMatchObject({ refused: false, unsettledEntries: 0, recoveryRan: true });
    expect(h.fs.callCount("recoverInFlight")).toBe(1);
    expect(h.row(b).state).toBe("pending");
    expect(h.ledger.entries()).toEqual([]);
  });
});

/**
 * Task 10.7 / Requirement 10.35: the SenderLoop driving the REAL `sendBundle` against a real stub neighbor over
 * HTTP. The harness transport only redirects the call to the stub's URL; the options the loop passes
 * (`timeoutMs`, `shutdownSignal`) reach the real transport unchanged.
 */
describe("real HTTP transport through the SenderLoop", () => {
  const stubs: StubNeighbor[] = [];
  afterEach(async () => {
    await Promise.all(stubs.splice(0).map((s) => s.close()));
  });

  async function stubNeighbor(...responses: Parameters<typeof startStubNeighbor>): Promise<StubNeighbor> {
    const s = await startStubNeighbor(...responses);
    stubs.push(s);
    return s;
  }

  function useRealTransport(target: StubNeighbor | string): void {
    const url = typeof target === "string" ? target : target.url;
    h.setTransport((call) => sendBundle(call.bundle, url, call.neighborNodeId, call.opts ?? { timeoutMs: 5000 }));
  }

  const goodBody = (b: Bundle): { receipt: unknown; duplicate: boolean } => ({
    receipt: makeReceipt({ messageId: b.messageId, issuingNodeId: PEER_B }),
    duplicate: false,
  });

  it("Shutdown_Signal fires while the stub holds the response: row pending, attemptCount and nextAttemptAt unchanged, no entry, no failure, no further row", async () => {
    const first = h.enqueue();
    const second = h.enqueue();
    h.real.updateOutgoingState(first.messageId, { attemptCount: 3 });
    const before = h.row(first);
    const secondBefore = h.row(second);
    const s = await stubNeighbor({ hang: true });
    useRealTransport(s);

    const pass = h.loop.runPass();
    await s.waitForRequests(1); // the stub has the request and holds the response
    h.loop.stopScheduling();
    const spy = vi.spyOn(h.real, "updateOutgoingState");
    const drained = await h.loop.drain(0);
    await pass;

    expect(drained).toEqual({ forcedAbort: true });
    expect(s.requestCount()).toBe(1);
    expect(h.row(first)).toEqual({ ...before, state: "pending" });
    expect(h.row(second)).toEqual(secondBefore); // never started
    expect(spy.mock.calls.map((c) => c[1])).toEqual([{ state: "pending" }]);
    expect(h.ledger.entries()).toEqual([]);
    expect(h.logger.at("warn")).toEqual([]);
    expect(h.logger.at("error")).toEqual([]);
    expect(h.logger.records.some((r) => r.message === "outgoing row failed")).toBe(false);
    expect(h.logger.at("info").map((r) => r.fields)).toEqual([{ messageId: first.messageId }]);
    expect(h.fs.callCount("recoverInFlight")).toBe(0);
    expect(h.loop.isActive()).toBe(false);
  });

  it("a complete valid receipt received before the abort takes effect: Settlement in progress is not interrupted and the row reaches done", async () => {
    const b = h.enqueue();
    const s = await stubNeighbor({ body: goodBody(b) });
    useRealTransport(s);
    let drained: Promise<unknown> | undefined;
    let aborted: boolean | undefined;
    // Inside the first Settlement operation of the pass: the response is complete, the signal fires now.
    h.fs.onCall("appendDeliveryReceipt", 1, () => {
      h.loop.stopScheduling();
      drained = h.loop.drain(0);
      aborted = shutdownSignalOf().aborted;
    });

    await h.loop.runPass();

    expect(aborted).toBe(true);
    expect(await drained).toEqual({ forcedAbort: false }); // no send was running when the signal fired
    expect(s.requestCount()).toBe(1);
    expect(h.row(b)).toMatchObject({ state: "done", attemptCount: 0 });
    expect(h.receipts(b)).toHaveLength(1);
    expect(h.history(b)).toHaveLength(1);
    expect(h.ledger.entries()).toEqual([]);
    expect(h.logger.at("warn")).toEqual([]);
    expect(h.logger.at("error")).toEqual([]);
  });

  it("a normal timeout still yields timeout while the Shutdown_Signal exists but has not fired", async () => {
    await h.cleanup();
    h = await createSenderHarness({ config: { sendTimeoutMs: 500, maxAttempts: 1 } });
    // The Send_Timeout timer starts before the connection is made. 500 ms leaves ample margin for the request to
    // reach the stub under CPU load, so requestCount() is 1 before the timeout fires; the pass itself waits
    // for the timeout, so no extra synchronization is needed.
    const b = h.enqueue();
    const s = await stubNeighbor({ hang: true });
    useRealTransport(s);

    await h.loop.runPass();

    expect(s.requestCount()).toBe(1);
    expect(shutdownSignalOf().aborted).toBe(false);
    expect(h.row(b)).toMatchObject({ state: "failed", attemptCount: 1 });
    expect(h.logger.records.filter((r) => r.message === "outgoing row failed").map((r) => r.fields)).toEqual([
      { messageId: b.messageId, neighborNodeId: PEER_B, attemptCount: 1, reason: "timeout" },
    ]);
    expect(h.logger.records.some((r) => r.message === "send aborted by shutdown")).toBe(false);
  });

  it("a connection refusal still yields connection_error and a counted, backed-off attempt while the Shutdown_Signal has not fired", async () => {
    const b = h.enqueue();
    const gone = await startStubNeighbor();
    const deadUrl = gone.url;
    await gone.close();
    useRealTransport(deadUrl);
    const now = h.clock.now();

    await h.loop.runPass();

    expect(shutdownSignalOf().aborted).toBe(false);
    expect(h.row(b)).toMatchObject({ state: "pending", attemptCount: 1, nextAttemptAt: now + 1000 });
    expect(h.logger.records.some((r) => r.message === "send aborted by shutdown")).toBe(false);
    expect(h.ledger.entries()).toEqual([]);

    // The same refusal as a terminal failure carries the reason in the log.
    await h.cleanup();
    h = await createSenderHarness({ config: { maxAttempts: 1 } });
    const c = h.enqueue();
    useRealTransport(deadUrl);
    await h.loop.runPass();
    expect(h.logger.records.filter((r) => r.message === "outgoing row failed").map((r) => r.fields)).toEqual([
      { messageId: c.messageId, neighborNodeId: PEER_B, attemptCount: 1, reason: "connection_error" },
    ]);
  });
});

describe("repeatability and logging (j)", () => {
  it("j: drain and finalizeSettlement can be called twice, and no payload reaches a log", async () => {
    const b = h.enqueue({ payload: { text: SECRET_PAYLOAD } });
    holdingTransport();
    const pass = h.loop.runPass();
    h.loop.stopScheduling();
    await h.loop.drain(0);
    await h.loop.drain(0);
    await pass;

    expect(h.loop.finalizeSettlement()).toMatchObject({ refused: false, unsettledEntries: 0 });
    expect(h.loop.finalizeSettlement()).toMatchObject({ refused: false, unsettledEntries: 0 });
    expect(h.row(b).state).toBe("pending");
    expect(h.calls).toHaveLength(1);
    expect(h.logger.records.length).toBeGreaterThan(0);
    expect(h.logger.contains(SECRET_PAYLOAD)).toBe(false);
  });

  it("passes a not-yet-aborted shutdownSignal to every transport call", async () => {
    h.enqueue();
    await h.loop.runPass();
    expect(shutdownSignalOf().aborted).toBe(false);
  });
});
