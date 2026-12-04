import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createNeighborRegistry } from "../neighbor-registry.js";
import { SenderLoop, backoffDelay, classifyFailure } from "../sender-loop.js";
import type { TransportFailureReason } from "../transport.js";
import { fakeMessageId, makeReceipt } from "./helpers/bundles.js";
import {
  DEFAULT_SENDER_CONFIG,
  PEER_B,
  PEER_C,
  SECRET_PAYLOAD,
  STRANGER,
  createSenderHarness,
  okFrom,
  type SenderHarness,
} from "./helpers/sender-harness.js";

let h: SenderHarness;

beforeEach(async () => {
  h = await createSenderHarness();
});

afterEach(async () => {
  vi.useRealTimers();
  await h.cleanup();
});

const writes = (): string[] =>
  h.fs
    .methodOrder()
    .filter((m) => ["updateOutgoingState", "appendDeliveryReceipt", "appendForwardingHistory"].includes(m));

describe("backoffDelay and classifyFailure (pure)", () => {
  const config = { backoffBaseMs: 1000, backoffMaxMs: 60_000, maxAttempts: 8 };

  it("matches the Requirement 5 worked example", () => {
    expect([1, 2, 3, 4, 5, 6, 7].map((n) => backoffDelay(n, config))).toEqual([
      1000, 2000, 4000, 8000, 16000, 32000, 60000,
    ]);
  });

  it("increments attemptCount once and schedules now + delay for a temporary failure", () => {
    expect(classifyFailure({ attemptCount: 0, kind: "temporary", now: 5000, config })).toEqual({
      state: "pending",
      attemptCount: 1,
      nextAttemptAt: 6000,
    });
    expect(classifyFailure({ attemptCount: 1, kind: "temporary", now: 5000, config })).toEqual({
      state: "pending",
      attemptCount: 2,
      nextAttemptAt: 7000,
    });
  });

  it("fails at maxAttempts and on a permanent failure without touching nextAttemptAt", () => {
    expect(classifyFailure({ attemptCount: 7, kind: "temporary", now: 5000, config })).toEqual({
      state: "failed",
      attemptCount: 8,
    });
    expect(classifyFailure({ attemptCount: 0, kind: "permanent", now: 5000, config })).toEqual({
      state: "failed",
      attemptCount: 1,
    });
  });
});

describe("success path", () => {
  it("moves pending -> in_flight -> done with one transport call, one receipt and one history row", async () => {
    const b = h.enqueue();
    let stateDuringSend: string | undefined;
    h.setTransport((call) => {
      stateDuringSend = h.row(call.bundle).state;
      return okFrom(call);
    });

    await h.loop.runPass();

    expect(stateDuringSend).toBe("in_flight");
    expect(h.callsFor(b)).toHaveLength(1);
    expect(h.calls[0]?.neighborNodeId).toBe(PEER_B);
    expect(h.row(b)).toMatchObject({ state: "done", attemptCount: 0 });
    expect(h.receipts(b)).toHaveLength(1);
    expect(h.receipts(b)[0]).toMatchObject({ receiptType: "hop", issuingNodeId: PEER_B });
    expect(h.history(b)).toEqual([{ messageId: b.messageId, forwardedToNodeId: PEER_B, forwardTime: h.clock.now() }]);
    expect(h.ledger.entries()).toEqual([]);
  });

  it("performs the write operations in order: in_flight, receipt, history, done", async () => {
    h.enqueue();
    await h.loop.runPass();
    expect(writes()).toEqual([
      "updateOutgoingState",
      "appendDeliveryReceipt",
      "appendForwardingHistory",
      "updateOutgoingState",
    ]);
  });

  it("treats the duplicate flag as informational: a valid receipt still settles to done", async () => {
    const b = h.enqueue();
    h.setTransport((call) => okFrom(call, true));
    await h.loop.runPass();
    expect(h.row(b).state).toBe("done");
  });

  it("rejects a receipt from a node other than the next hop and stores nothing", async () => {
    const b = h.enqueue();
    h.setTransport((call) => ({
      ok: true,
      receipt: makeReceipt({ messageId: call.bundle.messageId, issuingNodeId: PEER_C }),
      duplicate: false,
    }));

    await h.loop.runPass();

    expect(h.row(b)).toMatchObject({ state: "pending", attemptCount: 1 });
    expect(h.receipts(b)).toEqual([]);
    expect(h.history(b)).toEqual([]);
  });
});

