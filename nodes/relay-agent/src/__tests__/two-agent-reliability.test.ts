import { afterEach, describe, expect, it, vi } from "vitest";
import {
  openStorage,
  validateDeliveryReceipt,
  type DeliveryReceipt,
  type OutgoingQueueRow,
  type Storage,
  type StorageError,
} from "@relaymesh/core";
import type { AppDeps } from "../app.js";
import { sendBundle, type TransportResult } from "../transport.js";
import { fakeMessageId } from "./helpers/bundles.js";
import { createFailingStorage, type FailingStorage } from "./helpers/failing-storage.js";
import { startTwoAgents, type AgentName, type TwoAgents } from "./helpers/two-agents.js";

// Task 15.3 (Requirements 10.10, 10.11, 10.18, 10.25, 10.26, 10.27): two-agent reliability scenarios without
// restarts. Real createApp, SQLite files, Fastify, sender loop, real HTTP transport and a real agent B. The only
// test doubles are a failing-storage wrapper around each agent's real Storage and a transport spy that calls the
// real `sendBundle`.
//
// Determinism: `pollIntervalMs` is one hour, so after the first (empty) timer tick the sender loop only runs when
// a test awaits `sender.runPass()`. Every "pass" below is one awaited, complete pass. Real HTTP crosses between A
// and B in each pass. No sleeps: waits are bounded `vi.waitFor` with a 20 ms interval.
//
// "done" means only that B stored the Bundle and returned a hop-level receipt.

const MESSAGE_ID = fakeMessageId(1530);
const PAYLOAD_MARKER = "RELIABILITY-PAYLOAD-MARKER-9b2e";
const STILL_FAILING = "settlement still failing";
const WAIT = { timeout: 8_000, interval: 20 } as const;
const TUNING = { pollIntervalMs: 3_600_000, backoffBaseMs: 10, backoffMaxMs: 10, maxAttempts: 20 } as const;

let harness: TwoAgents | undefined;

afterEach(async () => {
  await harness?.dispose();
  harness = undefined;
});

interface BPost {
  status: number;
  body: { duplicate?: boolean; receipt?: unknown; error?: { code?: string; retryable?: boolean } };
}

interface Rig {
  h: TwoAgents;
  /** Failing-storage wrapper per agent (set when the agent's storage is opened). */
  fs: Record<AgentName, FailingStorage>;
  /** Every `POST /bundles` answered by B, in order, with status and parsed body. */
  bPosts: BPost[];
  /** Every transport call of A (the real `sendBundle` underneath), in order. */
  attempts: TransportResult[];
  /** Transport calls of A that have started but not returned. */
  inProgress: () => number;
}

async function startRig(): Promise<Rig> {
  const fsByAgent: Partial<Record<AgentName, FailingStorage>> = {};
  const bPosts: BPost[] = [];
  const attempts: TransportResult[] = [];
  let running = 0;
  const transport: typeof sendBundle = async (bundle, url, neighborNodeId, opts) => {
    running += 1;
    try {
      const result = await sendBundle(bundle, url, neighborNodeId, opts);
      attempts.push(result);
      return result;
    } finally {
      running -= 1;
    }
  };
  const h = await startTwoAgents({
    tuning: TUNING,
    appDeps: (name): Pick<AppDeps, "transport" | "newMessageId" | "openStorage"> => ({
      openStorage: (opts) => {
        const opened = openStorage(opts);
        if (!opened.ok) return opened;
        const wrapped = createFailingStorage(opened.value);
        fsByAgent[name] = wrapped;
        return { ok: true, value: wrapped.storage };
      },
      ...(name === "A" ? { transport, newMessageId: () => MESSAGE_ID } : {}),
    }),
    onAppCreated: (name, app) => {
      if (name !== "B") return;
      app.fastify.addHook("onSend", async (request, reply, payload) => {
        if (request.method === "POST" && request.url === "/bundles") {
          bPosts.push({ status: reply.statusCode, body: JSON.parse(String(payload)) as BPost["body"] });
        }
        return payload;
      });
    },
  });
  harness = h;
  const a = fsByAgent["A"];
  const b = fsByAgent["B"];
  if (a === undefined || b === undefined) throw new Error("storage of A or B was not opened");
  // Startup recovery legitimately calls recoverInFlight once on each empty database (no entry, no row). Counting
  // starts afterwards, so every call count below refers to the scenario only.
  a.resetCounts();
  b.resetCounts();
  return { h, fs: { A: a, B: b }, bPosts, attempts, inProgress: () => running };
}

