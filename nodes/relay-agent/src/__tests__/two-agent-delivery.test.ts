import { afterEach, describe, expect, it, vi } from "vitest";
import { validateDeliveryReceipt } from "@relaymesh/core";
import type { OutgoingQueueRow, Storage } from "@relaymesh/core";
import { backoffDelay } from "../sender-loop.js";
import { sendBundle, type TransportResult } from "../transport.js";
import { fakeMessageId, fakeNodeId, makeReceipt } from "./helpers/bundles.js";
import { startStubNeighbor, type StubNeighbor, type StubResponse } from "./helpers/stub-neighbor.js";
import { startTwoAgents, type AgentName, type TwoAgentOptions, type TwoAgents } from "./helpers/two-agents.js";

// Task 15.2 (Requirements 10.3, 10.4, 10.6, 10.7, 10.9, 10.34): two-agent delivery scenarios.
// Real createApp, SQLite, Fastify, sender loop and HTTP transport. The only test doubles are stub neighbors
// (to script a misbehaving peer) and a transport spy that wraps the real `sendBundle` and records outcomes.
// Tuning (small backoff, short poll interval) is set through each test's agent config only.
//
// "done" means only that the neighbor stored the Bundle and returned a hop-level receipt.

const PAYLOAD_MARKER = "DELIVERY-PAYLOAD-MARKER-c41d";
const FIXED_MESSAGE_ID = fakeMessageId(4242);

let harness: TwoAgents | undefined;
const stubs: StubNeighbor[] = [];

afterEach(async () => {
  // Stubs first: closing them releases a held-open request so that the agent shutdown does not wait for it.
  await Promise.all(stubs.splice(0).map((s) => s.close()));
  await harness?.dispose();
  harness = undefined;
});

interface Attempt {
  /** Time at which the transport call started. */
  startedAt: number;
  /** Time at which the transport call returned. */
  endedAt: number;
  /** A's outgoing row as read inside the transport call, before the send (state is `in_flight`). */
  rowAtEntry: OutgoingQueueRow | undefined;
  result: TransportResult;
}

/** A transport spy (wraps the real `sendBundle`) and a recording clock, both injected into agent A. */
function createProbe(): {
  attempts: Attempt[];
  clockReads: number[];
  deps: NonNullable<TwoAgentOptions["appDeps"]>;
  posts: Array<{ agent: AgentName; status: number }>;
  onAppCreated: NonNullable<TwoAgentOptions["onAppCreated"]>;
} {
  const attempts: Attempt[] = [];
  const clockReads: number[] = [];
  const posts: Array<{ agent: AgentName; status: number }> = [];
  const clock = (): number => {
    const t = Date.now();
    clockReads.push(t);
    return t;
  };
  const transport: typeof sendBundle = async (bundle, url, neighborNodeId, opts) => {
    const startedAt = Date.now();
    const rows = harness?.a.storage.listOutgoing();
    const rowAtEntry = rows?.ok === true ? rows.value.find((r) => r.messageId === bundle.messageId) : undefined;
    const result = await sendBundle(bundle, url, neighborNodeId, opts);
    attempts.push({ startedAt, endedAt: Date.now(), rowAtEntry, result });
    return result;
  };
  return {
    attempts,
    clockReads,
    posts,
    deps: (name) => (name === "A" ? { transport, clock, newMessageId: () => FIXED_MESSAGE_ID } : {}),
    // Evidence of what crossed the HTTP boundary: every POST /bundles answered by an agent's Fastify.
    onAppCreated: (name, app) => {
      app.fastify.addHook("onResponse", async (request, reply) => {
        if (request.method === "POST" && request.url === "/bundles") posts.push({ agent: name, status: reply.statusCode });
      });
    },
  };
}

function rowOnA(h: TwoAgents, messageId: string): OutgoingQueueRow {
  const rows = h.a.storage.listOutgoing();
  if (!rows.ok) throw new Error("listOutgoing failed on A");
  const row = rows.value.find((r) => r.messageId === messageId);
  if (row === undefined) throw new Error("outgoing row missing on A");
  return row;
}

function must<T>(result: { ok: true; value: T } | { ok: false }): T {
  if (!result.ok) throw new Error("storage call failed");
  return result.value;
}

function countOn(storage: Storage, messageId: string): { receipts: number; history: number } {
  return {
    receipts: must(storage.getDeliveryReceipts(messageId)).length,
    history: must(storage.getForwardingHistory(messageId)).length,
  };
}