describe("failure classification and backoff", () => {
  it("follows the worked backoff example for 8 consecutive temporary failures", async () => {
    const b = h.enqueue();
    h.setTransport(() => ({ ok: false, kind: "temporary", reason: "timeout" }));
    const delays = [1000, 2000, 4000, 8000, 16000, 32000, 60000];

    for (let i = 0; i < delays.length; i++) {
      const recordedAt = h.clock.now();
      await h.loop.runPass();
      const row = h.row(b);
      expect(row).toMatchObject({ state: "pending", attemptCount: i + 1, nextAttemptAt: recordedAt + (delays[i] ?? 0) });
      h.clock.set(row.nextAttemptAt);
    }
    const lastNextAttemptAt = h.row(b).nextAttemptAt;

    await h.loop.runPass();
    expect(h.row(b)).toMatchObject({ state: "failed", attemptCount: 8, nextAttemptAt: lastNextAttemptAt });
    expect(h.calls).toHaveLength(8);

    h.clock.advance(1_000_000);
    await h.loop.runPass();
    expect(h.calls).toHaveLength(8);
  });

  it("sends a row not yet due only after its nextAttemptAt", async () => {
    const b = h.enqueue();
    h.real.updateOutgoingState(b.messageId, { nextAttemptAt: h.clock.now() + 5000 });
    await h.loop.runPass();
    expect(h.calls).toHaveLength(0);
    h.clock.advance(5000);
    await h.loop.runPass();
    expect(h.calls).toHaveLength(1);
  });

  it("fails permanently at once with attemptCount + 1 and logs messageId, neighbor, attempt count and reason", async () => {
    const b = h.enqueue();
    h.setTransport(() => ({ ok: false, kind: "permanent", reason: "http_400", code: "invalid_bundle" }));
    await h.loop.runPass();

    expect(h.row(b)).toMatchObject({ state: "failed", attemptCount: 1 });
    expect(h.calls).toHaveLength(1);
    const failed = h.logger.records.find((r) => r.message === "outgoing row failed");
    expect(failed?.fields).toEqual({ messageId: b.messageId, neighborNodeId: PEER_B, attemptCount: 1, reason: "http_400" });
  });

  it("treats invalid_receipt as temporary", async () => {
    const b = h.enqueue();
    h.setTransport(() => ({ ok: false, kind: "temporary", reason: "invalid_receipt" }));
    await h.loop.runPass();
    expect(h.row(b)).toMatchObject({ state: "pending", attemptCount: 1 });
  });

  it("does not count aborted_by_shutdown, creates no entry, starts no further row and logs only the messageId", async () => {
    const first = h.enqueue();
    const second = h.enqueue();
    const before = h.row(first);
    h.setTransport(() => ({ ok: false, kind: "aborted_by_shutdown" }));

    await h.loop.runPass();

    // Task 10.6: the targeted restore returns the row to pending, attemptCount and nextAttemptAt unchanged.
    expect(h.row(first)).toEqual(before);
    expect(h.row(second).state).toBe("pending");
    expect(h.callsFor(second)).toEqual([]);
    expect(h.ledger.entries()).toEqual([]);
    expect(h.logger.at("warn")).toEqual([]);
    expect(h.logger.at("error")).toEqual([]);
    expect(h.logger.at("info").map((r) => r.fields)).toEqual([{ messageId: first.messageId }]);
  });

  it("fails an expired Bundle without a send and without changing attemptCount", async () => {
    const b = h.enqueue({ ttlMs: 1000 });
    h.clock.advance(1000);
    await h.loop.runPass();
    expect(h.row(b)).toMatchObject({ state: "failed", attemptCount: 0 });
    expect(h.calls).toHaveLength(0);
    expect(h.logger.records.find((r) => r.message === "outgoing row failed")?.fields).toMatchObject({
      messageId: b.messageId,
      reason: "expired",
    });
  });

  it("fails a row whose next hop is not a configured neighbor without a send or attempt increment", async () => {
    const b = h.enqueue({ nextHop: STRANGER });
    await h.loop.runPass();
    expect(h.row(b)).toMatchObject({ state: "failed", attemptCount: 0 });
    expect(h.calls).toHaveLength(0);
    expect(h.logger.records.some((r) => r.fields["messageId"] === b.messageId)).toBe(true);
  });

  it("treats a missing Bundle as a temporary failure with no transport call", async () => {
    const b = h.enqueue();
    h.fs.override("getBundle", { calls: [1], result: { ok: true, value: undefined } });
    await h.loop.runPass();
    expect(h.row(b)).toMatchObject({ state: "pending", attemptCount: 1, nextAttemptAt: h.clock.now() + 1000 });
    expect(h.calls).toHaveLength(0);
  });

  it("treats a getBundle storage error as a temporary failure and logs the kind", async () => {
    const b = h.enqueue();
    h.fs.fail("getBundle", { calls: [1] });
    await h.loop.runPass();
    expect(h.row(b)).toMatchObject({ state: "pending", attemptCount: 1 });
    expect(h.calls).toHaveLength(0);
    expect(h.logger.records.some((r) => r.fields["messageId"] === b.messageId && r.fields["kind"] === "io")).toBe(true);
  });

  it("skips a row when the in_flight update fails, sends nothing and retries on the next pass", async () => {
    const b = h.enqueue();
    h.fs.failNth("updateOutgoingState", 1);
    await h.loop.runPass();
    expect(h.row(b)).toMatchObject({ state: "pending", attemptCount: 0 });
    expect(h.calls).toHaveLength(0);
    expect(h.ledger.entries()).toEqual([]);

    await h.loop.runPass();
    expect(h.row(b).state).toBe("done");
    expect(h.calls).toHaveLength(1);
  });

  it("turns an unexpected exception after in_flight into a temporary internal_error", async () => {
    const b = h.enqueue();
    h.setTransport(() => {
      throw new Error("boom");
    });
    await h.loop.runPass();
    expect(h.row(b)).toMatchObject({ state: "pending", attemptCount: 1, nextAttemptAt: h.clock.now() + 1000 });
  });

  it("reports internal_error as the reason when the exception exhausts maxAttempts", async () => {
    await h.cleanup();
    h = await createSenderHarness({ config: { maxAttempts: 1 } });
    const b = h.enqueue();
    h.setTransport(() => {
      throw new Error("boom");
    });
    await h.loop.runPass();
    expect(h.row(b)).toMatchObject({ state: "failed", attemptCount: 1 });
    expect(h.logger.records.find((r) => r.message === "outgoing row failed")?.fields["reason"]).toBe("internal_error");
  });
});