function must<T>(result: { ok: true; value: T } | { ok: false; error: StorageError }): T {
  if (!result.ok) throw new Error(`storage call failed: ${result.error.kind}`);
  return result.value;
}

function rowOnA(h: TwoAgents): OutgoingQueueRow {
  const row = must(h.a.storage.listOutgoing()).find((r) => r.messageId === MESSAGE_ID);
  if (row === undefined) throw new Error("outgoing row missing on A");
  return row;
}

function receiptsOf(storage: Storage): DeliveryReceipt[] {
  return must(storage.getDeliveryReceipts(MESSAGE_ID));
}

function historyCount(storage: Storage): number {
  return must(storage.getForwardingHistory(MESSAGE_ID)).length;
}

/** Fields of every "settlement still failing" error record on A, in order. */
function stillFailing(rig: Rig): Array<Record<string, unknown>> {
  return rig.h.a.logger.records.filter((r) => r.message === STILL_FAILING).map((r) => ({ level: r.level, ...r.fields }));
}

function failedPass(n: number, protectedEntry: boolean): Record<string, unknown> {
  return { level: "error", messageId: MESSAGE_ID, unsettledPasses: n, protected: protectedEntry };
}

async function createOnA(rig: Rig): Promise<void> {
  const created = await rig.h.createMessage(rig.h.a, rig.h.b.nodeId, { text: PAYLOAD_MARKER });
  expect(created.messageId).toBe(MESSAGE_ID);
}

/** One complete sender pass of A. */
async function pass(rig: Rig, times = 1): Promise<void> {
  for (let i = 0; i < times; i++) await rig.h.a.app.sender.runPass();
}

/** B holds exactly one message row and one incoming row for the message, equal to A's Bundle. */
function expectOneRowOnB(rig: Rig): void {
  const { a, b } = rig.h;
  expect(must(b.storage.listPendingIncoming()).map((r) => r.messageId)).toEqual([MESSAGE_ID]);
  const bundleB = must(b.storage.getBundle(MESSAGE_ID));
  expect(bundleB).toBeDefined();
  expect(bundleB).toEqual(must(a.storage.getBundle(MESSAGE_ID)));
}

function expectNoPayloadInLogs(rig: Rig): void {
  for (const agent of [rig.h.a, rig.h.b]) expect(agent.logger.serialized()).not.toContain(PAYLOAD_MARKER);
}