/** Starts A and B with A's Neighbor URL pointing at a fresh stub (B stays up but must receive nothing). */
async function startAgainstStub(
  tuning: NonNullable<TwoAgentOptions["tuning"]>,
  ...script: StubResponse[]
): Promise<{ h: TwoAgents; stub: StubNeighbor; probe: ReturnType<typeof createProbe> }> {
  const stub = await startStubNeighbor(...script);
  stubs.push(stub);
  const probe = createProbe();
  const h = await startTwoAgents({
    tuning,
    neighborUrls: { A: stub.url },
    appDeps: probe.deps,
    onAppCreated: probe.onAppCreated,
  });
  harness = h;
  return { h, stub, probe };
}

/** Waits (bounded) until A's row is in `state` and no attempt is in progress, then returns it. */
async function waitForRow(
  h: TwoAgents,
  messageId: string,
  state: OutgoingQueueRow["state"],
  minAttemptCount = 0,
): Promise<OutgoingQueueRow> {
  return vi.waitFor(
    () => {
      const row = rowOnA(h, messageId);
      expect(row.state).toBe(state);
      // A new row is `pending` too, so a pending wait names the attempts that must have been settled.
      expect(row.attemptCount).toBeGreaterThanOrEqual(minAttemptCount);
      return row;
    },
    { timeout: 8000, interval: 20 },
  );
}

/** Drives several complete sender passes. A pass that wanted to send would have called the stub. */
async function runPasses(h: TwoAgents, n: number): Promise<void> {
  for (let i = 0; i < n; i++) await h.a.app.sender.runPass();
}