describe("pass behavior", () => {
  it("never marks done on anything but a valid hop receipt", async () => {
    const b = h.enqueue();
    h.setTransport(() => ({ ok: false, kind: "temporary", reason: "http_503" }));
    await h.loop.runPass();
    expect(h.row(b).state).toBe("pending");
    expect(h.receipts(b)).toEqual([]);
    expect(h.history(b)).toEqual([]);
  });

  it("sends rows in the order returned by listPendingOutgoing (priority first)", async () => {
    const low = h.enqueue({ priority: "LOW" });
    const critical = h.enqueue({ priority: "CRITICAL" });
    const normal = h.enqueue({ priority: "NORMAL" });
    await h.loop.runPass();
    expect(h.calls.map((c) => c.bundle.messageId)).toEqual([critical.messageId, normal.messageId, low.messageId]);
  });

  it("processes rows one at a time", async () => {
    h.enqueue();
    h.enqueue();
    let concurrent = 0;
    let peak = 0;
    h.setTransport(async (call) => {
      concurrent += 1;
      peak = Math.max(peak, concurrent);
      await Promise.resolve();
      concurrent -= 1;
      return okFrom(call);
    });
    await h.loop.runPass();
    expect(peak).toBe(1);
    expect(h.calls).toHaveLength(2);
  });

  it("runs at most one pass at a time: a second call returns the running pass", async () => {
    h.enqueue();
    let release: () => void = () => undefined;
    h.setTransport(
      (call) =>
        new Promise((resolve) => {
          release = () => resolve(okFrom(call));
        }),
    );

    const first = h.loop.runPass();
    expect(h.loop.isActive()).toBe(true);
    const second = h.loop.runPass();
    expect(second).toBe(first);
    expect(h.calls).toHaveLength(1);

    release();
    await first;
    expect(h.loop.isActive()).toBe(false);
    expect(h.calls).toHaveLength(1);

    await h.loop.runPass();
    expect(h.fs.callCount("listPendingOutgoing")).toBe(2);
  });

  it("logs a failed listPendingOutgoing and ends the pass without throwing", async () => {
    h.enqueue();
    h.fs.fail("listPendingOutgoing", { calls: [1] });
    await expect(h.loop.runPass()).resolves.toBeUndefined();
    expect(h.calls).toHaveLength(0);
    expect(h.logger.at("warn").some((r) => r.fields["kind"] === "io")).toBe(true);
  });

  it("starts no further row after stopScheduling and still settles the active row", async () => {
    const first = h.enqueue();
    const second = h.enqueue();
    h.setTransport((call) => {
      h.loop.stopScheduling();
      return okFrom(call);
    });
    await h.loop.runPass();
    expect(h.row(first).state).toBe("done");
    expect(h.row(second).state).toBe("pending");
    expect(h.calls).toHaveLength(1);
  });

  it("never calls recoverInFlight and never logs a payload, across success and failure outcomes", async () => {
    h.enqueue();
    h.enqueue();
    h.enqueue({ nextHop: STRANGER });
    let n = 0;
    h.setTransport((call) =>
      (n += 1) === 1 ? okFrom(call) : { ok: false, kind: "permanent", reason: "http_404" },
    );
    h.fs.failNth("appendForwardingHistory", 1);
    await h.loop.runPass();
    await h.loop.runPass();

    expect(h.fs.callCount("recoverInFlight")).toBe(0);
    expect(h.logger.records.length).toBeGreaterThan(0);
    expect(h.logger.contains(SECRET_PAYLOAD)).toBe(false);
  });
});