describe("two-agent reliability scenarios", { timeout: 15_000 }, () => {
  it("receiver stored the Bundle but appendDeliveryReceipt failed once: 500 storage_error, then a retried send gets 200 duplicate true with a valid hop receipt", async () => {
    const rig = await startRig();
    const { h, fs, bPosts, attempts } = rig;
    const { a, b } = h;
    fs.B.failNth("appendDeliveryReceipt", 1);

    await createOnA(rig);
    await pass(rig); // creating pass: first send reaches B, B stores the Bundle, its receipt write fails

    // First response: 500 storage_error (retryable) and no receipt.
    expect(bPosts).toHaveLength(1);
    expect(bPosts[0]?.status).toBe(500);
    expect(bPosts[0]?.body.error).toMatchObject({ code: "storage_error", retryable: true });
    expect(bPosts[0]?.body).not.toHaveProperty("receipt");
    expect(attempts).toHaveLength(1);
    expect(attempts[0]).toMatchObject({ ok: false, kind: "temporary", reason: "http_500" });
    // B persisted the Bundle but no receipt yet; A recorded one failure and keeps the row pending for a retry.
    expectOneRowOnB(rig);
    expect(receiptsOf(b.storage)).toEqual([]);
    expect(rowOnA(h)).toMatchObject({ state: "pending", attemptCount: 1 });
    expect(a.app.ledger.entries()).toEqual([]);
    expect(receiptsOf(a.storage)).toEqual([]);
    expect(fs.B.callCount("appendDeliveryReceipt")).toBe(1);

    // The sender retries once the (10 ms) backoff has elapsed.
    await vi.waitFor(async () => {
      await pass(rig);
      expect(rowOnA(h).state).toBe("done");
    }, WAIT);

    // Second response: 200 duplicate true with a valid hop receipt issued by B for this message.
    expect(bPosts).toHaveLength(2);
    expect(bPosts[1]?.status).toBe(200);
    expect(bPosts[1]?.body.duplicate).toBe(true);
    const receipt = bPosts[1]?.body.receipt;
    expect(validateDeliveryReceipt(receipt).ok).toBe(true);
    expect(receipt).toMatchObject({ messageId: MESSAGE_ID, receiptType: "hop", issuingNodeId: b.nodeId });
    expect(attempts).toHaveLength(2);
    expect(attempts[1]).toMatchObject({ ok: true, duplicate: true, receipt });

    // Still one message row and one incoming row on B; one stored receipt on each side, equal to the response.
    expectOneRowOnB(rig);
    expect(receiptsOf(b.storage)).toEqual([receipt]);
    expect(receiptsOf(a.storage)).toEqual([receipt]);
    // A settled once: row done with the one recorded failure, one history row, empty ledger.
    expect(rowOnA(h)).toMatchObject({ state: "done", attemptCount: 1 });
    expect(historyCount(a.storage)).toBe(1);
    expect(a.app.ledger.entries()).toEqual([]);
    expect(fs.B.callCount("appendDeliveryReceipt")).toBe(2); // 1 failed, 1 real
    expectNoPayloadInLogs(rig);
  });

  it("sender-side appendForwardingHistory and the final updateOutgoingState each failing once: the row reaches done within three passes without a second HTTP send", async () => {
    const rig = await startRig();
    const { h, fs, bPosts, attempts } = rig;
    const { a, b } = h;
    fs.A.failNth("appendForwardingHistory", 1);
    // updateOutgoingState call 1 is the in_flight mark and call 2 is the final done write, which fails once.
    fs.A.failNth("updateOutgoingState", 2);

    await createOnA(rig);

    // Pass 1 (creating pass): one real send; receipt stored, history write fails -> protected entry.
    await pass(rig);
    expect(bPosts.map((p) => [p.status, p.body.duplicate])).toEqual([[200, false]]);
    expect(a.app.ledger.get(MESSAGE_ID)?.ops).toEqual({
      receiptPersistence: "completed",
      historyPersistence: "pending",
      stateUpdate: "pending",
    });
    expect(a.app.ledger.isProtected(MESSAGE_ID)).toBe(true);
    expect(rowOnA(h).state).toBe("in_flight");
    expect(stillFailing(rig)).toEqual([failedPass(1, true)]);

    // Pass 2: history now completes (not repeated later), the final state update fails.
    await pass(rig);
    expect(a.app.ledger.get(MESSAGE_ID)?.ops).toEqual({
      receiptPersistence: "completed",
      historyPersistence: "completed",
      stateUpdate: "pending",
    });
    expect(rowOnA(h).state).toBe("in_flight");
    expect(historyCount(a.storage)).toBe(1);
    expect(stillFailing(rig)).toEqual([failedPass(1, true), failedPass(2, true)]);

    // Pass 3: the state update succeeds: done, ledger retired.
    await pass(rig);
    expect(rowOnA(h)).toMatchObject({ state: "done", attemptCount: 0 });
    expect(a.app.ledger.entries()).toEqual([]);
    expect(stillFailing(rig)).toHaveLength(2);

    // Further passes change nothing and send nothing.
    await pass(rig, 2);
    expect(attempts).toHaveLength(1);
    expect(bPosts).toHaveLength(1); // B saw exactly one POST /bundles
    // Completed operations were not repeated as new rows.
    expect(receiptsOf(a.storage)).toHaveLength(1);
    expect(receiptsOf(a.storage)).toEqual(receiptsOf(b.storage));
    expect(historyCount(a.storage)).toBe(1);
    expect(fs.A.callCount("appendDeliveryReceipt")).toBe(1);
    expect(fs.A.callCount("appendForwardingHistory")).toBe(2); // 1 failed, 1 real
    expect(fs.A.callCount("recoverInFlight")).toBe(0);
    expectOneRowOnB(rig);
    expectNoPayloadInLogs(rig);
  });

  it("unprotected stuck entry reaching three unsettled passes: no send while unsettled, recovery in pass 3 only while idle, then resend answered duplicate true with one row on B", async () => {
    const rig = await startRig();
    const { h, fs, bPosts, attempts } = rig;
    const { a, b } = h;
    // Receipt_Persistence fails in the creating pass and in the Settlement retries of passes 2 and 3.
    fs.A.fail("appendDeliveryReceipt", { calls: [1, 2, 3] });

    // Observed at the exact moment recoverInFlight is called (storage is synchronous, so this is the call point).
    const atRecovery: Array<{
      senderActive: boolean;
      transportsInProgress: number;
      transportCalls: number;
      receiptWrites: number;
      storedReceiptsOnA: number;
      bPostCount: number;
      ledgerProtected: boolean;
    }> = [];
    fs.A.onCall("recoverInFlight", 1, () => {
      atRecovery.push({
        senderActive: a.app.sender.isActive(),
        transportsInProgress: rig.inProgress(),
        transportCalls: attempts.length,
        receiptWrites: fs.A.callCount("appendDeliveryReceipt"),
        storedReceiptsOnA: receiptsOf(a.storage).length,
        bPostCount: bPosts.length,
        ledgerProtected: a.app.ledger.hasProtected(),
      });
    });

    await createOnA(rig);

    // Pass 1 (creating pass = 1): B stores the Bundle and answers; A's receipt write fails.
    await pass(rig);
    expect(bPosts.map((p) => [p.status, p.body.duplicate])).toEqual([[200, false]]);
    const firstReceipt = bPosts[0]?.body.receipt;
    expect(validateDeliveryReceipt(firstReceipt).ok).toBe(true);
    expect(rowOnA(h).state).toBe("in_flight");
    expect(a.app.ledger.isUnsettled(MESSAGE_ID)).toBe(true);
    expect(a.app.ledger.isProtected(MESSAGE_ID)).toBe(false);
    expect(receiptsOf(a.storage)).toEqual([]);
    expect(stillFailing(rig)).toEqual([failedPass(1, false)]);

    // Pass 2: retry fails again (count 2). No send, no recovery.
    await pass(rig);
    expect(stillFailing(rig)).toEqual([failedPass(1, false), failedPass(2, false)]);
    expect(fs.A.callCount("recoverInFlight")).toBe(0);
    expect(attempts).toHaveLength(1);
    expect(bPosts).toHaveLength(1);
    expect(rowOnA(h).state).toBe("in_flight");
    expect(atRecovery).toEqual([]);

    // Pass 3: retry fails (count 3, error logged too), then recovery runs once, then the Bundle is resent.
    await pass(rig);
    expect(stillFailing(rig)).toEqual([failedPass(1, false), failedPass(2, false), failedPass(3, false)]);
    expect(fs.A.callCount("recoverInFlight")).toBe(1);
    // recoverInFlight ran after the third failed Settlement retry, with nothing active, no receipt stored on A
    // (clean Receipt_Probe), no protected entry, and before any second send or second B request.
    expect(atRecovery).toEqual([
      {
        senderActive: false,
        transportsInProgress: 0,
        transportCalls: 1,
        receiptWrites: 3,
        storedReceiptsOnA: 0,
        bPostCount: 1,
        ledgerProtected: false,
      },
    ]);
    expect(
      a.logger.records.filter((r) => r.message === "ledger entry retired without settlement").map((r) => r.fields),
    ).toEqual([{ messageId: MESSAGE_ID, reason: "row_pending_after_recovery" }]);

    // The Bundle was resent after recovery: B answers 200 duplicate true with the receipt it stored the first time.
    expect(attempts).toHaveLength(2);
    expect(bPosts.map((p) => [p.status, p.body.duplicate])).toEqual([
      [200, false],
      [200, true],
    ]);
    expect(bPosts[1]?.body.receipt).toEqual(firstReceipt);
    expect(attempts[1]).toMatchObject({ ok: true, duplicate: true, receipt: firstReceipt });

    // B keeps one message row, one incoming row and one receipt. A settled the second response (4th write).
    expectOneRowOnB(rig);
    expect(receiptsOf(b.storage)).toEqual([firstReceipt]);
    expect(rowOnA(h)).toMatchObject({ state: "done", attemptCount: 0 });
    expect(receiptsOf(a.storage)).toEqual([firstReceipt]);
    expect(historyCount(a.storage)).toBe(1);
    expect(a.app.ledger.entries()).toEqual([]);
    expect(fs.A.callCount("appendDeliveryReceipt")).toBe(4);
    expect(stillFailing(rig)).toHaveLength(3); // the resend settled in its creating pass: no further failure log
    expect(fs.A.callCount("recoverInFlight")).toBe(1);
    expect(b.app.ledger.entries()).toEqual([]);
    expectNoPayloadInLogs(rig);
  });

  it.each(["appendForwardingHistory", "updateOutgoingState"] as const)(
    "protected entry with %s failing for more than three passes: every pass logged at error level, no recovery, no second request, done once writes succeed",
    async (failing) => {
      const rig = await startRig();
      const { h, fs, bPosts, attempts } = rig;
      const { a, b } = h;
      if (failing === "appendForwardingHistory") {
        fs.A.fail("appendForwardingHistory", { always: true });
      } else {
        // Call 1 is the in_flight mark; every later state update fails.
        fs.A.fail("updateOutgoingState", { calls: Array.from({ length: 60 }, (_, i) => i + 2) });
      }

      await createOnA(rig);

      // Pass 1 (creating pass): one send, receipt stored, then the failing write -> first error log.
      await pass(rig);
      expect(stillFailing(rig)).toEqual([failedPass(1, true)]);
      expect(a.app.ledger.isProtected(MESSAGE_ID)).toBe(true);

      // Passes 2 to 7: seven failing passes in total, well past Max_Settlement_Passes.
      await pass(rig, 6);
      expect(stillFailing(rig)).toEqual([1, 2, 3, 4, 5, 6, 7].map((n) => failedPass(n, true)));
      expect(fs.A.callCount("recoverInFlight")).toBe(0);
      expect(fs.B.callCount("recoverInFlight")).toBe(0);
      expect(attempts).toHaveLength(1);
      expect(bPosts).toHaveLength(1); // B received no second request
      expect(rowOnA(h)).toMatchObject({ state: "in_flight", attemptCount: 0 });
      expect(a.app.ledger.isProtected(MESSAGE_ID)).toBe(true);
      expect(a.app.ledger.entries()).toHaveLength(1); // never retired
      const storedReceipts = receiptsOf(a.storage);
      expect(storedReceipts).toHaveLength(1);
      expect(storedReceipts).toEqual(receiptsOf(b.storage));
      expect(historyCount(a.storage)).toBe(failing === "appendForwardingHistory" ? 0 : 1);

      // The writes succeed again: the first pass in which they succeed writes the row done.
      fs.A.clearRules();
      await pass(rig);
      expect(rowOnA(h)).toMatchObject({ state: "done", attemptCount: 0 });
      expect(a.app.ledger.entries()).toEqual([]);
      expect(stillFailing(rig)).toHaveLength(7); // no further failure log
      expect(historyCount(a.storage)).toBe(1);
      expect(receiptsOf(a.storage)).toEqual(storedReceipts); // receipt unchanged
      expect(fs.A.callCount("appendDeliveryReceipt")).toBe(1);
      expect(fs.A.callCount("recoverInFlight")).toBe(0);
      expect(attempts).toHaveLength(1);
      expect(bPosts.map((p) => [p.status, p.body.duplicate])).toEqual([[200, false]]);
      expectOneRowOnB(rig);
      expectNoPayloadInLogs(rig);
    },
  );
});