describe("two-agent delivery scenarios", { timeout: 15_000 }, () => {
  it("retries with backoff while B is stopped, then delivers after B is restarted", async () => {
    // Small per-test tuning. maxAttempts is raised only so that a slow machine cannot exhaust it before B returns.
    const tuning = { backoffBaseMs: 50, backoffMaxMs: 200, pollIntervalMs: 20, sendTimeoutMs: 2000, maxAttempts: 50 };
    const probe = createProbe();
    const h = await startTwoAgents({ tuning, appDeps: probe.deps, onAppCreated: probe.onAppCreated });
    harness = h;
    const { a, b } = h;
    const { attempts, clockReads, posts } = probe;

    // Interruption: B is stopped, so its port is closed and every connection from A is refused.
    expect(await h.stopAgent(b)).toBe(0);
    expect(b.running).toBe(false);

    const created = await h.createMessage(a, b.nodeId, { text: PAYLOAD_MARKER });
    expect(created.messageId).toBe(FIXED_MESSAGE_ID);
    const bundleOnA = must(a.storage.getBundle(FIXED_MESSAGE_ID));
    if (bundleOnA === undefined) throw new Error("Bundle missing on A");

    // The first transmission must fail through the real transport, and later ones keep failing: wait for five.
    await vi.waitFor(() => expect(attempts.length).toBeGreaterThanOrEqual(5), { timeout: 8000, interval: 20 });
    for (const attempt of attempts) {
      expect(attempt.result).toEqual({ ok: false, kind: "temporary", reason: "connection_error" });
    }
    expect(posts).toEqual([]); // B never answered anything while stopped

    // A retains the message: Bundle stored, row pending (not failed), no ledger entry, no receipt, no history.
    // Read in one synchronous block so that no attempt can start in between.
    const snapshot = await vi.waitFor(
      () => {
        const row = rowOnA(h, FIXED_MESSAGE_ID);
        expect(row.state).toBe("pending");
        return row;
      },
      { timeout: 8000, interval: 5 },
    );
    expect(must(a.storage.getBundle(FIXED_MESSAGE_ID))).toEqual(bundleOnA);
    expect(snapshot.attemptCount).toBeGreaterThanOrEqual(5);
    // No attempt is in progress while the row is pending, so every completed attempt is counted exactly once.
    expect(snapshot.attemptCount).toBe(attempts.length);
    expect(snapshot.nextAttemptAt).toBeGreaterThan(bundleOnA.createdAt);
    expect(a.app.ledger.entries()).toEqual([]);
    expect(countOn(a.storage, FIXED_MESSAGE_ID)).toEqual({ receipts: 0, history: 0 });
    expect(a.logger.at("warn").filter((r) => r.message === "outgoing row failed")).toEqual([]);

    // Backoff (Requirement 5): attempt k+1 starts with attemptCount k, and the row's nextAttemptAt equals the
    // failure time of attempt k plus min(backoffBaseMs * 2^(k-1), backoffMaxMs). The failure time is a value the
    // injected clock returned between the end of the transport call and the start of the next one, so the
    // check is an exact equality against a recorded clock read, not a time window.
    expect(attempts[0]?.rowAtEntry).toMatchObject({ state: "in_flight", attemptCount: 0 });
    for (let k = 1; k < attempts.length; k++) {
      const previous = attempts[k - 1] as Attempt;
      const attempt = attempts[k] as Attempt;
      const entry = attempt.rowAtEntry;
      if (entry === undefined) throw new Error("row missing at transport entry");
      expect(entry).toMatchObject({ state: "in_flight", attemptCount: k });
      const delay = backoffDelay(k, tuning);
      expect(delay).toBe(Math.min(50 * 2 ** (k - 1), 200));
      const failureTime = entry.nextAttemptAt - delay;
      expect(clockReads).toContain(failureTime);
      expect(failureTime).toBeGreaterThanOrEqual(previous.endedAt);
      expect(failureTime).toBeLessThanOrEqual(attempt.startedAt);
      expect(attempt.startedAt).toBeGreaterThanOrEqual(entry.nextAttemptAt); // never retried early
    }
    expect(backoffDelay(4, tuning)).toBe(200); // the cap (backoffMaxMs) was reached by attempt 5

    // Restore connectivity: same port, database and key.
    const failedBeforeRestart = attempts.length;
    await h.restartAgent(b);
    expect(b.running).toBe(true);

    // A retries and settles: row done.
    const done = await waitForRow(h, FIXED_MESSAGE_ID, "done");
    const last = attempts.at(-1) as Attempt;
    expect(last.result.ok).toBe(true);
    expect(attempts.filter((x) => x.result.ok)).toHaveLength(1); // exactly one successful transmission
    // The success did not increment attemptCount: it equals the number of failed attempts.
    expect(done.attemptCount).toBe(attempts.length - 1);
    expect(done.attemptCount).toBeGreaterThanOrEqual(failedBeforeRestart);
    expect(last.rowAtEntry?.attemptCount).toBe(attempts.length - 1);
    expect(a.app.ledger.entries()).toEqual([]);

    // B persisted exactly one copy equal to A's Bundle.
    expect(must(b.storage.getBundle(FIXED_MESSAGE_ID))).toEqual(bundleOnA);
    const incoming = must(b.storage.listPendingIncoming());
    expect(incoming.map((r) => r.messageId)).toEqual([FIXED_MESSAGE_ID]);

    // A holds B's valid hop receipt; B stored the same one; one forwarding-history entry on A.
    const receiptsA = must(a.storage.getDeliveryReceipts(FIXED_MESSAGE_ID));
    const receiptsB = must(b.storage.getDeliveryReceipts(FIXED_MESSAGE_ID));
    expect(receiptsA).toHaveLength(1);
    expect(validateDeliveryReceipt(receiptsA[0]).ok).toBe(true);
    expect(receiptsA[0]).toMatchObject({ messageId: FIXED_MESSAGE_ID, receiptType: "hop", issuingNodeId: b.nodeId });
    expect(receiptsB).toEqual(receiptsA);
    if (last.result.ok) expect(last.result.receipt).toEqual(receiptsA[0]);
    const history = must(a.storage.getForwardingHistory(FIXED_MESSAGE_ID));
    expect(history).toHaveLength(1);
    expect(history[0]).toMatchObject({ messageId: FIXED_MESSAGE_ID, forwardedToNodeId: b.nodeId });

    // The successful POST /bundles was observed on B exactly once, and none on A.
    expect(posts).toEqual([{ agent: "B", status: 200 }]);

    // No payload in either agent's logs.
    for (const agent of [a, b]) expect(agent.logger.serialized()).not.toContain(PAYLOAD_MARKER);

    // Clean shutdown of both.
    expect(await h.stopAgent(a)).toBe(0);
    expect(await h.stopAgent(b)).toBe(0);
    expect(a.app.lastShutdownResult()).toEqual({ exitCode: 0, causes: [] });
    expect(b.app.lastShutdownResult()).toEqual({ exitCode: 0, causes: [] });
  });

  it("answers the same Bundle posted twice to B with 200, duplicate on the second, one receipt and one row", async () => {
    // A's only neighbor is a stub answering 503 with a long backoff, so A never delivers the Bundle itself and
    // the two direct POSTs below are the only Bundles B receives.
    const { h, probe } = await startAgainstStub(
      { backoffBaseMs: 60_000, backoffMaxMs: 60_000, pollIntervalMs: 20 },
      { status: 503 },
    );
    const { a, b } = h;
    await h.createMessage(a, b.nodeId, { text: PAYLOAD_MARKER });
    await waitForRow(h, FIXED_MESSAGE_ID, "pending", 1);
    expect(probe.attempts).toHaveLength(1);
    const bundle = must(a.storage.getBundle(FIXED_MESSAGE_ID));
    if (bundle === undefined) throw new Error("Bundle missing on A");

    const post = async (): Promise<{ status: number; body: { receipt: unknown; duplicate: boolean } }> => {
      const response = await fetch(`${b.url}/bundles`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(bundle),
        signal: AbortSignal.timeout(5000),
      });
      return { status: response.status, body: (await response.json()) as { receipt: unknown; duplicate: boolean } };
    };
    const first = await post();
    const second = await post();

    expect(first.status).toBe(200);
    expect(second.status).toBe(200);
    expect(first.body.duplicate).toBe(false);
    expect(second.body.duplicate).toBe(true);
    expect(second.body.receipt).toEqual(first.body.receipt);
    const validated = validateDeliveryReceipt(first.body.receipt);
    expect(validated.ok).toBe(true);
    expect(first.body.receipt).toMatchObject({ messageId: FIXED_MESSAGE_ID, receiptType: "hop", issuingNodeId: b.nodeId });

    // One incoming row, one message, one stored receipt equal to the one returned twice.
    expect(must(b.storage.listPendingIncoming()).map((r) => r.messageId)).toEqual([FIXED_MESSAGE_ID]);
    expect(must(b.storage.getBundle(FIXED_MESSAGE_ID))).toEqual(bundle);
    expect(must(b.storage.getDeliveryReceipts(FIXED_MESSAGE_ID))).toEqual([first.body.receipt]);
    expect(probe.posts).toEqual([
      { agent: "B", status: 200 },
      { agent: "B", status: 200 },
    ]);
  });

  it.each([400, 401, 403, 404, 409, 422])(
    "marks A's row failed without further attempts when the neighbor answers %i",
    async (status) => {
      const { h, stub, probe } = await startAgainstStub(
        { backoffBaseMs: 50, backoffMaxMs: 50, pollIntervalMs: 20 },
        { status, body: { error: { code: "rejected", message: "no", retryable: false } } },
      );
      const { a, b } = h;
      await h.createMessage(a, b.nodeId, { text: "x" });

      const row = await waitForRow(h, FIXED_MESSAGE_ID, "failed");
      expect(row.attemptCount).toBe(1);
      expect(probe.attempts).toHaveLength(1);
      expect(probe.attempts[0]?.result).toEqual({ ok: false, kind: "permanent", reason: `http_${status}`, code: "rejected" });
      expect(a.logger.at("warn")).toContainEqual(
        expect.objectContaining({ message: "outgoing row failed", fields: expect.objectContaining({ reason: `http_${status}`, attemptCount: 1 }) }),
      );

      // Several complete passes, each longer than the 50 ms backoff apart in total, produce no further attempt.
      await runPasses(h, 5);
      expect(stub.requestCount()).toBe(1);
      expect(rowOnA(h, FIXED_MESSAGE_ID)).toMatchObject({ state: "failed", attemptCount: 1 });
      expect(countOn(a.storage, FIXED_MESSAGE_ID)).toEqual({ receipts: 0, history: 0 });
      expect(must(b.storage.listPendingIncoming())).toEqual([]);
    },
  );

  it.each([408, 429, 503])("returns A's row to pending when the neighbor answers %i", async (status) => {
    // A long backoff keeps the row pending after the single attempt, so the state is stable to read.
    const { h, stub, probe } = await startAgainstStub(
      { backoffBaseMs: 5000, backoffMaxMs: 5000, pollIntervalMs: 20 },
      { status },
    );
    const { a, b } = h;
    await h.createMessage(a, b.nodeId, { text: "x" });

    const row = await waitForRow(h, FIXED_MESSAGE_ID, "pending", 1);
    expect(row.attemptCount).toBe(1);
    expect(probe.attempts[0]?.result).toEqual({ ok: false, kind: "temporary", reason: `http_${status}` });
    expect(probe.clockReads).toContain(row.nextAttemptAt - 5000); // failure time + backoffDelay(1)
    expect(a.logger.at("warn").filter((r) => r.message === "outgoing row failed")).toEqual([]);

    await runPasses(h, 3);
    expect(stub.requestCount()).toBe(1); // not due yet
    expect(rowOnA(h, FIXED_MESSAGE_ID)).toMatchObject({ state: "pending", attemptCount: 1 });
    expect(must(b.storage.listPendingIncoming())).toEqual([]);
  });

  it("returns the row to pending when the neighbor does not answer within sendTimeoutMs", async () => {
    // 300 ms is generous enough that the Send_Timeout cannot fire before the connection is made.
    const { h, stub, probe } = await startAgainstStub(
      { sendTimeoutMs: 300, backoffBaseMs: 5000, backoffMaxMs: 5000, pollIntervalMs: 20, shutdownTimeoutMs: 500 },
      { hang: true },
    );
    const { a, b } = h;
    await h.createMessage(a, b.nodeId, { text: "x" });

    await vi.waitFor(() => expect(probe.attempts).toHaveLength(1), { timeout: 8000, interval: 20 });
    const attempt = probe.attempts[0] as Attempt;
    expect(attempt.result).toEqual({ ok: false, kind: "temporary", reason: "timeout" });
    expect(attempt.endedAt - attempt.startedAt).toBeGreaterThanOrEqual(290);
    await stub.waitForRequests(1, 2000); // the request really reached the stub and was held open

    const row = await waitForRow(h, FIXED_MESSAGE_ID, "pending", 1);
    expect(row.attemptCount).toBe(1);
    expect(probe.clockReads).toContain(row.nextAttemptAt - 5000);
    expect(a.logger.at("warn").filter((r) => r.message === "outgoing row failed")).toEqual([]);
    expect(countOn(a.storage, FIXED_MESSAGE_ID)).toEqual({ receipts: 0, history: 0 });
    expect(must(b.storage.listPendingIncoming())).toEqual([]);
  });

  it.each([
    ["wrong messageId", (): { messageId: string; issuer: string; type: "hop" | "destination" } => ({ messageId: fakeMessageId(999), issuer: "B", type: "hop" })],
    ["wrong issuingNodeId", (): { messageId: string; issuer: string; type: "hop" | "destination" } => ({ messageId: FIXED_MESSAGE_ID, issuer: fakeNodeId(7), type: "hop" })],
    ["receiptType destination", (): { messageId: string; issuer: string; type: "hop" | "destination" } => ({ messageId: FIXED_MESSAGE_ID, issuer: "B", type: "destination" })],
  ])("never settles the row done when the neighbor answers 200 with a receipt with %s", async (_label, spec) => {
    const { h, stub, probe } = await startAgainstStub({ backoffBaseMs: 5000, backoffMaxMs: 5000, pollIntervalMs: 20 });
    const { a, b } = h;
    const wanted = spec();
    const receipt = makeReceipt({
      messageId: wanted.messageId,
      issuingNodeId: wanted.issuer === "B" ? b.nodeId : wanted.issuer,
      receiptType: wanted.type,
    });
    stub.script({ status: 200, body: { receipt, duplicate: false } });
    await h.createMessage(a, b.nodeId, { text: "x" });

    const row = await waitForRow(h, FIXED_MESSAGE_ID, "pending", 1);
    expect(probe.attempts[0]?.result).toEqual({ ok: false, kind: "temporary", reason: "invalid_receipt" });
    expect(row.attemptCount).toBe(1);

    await runPasses(h, 3);
    expect(rowOnA(h, FIXED_MESSAGE_ID).state).not.toBe("done");
    expect(stub.requestCount()).toBe(1);
    expect(a.app.ledger.entries()).toEqual([]);
    expect(countOn(a.storage, FIXED_MESSAGE_ID)).toEqual({ receipts: 0, history: 0 });
  });

  it.each([301, 302, 303, 307, 308])("fails the row and follows no redirect when the neighbor answers %i", async (status) => {
    const target = await startStubNeighbor({ status: 200 });
    stubs.push(target);
    const { h, stub, probe } = await startAgainstStub(
      { backoffBaseMs: 50, backoffMaxMs: 50, pollIntervalMs: 20 },
      { status, headers: { location: `${target.url}/bundles` } },
    );
    const { a, b } = h;
    await h.createMessage(a, b.nodeId, { text: "x" });

    const row = await waitForRow(h, FIXED_MESSAGE_ID, "failed");
    expect(row.attemptCount).toBe(1);
    expect(probe.attempts[0]?.result).toEqual({ ok: false, kind: "permanent", reason: `http_${status}` });

    await runPasses(h, 5);
    expect(stub.requestCount()).toBe(1);
    expect(target.requestCount()).toBe(0); // the Location target never received a request
    expect(rowOnA(h, FIXED_MESSAGE_ID)).toMatchObject({ state: "failed", attemptCount: 1 });
    expect(must(b.storage.listPendingIncoming())).toEqual([]);
  });
});