describe("scheduling and deferred-recovery state", () => {
  it("start() runs a pass, arms the next one pollIntervalMs after it finishes, and stopScheduling halts it", async () => {
    vi.useFakeTimers();
    const first = h.enqueue();
    h.loop.start();
    h.loop.start();

    await vi.advanceTimersByTimeAsync(0);
    expect(h.row(first).state).toBe("done");
    expect(h.fs.callCount("listPendingOutgoing")).toBe(1);

    const second = h.enqueue();
    await vi.advanceTimersByTimeAsync(999);
    expect(h.row(second).state).toBe("pending");
    await vi.advanceTimersByTimeAsync(1);
    expect(h.row(second).state).toBe("done");
    expect(h.fs.callCount("listPendingOutgoing")).toBe(2);

    h.loop.stopScheduling();
    const third = h.enqueue();
    await vi.advanceTimersByTimeAsync(10_000);
    expect(h.row(third).state).toBe("pending");

    h.loop.start();
    await vi.advanceTimersByTimeAsync(10_000);
    expect(h.row(third).state).toBe("pending");
  });

  it("markRecoveryDeferred only records state and touches neither storage nor transport", () => {
    expect(h.loop.isRecoveryDeferred()).toBe(false);
    h.loop.markRecoveryDeferred();
    expect(h.loop.isRecoveryDeferred()).toBe(true);
    expect(h.fs.methodOrder()).toEqual([]);
    expect(h.calls).toEqual([]);
  });
});

// ---------------------------------------------------------------------------------------------
// Task 10.2 coverage-audit additions

describe("backoffDelay and classifyFailure limits (pure)", () => {
  it("returns exactly backoffMaxMs at the limit and for very large n without overflow", () => {
    const at = { backoffBaseMs: 1000, backoffMaxMs: 64_000 };
    expect([6, 7, 8].map((n) => backoffDelay(n, at))).toEqual([32_000, 64_000, 64_000]);

    const capped = { backoffBaseMs: 1000, backoffMaxMs: 60_000 };
    for (const n of [1024, 1025, 5000, 1_000_000]) {
      expect(backoffDelay(n, capped)).toBe(60_000);
    }
    expect(backoffDelay(10, { backoffBaseMs: 1, backoffMaxMs: 1 })).toBe(1);
  });

  it("fails a permanent failure from a non-zero attemptCount and a temporary one past maxAttempts, without nextAttemptAt", () => {
    const config = { backoffBaseMs: 1000, backoffMaxMs: 60_000, maxAttempts: 8 };
    const permanent = classifyFailure({ attemptCount: 3, kind: "permanent", now: 5000, config });
    expect(permanent).toEqual({ state: "failed", attemptCount: 4 });
    expect(permanent).not.toHaveProperty("nextAttemptAt");
    const beyond = classifyFailure({ attemptCount: 20, kind: "temporary", now: 5000, config });
    expect(beyond).toEqual({ state: "failed", attemptCount: 21 });
    expect(beyond).not.toHaveProperty("nextAttemptAt");
  });
});

describe("failure recording at row level", () => {
  it("computes nextAttemptAt from the clock when the failure is recorded, not when the row was selected", async () => {
    const b = h.enqueue();
    h.setTransport(() => {
      h.clock.advance(700);
      return { ok: false, kind: "temporary", reason: "timeout" };
    });
    const selectedAt = h.clock.now();
    await h.loop.runPass();
    expect(h.clock.now()).toBe(selectedAt + 700);
    expect(h.row(b)).toMatchObject({ state: "pending", attemptCount: 1, nextAttemptAt: selectedAt + 700 + 1000 });
  });

  it.each<TransportFailureReason>([
    "timeout",
    "connection_error",
    "aborted",
    "invalid_receipt",
    "http_408",
    "http_429",
    "http_500",
    "http_503",
  ])("records a temporary %s failure as pending with attemptCount + 1 and a backoff", async (reason) => {
    const b = h.enqueue();
    h.setTransport(() => ({ ok: false, kind: "temporary", reason }));
    await h.loop.runPass();
    expect(h.row(b)).toMatchObject({ state: "pending", attemptCount: 1, nextAttemptAt: h.clock.now() + 1000 });
    expect(h.receipts(b)).toEqual([]);
    expect(h.logger.records.some((r) => r.message === "outgoing row failed")).toBe(false);
  });

  it.each<TransportFailureReason>(["http_400", "http_404", "http_409", "http_413", "http_301", "http_303"])(
    "records a permanent %s failure as failed with attemptCount + 1, nextAttemptAt unchanged and no resend",
    async (reason) => {
      const b = h.enqueue();
      h.real.updateOutgoingState(b.messageId, { attemptCount: 2 });
      const before = h.row(b);
      h.setTransport(() => ({ ok: false, kind: "permanent", reason }));
      await h.loop.runPass();
      expect(h.row(b)).toEqual({ ...before, state: "failed", attemptCount: 3 });
      h.clock.advance(1_000_000);
      await h.loop.runPass();
      expect(h.calls).toHaveLength(1);
    },
  );

  it("logs a row only when it reaches failed: messageId, neighbor, attempt count and the transport reason", async () => {
    await h.cleanup();
    h = await createSenderHarness({ config: { maxAttempts: 2 } });
    const b = h.enqueue();
    h.setTransport(() => ({ ok: false, kind: "temporary", reason: "timeout" }));

    await h.loop.runPass();
    expect(h.row(b)).toMatchObject({ state: "pending", attemptCount: 1 });
    expect(h.logger.records.filter((r) => r.message === "outgoing row failed")).toEqual([]);

    h.clock.set(h.row(b).nextAttemptAt);
    await h.loop.runPass();
    expect(h.row(b)).toMatchObject({ state: "failed", attemptCount: 2 });
    const failed = h.logger.records.filter((r) => r.message === "outgoing row failed");
    expect(failed).toHaveLength(1);
    expect(failed[0]?.fields).toEqual({
      messageId: b.messageId,
      neighborNodeId: PEER_B,
      attemptCount: 2,
      reason: "timeout",
    });
  });

  it("treats a missing Bundle at maxAttempts - 1 as a temporary failure that ends failed, with nextAttemptAt unchanged and the messageId logged", async () => {
    const b = h.enqueue();
    h.real.updateOutgoingState(b.messageId, { attemptCount: 7 });
    const before = h.row(b);
    h.fs.override("getBundle", { calls: [1], result: { ok: true, value: undefined } });

    await h.loop.runPass();

    expect(h.row(b)).toEqual({ ...before, state: "failed", attemptCount: 8 });
    expect(h.calls).toHaveLength(0);
    expect(h.logger.records.some((r) => r.fields["messageId"] === b.messageId && r.message !== "outgoing row failed")).toBe(true);
    expect(h.logger.records.find((r) => r.message === "outgoing row failed")?.fields).toEqual({
      messageId: b.messageId,
      neighborNodeId: PEER_B,
      attemptCount: 8,
      reason: "bundle_unavailable",
    });
  });
});

describe("rows that fail without a send", () => {
  it("writes only the failed state for expired and unknown-neighbor rows, keeps attemptCount and nextAttemptAt, and logs the full failure record", async () => {
    const expired = h.enqueue({ ttlMs: 1000 });
    const stranger = h.enqueue({ nextHop: STRANGER });
    for (const b of [expired, stranger]) h.real.updateOutgoingState(b.messageId, { attemptCount: 3 });
    const before = { expired: h.row(expired), stranger: h.row(stranger) };
    h.clock.advance(1000);

    await h.loop.runPass();

    expect(h.row(expired)).toEqual({ ...before.expired, state: "failed" });
    expect(h.row(stranger)).toEqual({ ...before.stranger, state: "failed" });
    expect(h.calls).toHaveLength(0);
    expect(h.fs.callCount("updateOutgoingState")).toBe(2); // one failed write per row, never in_flight
    const failed = h.logger.records.filter((r) => r.message === "outgoing row failed").map((r) => r.fields);
    expect(failed).toHaveLength(2);
    expect(failed).toEqual(
      expect.arrayContaining([
        { messageId: expired.messageId, neighborNodeId: PEER_B, attemptCount: 3, reason: "expired" },
        { messageId: stranger.messageId, neighborNodeId: STRANGER, attemptCount: 3, reason: "unknown_neighbor" },
      ]),
    );
  });

  it("sends a Bundle one millisecond before its expiry", async () => {
    const b = h.enqueue({ ttlMs: 1000 });
    h.clock.advance(999);
    await h.loop.runPass();
    expect(h.row(b).state).toBe("done");
    expect(h.calls).toHaveLength(1);
  });
});

describe("row selection and ordering", () => {
  it("sends a row at nextAttemptAt == now and not one millisecond earlier", async () => {
    const b = h.enqueue();
    h.real.updateOutgoingState(b.messageId, { nextAttemptAt: h.clock.now() + 1 });
    await h.loop.runPass();
    expect(h.calls).toHaveLength(0);
    h.clock.advance(1);
    await h.loop.runPass();
    expect(h.calls).toHaveLength(1);
  });

  it("leaves a not-yet-due row untouched and still sends a due row behind it", async () => {
    const undue = h.enqueue({ priority: "CRITICAL" });
    const due = h.enqueue({ priority: "NORMAL" });
    h.real.updateOutgoingState(undue.messageId, { nextAttemptAt: h.clock.now() + 5000 });
    const before = h.row(undue);

    await h.loop.runPass();

    expect(h.row(undue)).toEqual(before);
    expect(h.row(due).state).toBe("done");
    expect(h.calls.map((c) => c.bundle.messageId)).toEqual([due.messageId]);
    expect(h.fs.callCount("getBundle")).toBe(1);
  });

  it("sends CRITICAL, HIGH, NORMAL, LOW in that order and finishes each row before the next starts", async () => {
    const low = h.enqueue({ priority: "LOW" });
    const normal = h.enqueue({ priority: "NORMAL" });
    const high = h.enqueue({ priority: "HIGH" });
    const critical = h.enqueue({ priority: "CRITICAL" });
    const expected = [critical, high, normal, low];
    const statesAtSend: string[][] = [];
    h.setTransport((call) => {
      statesAtSend.push(expected.map((b) => h.row(b).state));
      return okFrom(call);
    });

    await h.loop.runPass();

    expect(h.calls.map((c) => c.bundle.messageId)).toEqual(expected.map((b) => b.messageId));
    expect(statesAtSend).toEqual([
      ["in_flight", "pending", "pending", "pending"],
      ["done", "in_flight", "pending", "pending"],
      ["done", "done", "in_flight", "pending"],
      ["done", "done", "done", "in_flight"],
    ]);
  });

  it("follows the order returned by listPendingOutgoing without re-sorting", async () => {
    const low = h.enqueue({ priority: "LOW" });
    const critical = h.enqueue({ priority: "CRITICAL" });
    h.fs.override("listPendingOutgoing", { calls: [1], result: { ok: true, value: [h.row(low), h.row(critical)] } });
    await h.loop.runPass();
    expect(h.calls.map((c) => c.bundle.messageId)).toEqual([low.messageId, critical.messageId]);
  });

  it("looks up the neighbor URL by the row's nextHopNodeId and accepts a receipt from that next hop", async () => {
    await h.cleanup();
    h = await createSenderHarness({ neighbors: [PEER_B, PEER_C] });
    const toC = h.enqueue({ nextHop: PEER_C });
    const toB = h.enqueue({ nextHop: PEER_B });

    await h.loop.runPass();

    const callC = h.callsFor(toC)[0];
    const callB = h.callsFor(toB)[0];
    expect(callC).toMatchObject({ neighborNodeId: PEER_C, url: "http://neighbor-03.invalid" });
    expect(callB).toMatchObject({ neighborNodeId: PEER_B, url: "http://neighbor-02.invalid" });
    expect(h.receipts(toC)[0]).toMatchObject({ receiptType: "hop", issuingNodeId: PEER_C });
    expect(h.history(toC)[0]).toMatchObject({ forwardedToNodeId: PEER_C });
    expect(h.row(toC).state).toBe("done");
    expect(h.row(toB).state).toBe("done");
  });

  it("continues with later rows after a getBundle failure and after a failed in_flight write", async () => {
    const r1 = h.enqueue();
    const r2 = h.enqueue();
    const r3 = h.enqueue();
    h.fs.fail("getBundle", { calls: [1] }); // r1: temporary failure, its patch write is updateOutgoingState call 1
    h.fs.failNth("updateOutgoingState", 2); // r2: in_flight write fails, row skipped

    await h.loop.runPass();

    expect(h.row(r1)).toMatchObject({ state: "pending", attemptCount: 1 });
    expect(h.row(r2)).toMatchObject({ state: "pending", attemptCount: 0 });
    expect(h.row(r3).state).toBe("done");
    expect(h.calls.map((c) => c.bundle.messageId)).toEqual([r3.messageId]);
  });
});

describe("hop receipt validation at the sender", () => {
  it.each([
    ["a different messageId", () => makeReceipt({ messageId: fakeMessageId(987_654), issuingNodeId: PEER_B })],
    [
      "receiptType destination",
      (id: string) => makeReceipt({ messageId: id, issuingNodeId: PEER_B, receiptType: "destination" }),
    ],
  ])("never marks done on a receipt with %s", async (_name, build) => {
    const b = h.enqueue();
    h.setTransport((call) => ({ ok: true, receipt: build(call.bundle.messageId), duplicate: false }));

    await h.loop.runPass();

    expect(h.row(b)).toMatchObject({ state: "pending", attemptCount: 1 });
    expect(h.receipts(b)).toEqual([]);
    expect(h.history(b)).toEqual([]);
    expect(h.ledger.entries()).toEqual([]);
  });
});

describe("settlement retry precedes new rows (several entries)", () => {
  it("retries every unsettled entry, in ledger order, before listPendingOutgoing and before the first new row is marked in_flight or sent", async () => {
    const a = h.enqueue();
    const b = h.enqueue();
    for (const x of [a, b]) h.real.updateOutgoingState(x.messageId, { state: "in_flight" });
    h.ledger.create({
      messageId: a.messageId,
      outcome: { kind: "success", receipt: makeReceipt({ messageId: a.messageId, issuingNodeId: PEER_B }), nextHopNodeId: PEER_B },
      ops: { receiptPersistence: "pending", historyPersistence: "pending", stateUpdate: "pending" },
    });
    const retryAt = h.clock.now() + 30_000;
    h.ledger.create({
      messageId: b.messageId,
      outcome: { kind: "failure", patch: { state: "pending", attemptCount: 1, nextAttemptAt: retryAt } },
      ops: { stateUpdate: "pending" },
    });
    const c = h.enqueue();
    let callsLoggedAtSend = -1;
    h.setTransport((call) => {
      callsLoggedAtSend = h.fs.methodOrder().length;
      return okFrom(call);
    });

    await h.loop.runPass();

    expect(h.fs.methodOrder()).toEqual([
      "appendDeliveryReceipt", // entry a
      "appendForwardingHistory",
      "updateOutgoingState", // a -> done
      "updateOutgoingState", // entry b patch
      "listPendingOutgoing",
      "getBundle", // only c: b is pending but not yet due
      "updateOutgoingState", // c -> in_flight
      "appendDeliveryReceipt",
      "appendForwardingHistory",
      "updateOutgoingState",
    ]);
    expect(callsLoggedAtSend).toBe(7);
    expect(h.calls.map((x) => x.bundle.messageId)).toEqual([c.messageId]);
    expect(h.row(a).state).toBe("done");
    expect(h.row(b)).toMatchObject({ state: "pending", attemptCount: 1, nextAttemptAt: retryAt });
    expect(h.row(c).state).toBe("done");
    expect(h.ledger.entries()).toEqual([]);
  });
});

describe("scheduling-stopped flag and logging (additional)", () => {
  it("checks the scheduling-stopped flag again before the in_flight update", async () => {
    const first = h.enqueue();
    const second = h.enqueue();
    const registry = createNeighborRegistry([{ nodeId: PEER_B, url: "http://neighbor-02.invalid" }]);
    const sent: string[] = [];
    const loop: SenderLoop = new SenderLoop({
      storage: h.fs.storage,
      neighbors: {
        get: (nodeId) => {
          loop.stopScheduling(); // fires after the top-of-loop check, before the in_flight update
          return registry.get(nodeId);
        },
        all: () => registry.all(),
      },
      ledger: h.ledger,
      transport: (bundle, _url, neighborNodeId) => {
        sent.push(bundle.messageId);
        return Promise.resolve(okFrom({ bundle, url: "", neighborNodeId }));
      },
      clock: h.clock.now,
      config: DEFAULT_SENDER_CONFIG,
      log: h.logger,
    });

    await loop.runPass();

    expect(sent).toEqual([]);
    expect(h.fs.callCount("updateOutgoingState")).toBe(0);
    expect(h.fs.callCount("getBundle")).toBe(1);
    expect(h.row(first)).toMatchObject({ state: "pending", attemptCount: 0 });
    expect(h.row(second)).toMatchObject({ state: "pending", attemptCount: 0 });
    expect(h.ledger.entries()).toEqual([]);
  });

  it("never logs the payload or an exception message on expired, unknown-neighbor, getBundle, exception, in_flight-write and shutdown-abort paths", async () => {
    h.enqueue({ nextHop: STRANGER });
    h.enqueue({ ttlMs: 1000 });
    h.clock.advance(1000);
    await h.loop.runPass();

    h.enqueue();
    h.fs.fail("getBundle");
    await h.loop.runPass();

    h.enqueue();
    h.setTransport(() => {
      throw new Error(`leaked ${SECRET_PAYLOAD}`);
    });
    h.clock.advance(1_000_000);
    await h.loop.runPass();

    h.enqueue();
    h.fs.fail("updateOutgoingState");
    await h.loop.runPass();

    h.enqueue();
    h.setTransport(() => ({ ok: false, kind: "aborted_by_shutdown" }));
    h.clock.advance(1_000_000);
    await h.loop.runPass();

    expect(h.logger.records.length).toBeGreaterThan(0);
    expect(h.logger.contains(SECRET_PAYLOAD)).toBe(false);
  });
});

describe("pass scheduling with fake timers (additional)", () => {
  it("arms the next pass pollIntervalMs after a slow pass finishes and never while it runs", async () => {
    vi.useFakeTimers();
    h.enqueue();
    h.setTransport(
      (call) =>
        new Promise((resolve) => {
          setTimeout(() => resolve(okFrom(call)), 3000);
        }),
    );

    h.loop.start();
    await vi.advanceTimersByTimeAsync(0);
    expect(h.fs.callCount("listPendingOutgoing")).toBe(1);

    await vi.advanceTimersByTimeAsync(2999); // three poll intervals elapse while the pass is running
    expect(h.fs.callCount("listPendingOutgoing")).toBe(1);
    expect(h.loop.isActive()).toBe(true);

    await vi.advanceTimersByTimeAsync(1); // t = 3000: pass finishes, next pass armed for t = 4000
    expect(h.loop.isActive()).toBe(false);
    await vi.advanceTimersByTimeAsync(999);
    expect(h.fs.callCount("listPendingOutgoing")).toBe(1);

    await vi.advanceTimersByTimeAsync(1);
    expect(h.fs.callCount("listPendingOutgoing")).toBe(2);
    h.loop.stopScheduling();
  });
});
