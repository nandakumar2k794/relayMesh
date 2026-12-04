import { spawn, type ChildProcess } from "node:child_process";
import { createHash } from "node:crypto";
import { readdir, readFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  openStorage,
  printBundle,
  type Bundle,
  type DeliveryReceipt,
  type ForwardingHistoryEntry,
  type MessageId,
  type NodeId,
  type OutgoingQueueRow,
  type OutgoingState,
  type Storage,
  type StorageError,
} from "@relaymesh/core";
import { createApp, type App, type AppDeps } from "../app.js";
import type { AgentConfig } from "../config.js";
import { sendBundle } from "../transport.js";
import { fakeMessageId, fakeNodeId, makeBundle, makeReceipt } from "./helpers/bundles.js";
import { createFailingStorage, type FailingStorage } from "./helpers/failing-storage.js";
import { createRecordingLogger, type RecordingLogger } from "./helpers/recording-logger.js";
import { startStubNeighbor, type StubNeighbor } from "./helpers/stub-neighbor.js";
import { createTempDir, createTempIdentity, type TempDir } from "./helpers/temp.js";
import { startTwoAgents, type AgentHandle, type AgentName, type TwoAgents } from "./helpers/two-agents.js";

// Task 15.4: process-restart and crash-recovery tests (Requirements 6.1, 6.2, 6.3, 7.5, 10.5, 10.19, 10.28 to
// 10.31, 10.33). Every scenario runs real agents on real temp-file SQLite and a real key file. A restart is an
// `app.stop()` and `createApp()` cycle on the same database file and key file (through the two-agent harness'
// `restartAgent`), plus one real child process that is killed with SIGKILL at an exact settlement point.
//
// Already covered elsewhere and not repeated: app-shutdown.test.ts (one protected entry across stop() and
// createApp with a stub), app-startup.test.ts and recovery-startup.test.ts (startup order and failures with
// recording fakes), two-agent-delivery.test.ts (delivery, 4xx/5xx, timeouts, redirects).
//
// What is new here: the two-agent restart, the killed child process, the four unprotected receipt variants after
// a restart, the mixed protected/unprotected case and GET /status counts after a restart.
//
// Exit codes: every clean stop must be 0. The only intentional 2 is the first stop of the protected-entry
// scenarios (an unsettled Protected_Entry at shutdown, `unsettled_entries`).
//
// Attempt-count semantics asserted throughout: a restart and `recoverInFlight` leave `attemptCount` unchanged,
// only a recorded send failure increments it and a successful send does not.

const HOST = "127.0.0.1";
/** Interval 20 ms and bounded timeouts for every wait (no arbitrary sleeps). */
const WAIT = { timeout: 8_000, interval: 20 } as const;
const AGENT_ROOT = fileURLToPath(new URL("../../", import.meta.url));
const CRASH_CHILD = fileURLToPath(new URL("./fixtures/crash-child.ts", import.meta.url));
const FAST = { pollIntervalMs: 20 } as const;

// ---------------------------------------------------------------------------------------------------------
// Cleanup

interface SpawnedChild {
  readonly child: ChildProcess;
  readonly exited: Promise<{ code: number | null; signal: NodeJS.Signals | null }>;
  lines(): string[];
  stderr(): string;
  waitForLine(marker: string, timeoutMs: number): Promise<void>;
}

let harness: TwoAgents | undefined;
const stubs: StubNeighbor[] = [];
const dirs: TempDir[] = [];
const apps: App[] = [];
const spawned: SpawnedChild[] = [];

afterEach(async () => {
  for (const s of spawned.splice(0)) {
    if (s.child.exitCode === null && s.child.signalCode === null) s.child.kill("SIGKILL");
    await s.exited;
  }
  await harness?.dispose();
  harness = undefined;
  for (const app of apps.splice(0)) await app.stop();
  for (const stub of stubs.splice(0)) await stub.close();
  for (const dir of dirs.splice(0)) await dir.cleanup();
});

async function newStub(...script: Parameters<typeof startStubNeighbor>): Promise<StubNeighbor> {
  const stub = await startStubNeighbor(...script);
  stubs.push(stub);
  return stub;
}

// ---------------------------------------------------------------------------------------------------------
// Storage helpers

function unwrap<T>(result: { ok: true; value: T } | { ok: false; error: StorageError }, what: string): T {
  if (!result.ok) throw new Error(`${what} failed: ${result.error.kind}`);
  return result.value;
}

/** Everything the assertions compare about one database. */
interface DbView {
  rows: OutgoingQueueRow[];
  bundles: Record<string, string>;
  receipts: Record<string, DeliveryReceipt[]>;
  history: Record<string, ForwardingHistoryEntry[]>;
  incomingPending: number;
}

function readDb(storage: Storage): DbView {
  const rows = unwrap(storage.listOutgoing(), "listOutgoing");
  const view: DbView = {
    rows,
    bundles: {},
    receipts: {},
    history: {},
    incomingPending: unwrap(storage.listPendingIncoming(), "listPendingIncoming").length,
  };
  for (const row of rows) {
    const bundle = unwrap(storage.getBundle(row.messageId), "getBundle");
    if (bundle === undefined) throw new Error("outgoing row without a Bundle");
    view.bundles[row.messageId] = printBundle(bundle);
    view.receipts[row.messageId] = unwrap(storage.getDeliveryReceipts(row.messageId), "getDeliveryReceipts");
    view.history[row.messageId] = unwrap(storage.getForwardingHistory(row.messageId), "getForwardingHistory");
  }
  return view;
}

/** Reads the database file through a fresh handle, as the next process would. Call only while no agent has it open. */
function readClosedDb(dbPath: string, localNodeId: NodeId): DbView {
  const reopened = unwrap(openStorage({ path: dbPath, localNodeId }), "reopen");
  try {
    return readDb(reopened);
  } finally {
    reopened.close();
  }
}

function rowOf(view: DbView, messageId: MessageId): OutgoingQueueRow {
  const row = view.rows.find((r) => r.messageId === messageId);
  if (row === undefined) throw new Error("outgoing row not found");
  return row;
}

function liveRow(app: App, messageId: MessageId): OutgoingQueueRow {
  const row = unwrap(app.storage.listOutgoing(), "listOutgoing").find((r) => r.messageId === messageId);
  if (row === undefined) throw new Error("outgoing row not found");
  return row;
}

function statesOf(app: App): OutgoingState[] {
  return unwrap(app.storage.listOutgoing(), "listOutgoing").map((r) => r.state);
}

interface SeedRow {
  bundle: Bundle;
  nextHopNodeId: NodeId;
  state: "in_flight" | "pending";
  attemptCount: number;
  receipts?: DeliveryReceipt[];
}

/** Writes rows into a stopped agent's database through the public Storage API (the state a crash leaves). */
function seedRows(dbPath: string, localNodeId: NodeId, rows: SeedRow[]): void {
  const storage = unwrap(openStorage({ path: dbPath, localNodeId }), "open for seed");
  try {
    for (const row of rows) {
      unwrap(storage.enqueueOutgoing(row.bundle, row.nextHopNodeId), "enqueueOutgoing");
      unwrap(
        storage.updateOutgoingState(row.bundle.messageId, { state: row.state, attemptCount: row.attemptCount }),
        "updateOutgoingState",
      );
      for (const receipt of row.receipts ?? []) unwrap(storage.appendDeliveryReceipt(receipt), "appendDeliveryReceipt");
    }
  } finally {
    storage.close();
  }
}

/**
 * Inserts a stored receipt row that `validateDeliveryReceipt` rejects (negative `receiptTime`). The core
 * `appendDeliveryReceipt` validates, so this uses the Node.js built-in SQLite driver on the same file while no
 * agent has it open. `createRequire` keeps the built-in away from Vite's module resolution.
 */
function insertInvalidReceiptRow(dbPath: string, messageId: MessageId, issuer: NodeId): void {
  const { DatabaseSync } = createRequire(import.meta.url)("node:sqlite") as typeof import("node:sqlite");
  const db = new DatabaseSync(dbPath);
  try {
    db.prepare(
      "INSERT INTO delivery_receipts (message_id, receipt_type, issuing_node_id, receipt_time) VALUES (?, ?, ?, ?)",
    ).run(messageId, "hop", issuer, -1);
  } finally {
    db.close();
  }
}

// ---------------------------------------------------------------------------------------------------------
// Wrapping storage per instance

type Opener = NonNullable<AppDeps["openStorage"]>;

interface Wrapped {
  readonly opener: Opener;
  /** One failing-storage wrapper per opened instance, in order (index 0 is the first start, 1 the first restart). */
  readonly instances: FailingStorage[];
}

function wrapStorage(configure?: (fs: FailingStorage, instance: number) => void): Wrapped {
  const instances: FailingStorage[] = [];
  const opener: Opener = (opts) => {
    const opened = openStorage(opts);
    if (!opened.ok) return opened;
    const fs = createFailingStorage(opened.value);
    instances.push(fs);
    configure?.(fs, instances.length - 1);
    return { ok: true, value: fs.storage };
  };
  return { opener, instances };
}

function instance(wrap: Wrapped, index: number): FailingStorage {
  const fs = wrap.instances[index];
  if (fs === undefined) throw new Error(`storage instance ${index} was not opened`);
  return fs;
}

function idQueue(...ids: MessageId[]): () => string {
  let next = 0;
  return () => {
    const id = ids[next];
    next += 1;
    if (id === undefined) throw new Error("message id queue exhausted");
    return id;
  };
}

function hopResponse(messageId: MessageId, issuer: NodeId): { body: unknown } {
  return { body: { receipt: makeReceipt({ messageId, issuingNodeId: issuer }), duplicate: false } };
}

function requestsFor(stub: StubNeighbor, messageId: MessageId): number {
  return stub.requests.filter((r) => (JSON.parse(r.body) as { messageId?: string }).messageId === messageId).length;
}

// ---------------------------------------------------------------------------------------------------------
// Database and identity preservation across a restart

interface Persistence {
  nodeId: NodeId;
  dbPath: string;
  keyFilePath: string;
  keySha256: string;
  /** Files in the agent's directory, ignoring SQLite -wal/-shm/-journal side files. */
  files: string[];
}

async function persistence(dbPath: string, keyFilePath: string, nodeId: NodeId): Promise<Persistence> {
  const keyBytes = await readFile(keyFilePath);
  const files = (await readdir(dirname(dbPath))).filter((f) => !/-(wal|shm|journal)$/.test(f)).sort();
  return { nodeId, dbPath, keyFilePath, keySha256: createHash("sha256").update(keyBytes).digest("hex"), files };
}

/** The same database file and key file were reused: same identity, same files, no second database or key. */
function expectSamePersistence(before: Persistence, after: Persistence): void {
  expect(after).toEqual(before);
  expect(after.files.filter((f) => f.endsWith(".db"))).toHaveLength(1);
}

/** Bundles (printBundle equal), message ids and next hops are unchanged. State and attempts are asserted per scenario. */
function expectRowsPreserved(before: DbView, after: DbView): void {
  for (const row of before.rows) {
    const now = rowOf(after, row.messageId);
    expect(now.nextHopNodeId).toBe(row.nextHopNodeId);
    expect(after.bundles[row.messageId]).toBe(before.bundles[row.messageId]);
  }
}

interface RestartInfo {
  stopCode: 0 | 2;
  /** Database content read through a fresh handle after the stop and before the restart. */
  before: DbView;
  persistenceBefore: Persistence;
  previousApp: App;
}

/** Stops the agent, reads its database as the crash left it, restarts on the same files, checks preservation. */
async function restartPreserving(h: TwoAgents, agent: AgentHandle): Promise<RestartInfo> {
  const previousApp = agent.app;
  const nodeId = previousApp.localNodeId;
  const stopCode = await h.stopAgent(agent);
  const before = readClosedDb(agent.config.dbPath, nodeId);
  const persistenceBefore = await persistence(agent.config.dbPath, agent.config.keyFilePath, nodeId);
  await h.restartAgent(agent);
  expect(agent.app).not.toBe(previousApp); // a new process-equivalent instance
  expect(agent.app.localNodeId).toBe(nodeId);
  expectSamePersistence(
    persistenceBefore,
    await persistence(agent.config.dbPath, agent.config.keyFilePath, agent.app.localNodeId),
  );
  expectRowsPreserved(before, readDb(agent.app.storage));
  return { stopCode, before, persistenceBefore, previousApp };
}

async function waitForState(app: App, messageId: MessageId, state: OutgoingState): Promise<void> {
  await vi.waitFor(() => expect(liveRow(app, messageId).state).toBe(state), WAIT);
}

async function expectCleanExit(h: TwoAgents, ...agents: AgentHandle[]): Promise<void> {
  for (const agent of agents) {
    expect(await h.stopAgent(agent)).toBe(0);
    expect(agent.app.lastShutdownResult()).toEqual({ exitCode: 0, causes: [] });
  }
}

// ---------------------------------------------------------------------------------------------------------
// Settlement after a restart with a protected entry (shared by the in-process and the child-process scenarios)

interface SettleContext {
  app: App;
  fs: FailingStorage;
  logger: RecordingLogger;
  /** Index into `logger.records` at which the restarted instance began. */
  logStart: number;
  stub: StubNeighbor;
  /** Requests for `messageId` that `stub` must have received in total (1 in-process, 0 in the child scenario). */
  expectedStubRequests: number;
  messageId: MessageId;
  before: DbView;
  /** The Settlement write that keeps failing until the test clears it. */
  failing: "appendForwardingHistory" | "updateOutgoingState";
}

/**
 * The restarted instance is started with `failing` still failing. Asserts the reconstructed protected entry, that
 * several failing passes neither recover nor resend, then lets the writes succeed and asserts the final state.
 */
async function settleProtectedEntryAfterRestart(ctx: SettleContext): Promise<void> {
  const { app, fs, logger, logStart, stub, messageId, before } = ctx;
  const rowBefore = rowOf(before, messageId);

  // Startup succeeded with Recovery_Deferred set, and the entry was rebuilt from storage (ledger started empty).
  expect(app.sender.isRecoveryDeferred()).toBe(true);
  expect(app.ledger.isProtected(messageId)).toBe(true);
  expect(app.ledger.get(messageId)?.ops).toMatchObject({ receiptPersistence: "completed", stateUpdate: "pending" });
  // Reconstruction read persistent state: listOutgoing, then getDeliveryReceipts, and nothing reset the row.
  const order = fs.methodOrder();
  expect(order.indexOf("listOutgoing")).toBeGreaterThanOrEqual(0);
  expect(order.indexOf("getDeliveryReceipts")).toBeGreaterThan(order.indexOf("listOutgoing"));

  // Several failing passes: every one is logged at error level for the protected entry, none recovers or resends.
  const failedPasses = (): number[] =>
    logger.records
      .slice(logStart)
      .filter((r) => r.level === "error" && r.message === "settlement still failing" && r.fields["messageId"] === messageId)
      .map((r) => r.fields["unsettledPasses"] as number);
  await vi.waitFor(() => expect(Math.max(0, ...failedPasses())).toBeGreaterThanOrEqual(4), WAIT);
  expect(logger.records.slice(logStart).filter((r) => r.message === "settlement still failing").every((r) => r.fields["protected"] === true)).toBe(true);
  expect(fs.callCount("recoverInFlight")).toBe(0);
  expect(stub.requestCount()).toBe(ctx.expectedStubRequests);
  expect(requestsFor(stub, messageId)).toBe(ctx.expectedStubRequests);
  expect(liveRow(app, messageId)).toEqual(rowBefore); // still in_flight, same attemptCount and nextAttemptAt
  expect(app.ledger.isProtected(messageId)).toBe(true);

  // The writes succeed again: the same pass settles the row.
  fs.clearRules();
  await waitForState(app, messageId, "done");
  await vi.waitFor(() => expect(app.ledger.entries()).toEqual([]), WAIT);
  await vi.waitFor(() => expect(app.sender.isRecoveryDeferred()).toBe(false), WAIT);

  const after = readDb(app.storage);
  // Exactly one forwarding history row, and the history written before the crash was kept untouched.
  expect(after.history[messageId]).toHaveLength(1);
  if (before.history[messageId]?.length === 1) expect(after.history[messageId]).toEqual(before.history[messageId]);
  // The stored receipt was reused, not duplicated and not rewritten.
  expect(after.receipts[messageId]).toHaveLength(1);
  expect(after.receipts[messageId]).toEqual(before.receipts[messageId]);
  // attemptCount unchanged: neither the restart, nor the failing passes, nor the settlement counted an attempt.
  expect(rowOf(after, messageId)).toEqual({ ...rowBefore, state: "done" });
  expect(after.rows.map((r) => r.state)).not.toContain("in_flight");
  expect(after.bundles[messageId]).toBe(before.bundles[messageId]);
  // No transport call for this messageId, and recoverInFlight only after the Settlement had succeeded.
  expect(requestsFor(stub, messageId)).toBe(ctx.expectedStubRequests);
  const log = fs.log;
  const firstRealState = log.findIndex((e) => e.method === ctx.failing && e.outcome === "real");
  expect(firstRealState).toBeGreaterThanOrEqual(0);
  await vi.waitFor(() => expect(fs.callCount("recoverInFlight")).toBe(1), WAIT);
  expect(log.findIndex((e) => e.method === "recoverInFlight")).toBeGreaterThan(firstRealState);
}

// =========================================================================================================
// 1. In-process restarts with a stub neighbor: crash after Receipt_Persistence and after History_Persistence

describe("crash after a stored Hop_Receipt: restart reconstructs a protected entry", { timeout: 15_000 }, () => {
  it.each([
    { point: "Receipt_Persistence", failing: "appendForwardingHistory", firstCalls: 1, history: 0, n: 1501 },
    { point: "History_Persistence", failing: "updateOutgoingState", firstCalls: 2, history: 1, n: 1502 },
  ] as const)(
    "after $point: no resend, no recoverInFlight while Settlement fails, then done with one history row",
    async ({ failing, firstCalls, history, n }) => {
      const messageId = fakeMessageId(n);
      const stub = await newStub();
      const wrap = wrapStorage((fs, index) => {
        if (index === 0) {
          // First start: the failure begins right where the process "crashes".
          if (failing === "appendForwardingHistory") fs.fail(failing, { always: true });
          // Call 1 of updateOutgoingState is the in_flight mark; everything from the done write on fails.
          else fs.onCall(failing, 2, () => fs.fail(failing, { always: true }));
        } else {
          fs.fail(failing, { always: true }); // the restarted instance keeps failing
        }
      });
      const h = await startTwoAgents({
        tuning: FAST,
        neighborUrls: { A: stub.url },
        appDeps: (name) => (name === "A" ? { openStorage: wrap.opener, newMessageId: idQueue(messageId) } : {}),
      });
      harness = h;
      const { a, b } = h;
      stub.script(hopResponse(messageId, b.nodeId));

      // Crash point: the stub's valid receipt was persisted, the next Settlement write never succeeds.
      await h.createMessage(a, b.nodeId, { text: "restart" });
      await stub.waitForRequests(1);
      await vi.waitFor(() => expect(a.app.ledger.isProtected(messageId)).toBe(true), WAIT);
      await vi.waitFor(() => expect(instance(wrap, 0).callCount(failing)).toBeGreaterThanOrEqual(firstCalls), WAIT);

      const logStart = a.logger.records.length;
      const info = await restartPreserving(h, a);

      // The first instance stopped with an unsettled Protected_Entry: the intentional exit code 2.
      expect(info.stopCode).toBe(2);
      expect(info.previousApp.lastShutdownResult()?.causes).toContain("unsettled_entries");
      expect(instance(wrap, 0).callCount("recoverInFlight")).toBe(1); // only the empty-database startup call
      const crashed = rowOf(info.before, messageId);
      expect(crashed).toMatchObject({ state: "in_flight", attemptCount: 0, nextHopNodeId: b.nodeId });
      expect(info.before.receipts[messageId]).toHaveLength(1);
      expect(info.before.receipts[messageId]?.[0]).toMatchObject({ receiptType: "hop", issuingNodeId: b.nodeId });
      expect(info.before.history[messageId]).toHaveLength(history);
      expect(stub.requestCount()).toBe(1);

      await settleProtectedEntryAfterRestart({
        app: a.app,
        fs: instance(wrap, 1),
        logger: a.logger,
        logStart,
        stub,
        expectedStubRequests: 1,
        messageId,
        before: info.before,
        failing,
      });

      // GET /status agrees, and nothing was ever sent to the real B.
      const status = await h.status(a);
      expect(status.queues.outgoing).toMatchObject({ pending: 0, in_flight: 0, done: 1, failed: 0 });
      expect(readDb(b.storage).incomingPending).toBe(0);
      await expectCleanExit(h, a, b);
    },
  );
});

// =========================================================================================================
// 2. Unprotected rows after a restart (real B)

describe("an in_flight row without a valid matching receipt is reset and sent after a restart", { timeout: 15_000 }, () => {
  const T = 1_700_000_000_000;
  interface Variant {
    name: string;
    /** Receipt stored before the restart, given B's node id. `raw` is inserted below the validating API. */
    stored: (b: NodeId, messageId: MessageId) => { api?: DeliveryReceipt; raw?: true };
    warns: boolean;
  }
  const variants: Variant[] = [
    { name: "no receipt", stored: () => ({}), warns: false },
    {
      name: "a receipt from another issuer",
      stored: (_b, messageId) => ({ api: makeReceipt({ messageId, issuingNodeId: fakeNodeId(77), receiptTime: T }) }),
      warns: true,
    },
    {
      name: "a destination receipt",
      stored: (b, messageId) => ({ api: makeReceipt({ messageId, issuingNodeId: b, receiptType: "destination", receiptTime: T }) }),
      warns: true,
    },
    { name: "a receipt failing validateDeliveryReceipt", stored: () => ({ raw: true }), warns: true },
  ];

  it.each(variants.map((v, i) => ({ ...v, n: 1510 + i })))(
    "$name: unprotected, reset by recoverInFlight once, then sent once to a real B",
    async ({ stored, warns, n, name }) => {
      const messageId = fakeMessageId(n);
      const bundlePosts: number[] = [];
      const wrap = wrapStorage();
      const h = await startTwoAgents({
        tuning: FAST,
        onAppCreated: (agent, app) => {
          if (agent === "B") {
            app.fastify.addHook("onResponse", async (request, reply) => {
              if (request.method === "POST" && request.url === "/bundles") bundlePosts.push(reply.statusCode);
            });
          }
        },
        appDeps: (agent: AgentName) => (agent === "A" ? { openStorage: wrap.opener } : {}),
      });
      harness = h;
      const { a, b } = h;

      // The state a crash leaves: the row is in_flight, attemptCount 2, and the receipt variant is stored.
      await h.stopAgent(a);
      const spec = stored(b.nodeId, messageId);
      seedRows(a.config.dbPath, a.app.localNodeId, [
        {
          bundle: makeBundle({ messageId, originNodeId: a.nodeId, destinationNodeId: b.nodeId, createdAt: Date.now(), payload: { text: name } }),
          nextHopNodeId: b.nodeId,
          state: "in_flight",
          attemptCount: 2,
          receipts: spec.api === undefined ? [] : [spec.api],
        },
      ]);
      if (spec.raw === true) insertInvalidReceiptRow(a.config.dbPath, messageId, b.nodeId);
      const logStart = a.logger.records.length;

      const info = await restartPreserving(h, a);
      const storedBefore = info.before.receipts[messageId] ?? [];
      expect(rowOf(info.before, messageId)).toMatchObject({ state: "in_flight", attemptCount: 2 });
      expect(storedBefore).toHaveLength(spec.api !== undefined || spec.raw === true ? 1 : 0);
      await waitForState(a.app, messageId, "done");

      // Treated as unprotected: no ledger entry was reconstructed, recoverInFlight reset the row exactly once and
      // before the send, and the row was then sent exactly once to B.
      const fs = instance(wrap, 1);
      expect(fs.callCount("recoverInFlight")).toBe(1);
      const order = fs.methodOrder();
      expect(order.indexOf("listOutgoing")).toBeLessThan(order.indexOf("getDeliveryReceipts"));
      expect(order.indexOf("getDeliveryReceipts")).toBeLessThan(order.indexOf("recoverInFlight"));
      expect(order.indexOf("recoverInFlight")).toBeLessThan(order.indexOf("updateOutgoingState")); // the send's in_flight mark
      const records = a.logger.records.slice(logStart);
      expect(records.some((r) => r.message === "guarded recovery reset in_flight rows" && r.fields["recovered"] === 1)).toBe(true);
      const unusable = records.filter((r) => r.message === "stored receipt is unusable; row treated as unprotected");
      expect(unusable.every((r) => r.fields["messageId"] === messageId)).toBe(true);
      expect(unusable.length > 0).toBe(warns);
      expect(a.app.sender.isRecoveryDeferred()).toBe(false);

      // B stored exactly one copy of the same Bundle and answered exactly one POST /bundles.
      expect(bundlePosts).toEqual([200]);
      const onB = readDb(b.storage);
      expect(onB.incomingPending).toBe(1);
      expect(unwrap(b.storage.getBundle(messageId), "B getBundle")).toBeDefined();
      expect(printBundle(unwrap(b.storage.getBundle(messageId), "B getBundle") as Bundle)).toBe(info.before.bundles[messageId]);

      // A: done, attemptCount unchanged by the restart, by recoverInFlight and by the successful send; one history row.
      const after = readDb(a.app.storage);
      expect(rowOf(after, messageId)).toMatchObject({ state: "done", attemptCount: 2, nextHopNodeId: b.nodeId });
      expect(after.rows.map((r) => r.state)).not.toContain("in_flight");
      expect(after.history[messageId]).toHaveLength(1);
      expect(after.history[messageId]?.[0]).toMatchObject({ forwardedToNodeId: b.nodeId });
      // The pre-existing receipt row is never rewritten. A valid hop receipt from B is added unless the stored row
      // already occupies the same key (the invalid row does), because the unique key keeps the first row.
      const finalReceipts = after.receipts[messageId] ?? [];
      if (storedBefore.length === 0) {
        expect(finalReceipts).toEqual([expect.objectContaining({ receiptType: "hop", issuingNodeId: b.nodeId })]);
      } else if (spec.raw === true) {
        expect(finalReceipts).toEqual(storedBefore);
      } else {
        expect(finalReceipts).toEqual([...storedBefore, expect.objectContaining({ receiptType: "hop", issuingNodeId: b.nodeId })]);
      }
      expect(finalReceipts.filter((r) => r.receiptType === "hop" && r.issuingNodeId === b.nodeId)).toHaveLength(1);

      await expectCleanExit(h, a, b);
    },
  );
});

// =========================================================================================================
// 3. Mixed protected and unprotected rows with updateOutgoingState failing

describe("startup with one protected and one unprotected in_flight row while State_Update fails", { timeout: 15_000 }, () => {
  it("defers recovery, sends nothing, then recovers and sends the unprotected row once in the settling pass", async () => {
    const protectedId = fakeMessageId(1521);
    const unprotectedId = fakeMessageId(1522);
    const stub = await newStub();
    const wrap = wrapStorage((fs, index) => {
      if (index === 1) fs.fail("updateOutgoingState", { always: true });
    });
    const h = await startTwoAgents({
      tuning: FAST,
      neighborUrls: { A: stub.url },
      appDeps: (name) => (name === "A" ? { openStorage: wrap.opener } : {}),
    });
    harness = h;
    const { a, b } = h;
    stub.script(hopResponse(unprotectedId, b.nodeId));

    await h.stopAgent(a);
    const createdAt = Date.now();
    seedRows(a.config.dbPath, a.app.localNodeId, [
      {
        bundle: makeBundle({ messageId: protectedId, originNodeId: a.nodeId, destinationNodeId: b.nodeId, createdAt, payload: { text: "protected" } }),
        nextHopNodeId: b.nodeId,
        state: "in_flight",
        attemptCount: 1,
        receipts: [makeReceipt({ messageId: protectedId, issuingNodeId: b.nodeId, receiptTime: createdAt })],
      },
      {
        bundle: makeBundle({ messageId: unprotectedId, originNodeId: a.nodeId, destinationNodeId: b.nodeId, createdAt, payload: { text: "unprotected" } }),
        nextHopNodeId: b.nodeId,
        state: "in_flight",
        attemptCount: 3,
      },
    ]);
    const logStart = a.logger.records.length;
    const info = await restartPreserving(h, a); // startup succeeds although State_Update fails
    const fs = instance(wrap, 1);

    // Startup: protected entry rebuilt, recovery deferred, both rows still in_flight, nothing recovered or sent.
    expect(a.app.sender.isRecoveryDeferred()).toBe(true);
    expect(a.app.ledger.isProtected(protectedId)).toBe(true);
    expect(a.app.ledger.has(unprotectedId)).toBe(false);
    expect(fs.callCount("recoverInFlight")).toBe(0);
    expect(statesOf(a.app)).toEqual(["in_flight", "in_flight"]);

    // The first passes retry Settlement (each failed pass logged for the protected entry) and send nothing.
    await vi.waitFor(
      () =>
        expect(
          a.logger.records
            .slice(logStart)
            .filter((r) => r.message === "settlement still failing" && r.fields["messageId"] === protectedId).length,
        ).toBeGreaterThanOrEqual(4),
      WAIT,
    );
    expect(fs.callCount("listPendingOutgoing")).toBeGreaterThanOrEqual(2);
    expect(fs.callCount("recoverInFlight")).toBe(0);
    expect(stub.requestCount()).toBe(0);
    expect(statesOf(a.app)).toEqual(["in_flight", "in_flight"]);
    expect(rowOf(readDb(a.app.storage), unprotectedId)).toMatchObject({ state: "in_flight", attemptCount: 3 });

    // State_Update works again: the protected row settles, and in that same pass the unprotected row is recovered and sent.
    fs.clearRules();
    await waitForState(a.app, protectedId, "done");
    await waitForState(a.app, unprotectedId, "done");

    const order = fs.log;
    const settled = order.findIndex((e) => e.method === "updateOutgoingState" && e.outcome === "real");
    const recovered = order.findIndex((e) => e.method === "recoverInFlight");
    expect(settled).toBeGreaterThanOrEqual(0);
    expect(recovered).toBeGreaterThan(settled);
    expect(order.slice(settled, recovered).some((e) => e.method === "listPendingOutgoing")).toBe(false); // same pass
    const after = order.slice(recovered + 1).map((e) => e.method);
    expect(after.indexOf("listPendingOutgoing")).toBeGreaterThanOrEqual(0);
    expect(after.indexOf("listPendingOutgoing")).toBeLessThan(after.indexOf("updateOutgoingState"));
    expect(fs.callCount("recoverInFlight")).toBe(1);

    expect(stub.requestCount()).toBe(1);
    expect(requestsFor(stub, unprotectedId)).toBe(1);
    expect(requestsFor(stub, protectedId)).toBe(0);
    const done = readDb(a.app.storage);
    expect(rowOf(done, protectedId)).toMatchObject({ state: "done", attemptCount: 1 });
    expect(rowOf(done, unprotectedId)).toMatchObject({ state: "done", attemptCount: 3 });
    expect(done.history[protectedId]).toHaveLength(1);
    expect(done.history[unprotectedId]).toHaveLength(1);
    expect(done.receipts[protectedId]).toEqual(info.before.receipts[protectedId]);
    expect(done.receipts[protectedId]).toHaveLength(1);
    expect(done.receipts[unprotectedId]).toHaveLength(1);
    expect(done.rows.map((r) => r.state)).toEqual(["done", "done"]);
    expect(a.app.sender.isRecoveryDeferred()).toBe(false);
    expect(a.app.ledger.entries()).toEqual([]);
    await expectCleanExit(h, a, b);
  });
});

// =========================================================================================================
// 4. GET /status after a restart

describe("GET /status after a restart on the same database", { timeout: 15_000 }, () => {
  it("reports the same done and failed counts and rows", async () => {
    const doneId = fakeMessageId(1541);
    const failedId = fakeMessageId(1542);
    const stub = await newStub();
    const wrap = wrapStorage();
    const h = await startTwoAgents({
      tuning: FAST,
      neighborUrls: { A: stub.url },
      appDeps: (name) => (name === "A" ? { openStorage: wrap.opener, newMessageId: idQueue(doneId, failedId) } : {}),
    });
    harness = h;
    const { a, b } = h;
    stub.script(hopResponse(doneId, b.nodeId), { status: 400, body: { error: { code: "bad_request", message: "no", retryable: false } } });

    await h.createMessage(a, b.nodeId, { text: "one" });
    await waitForState(a.app, doneId, "done");
    await h.createMessage(a, b.nodeId, { text: "two" });
    await waitForState(a.app, failedId, "failed");
    const statusBefore = await h.status(a);
    expect(statusBefore.queues.outgoing).toMatchObject({ pending: 0, in_flight: 0, done: 1, failed: 1 });
    expect(stub.requestCount()).toBe(2);

    const info = await restartPreserving(h, a);
    expect(info.stopCode).toBe(0);
    const fs = instance(wrap, 1);
    // At least one pass of the restarted sender ran before the comparison.
    await vi.waitFor(() => expect(fs.callCount("listPendingOutgoing")).toBeGreaterThanOrEqual(2), WAIT);
    const statusAfter = await h.status(a);

    expect(statusAfter.queues.outgoing).toEqual(statusBefore.queues.outgoing);
    expect(statusAfter.queues.outgoing).toMatchObject({ done: 1, failed: 1 });
    expect(statusAfter.nodeId).toBe(statusBefore.nodeId);
    expect(statusAfter.queues.outgoing.rows.find((r) => r.messageId === failedId)).toMatchObject({ state: "failed", attemptCount: 1 });
    expect(statusAfter.queues.outgoing.rows.find((r) => r.messageId === doneId)).toMatchObject({ state: "done", attemptCount: 0 });
    expect(stub.requestCount()).toBe(2); // neither row was sent again
    expect(fs.callCount("recoverInFlight")).toBe(1); // startup, nothing in_flight
    expect(a.logger.records.some((r) => r.message === "guarded recovery reset in_flight rows" && r.fields["recovered"] === 0)).toBe(true);
    await expectCleanExit(h, a, b);
  });
});

// =========================================================================================================
// 5. A pending message survives a restart while B is unreachable

describe("a pending message survives a restart of A while B is unreachable", { timeout: 15_000 }, () => {
  it("keeps its attempt count across the restart and is sent once B is reachable", async () => {
    const messageId = fakeMessageId(1551);
    const outcomes: Array<"ok" | "failed"> = [];
    const transport: typeof sendBundle = async (...args) => {
      const result = await sendBundle(...args);
      outcomes.push(result.ok ? "ok" : "failed");
      return result;
    };
    let firstPassRow: OutgoingQueueRow | undefined;
    let failuresAtFirstPass = -1;
    const wrap = wrapStorage((fs, index) => {
      if (index === 1) {
        // At the start of the restarted sender's first pass: startup recovery has run, nothing was sent yet.
        fs.onCall("listPendingOutgoing", 1, () => {
          firstPassRow = unwrap(fs.real.listOutgoing(), "listOutgoing").find((r) => r.messageId === messageId);
          failuresAtFirstPass = outcomes.filter((o) => o === "failed").length;
        });
      }
    });
    const h = await startTwoAgents({
      tuning: { ...FAST, backoffBaseMs: 100, backoffMaxMs: 200, sendTimeoutMs: 2_000, maxAttempts: 50 },
      appDeps: (name) =>
        name === "A" ? { openStorage: wrap.opener, transport, newMessageId: idQueue(messageId) } : {},
    });
    harness = h;
    const { a, b } = h;

    expect(await h.stopAgent(b)).toBe(0); // B becomes unreachable
    await h.createMessage(a, b.nodeId, { text: "while B is down" });
    await vi.waitFor(() => expect(liveRow(a.app, messageId)).toMatchObject({ state: "pending" }), WAIT);
    await vi.waitFor(() => expect(liveRow(a.app, messageId).attemptCount).toBeGreaterThanOrEqual(1), WAIT);

    const info = await restartPreserving(h, a);
    const crashed = rowOf(info.before, messageId);
    expect(info.stopCode).toBe(0);
    expect(crashed.state).toBe("pending");
    expect(crashed.attemptCount).toBeGreaterThanOrEqual(1);

    // Startup recovery (no in_flight row) changed nothing before the first pass.
    const fs = instance(wrap, 1);
    await vi.waitFor(() => expect(firstPassRow).toBeDefined(), WAIT);
    expect(firstPassRow).toEqual(crashed);
    expect(crashed.attemptCount).toBe(failuresAtFirstPass); // each recorded failure counted exactly once, none by the restart
    expect(fs.callCount("recoverInFlight")).toBe(1);
    expect(a.logger.records.some((r) => r.message === "guarded recovery reset in_flight rows" && r.fields["recovered"] === 0)).toBe(true);

    // Still unreachable: the restarted sender keeps retrying and counting recorded failures.
    await vi.waitFor(() => expect(liveRow(a.app, messageId).attemptCount).toBeGreaterThan(crashed.attemptCount), WAIT);
    expect(liveRow(a.app, messageId).state).not.toBe("done");
    expect(b.running).toBe(false);

    // B returns: the same Bundle is delivered, and the success does not count as an attempt.
    await h.restartAgent(b);
    await waitForState(a.app, messageId, "done");
    expect(outcomes.filter((o) => o === "ok")).toHaveLength(1);
    const after = readDb(a.app.storage);
    expect(rowOf(after, messageId).attemptCount).toBe(outcomes.filter((o) => o === "failed").length);
    expect(after.bundles[messageId]).toBe(info.before.bundles[messageId]);
    expect(after.history[messageId]).toHaveLength(1);
    expect(after.receipts[messageId]).toEqual([expect.objectContaining({ receiptType: "hop", issuingNodeId: b.nodeId })]);
    expect(after.rows.map((r) => r.state)).not.toContain("in_flight");
    const onB = readDb(b.storage);
    expect(onB.incomingPending).toBe(1);
    expect(printBundle(unwrap(b.storage.getBundle(messageId), "B getBundle") as Bundle)).toBe(info.before.bundles[messageId]);
    expect(unwrap(b.storage.getDeliveryReceipts(messageId), "B receipts")).toEqual(after.receipts[messageId]);
    await expectCleanExit(h, a, b);
  });
});

// =========================================================================================================
// 6. A killed child process: real crash points

/** Spawns the fixture with the Node binary and tsx's loader. No shell, so the PID is the Node process itself. */
function spawnCrashChild(env: Record<string, string>): SpawnedChild {
  const child = spawn(process.execPath, ["--import", "tsx", CRASH_CHILD], {
    cwd: AGENT_ROOT,
    env: { ...process.env, ...env },
    stdio: ["ignore", "pipe", "pipe"],
    windowsHide: true,
  });
  const out: string[] = [];
  let partial = "";
  let err = "";
  const waiters: Array<() => void> = [];
  child.stdout?.setEncoding("utf8");
  child.stdout?.on("data", (chunk: string) => {
    partial += chunk;
    const parts = partial.split("\n");
    partial = parts.pop() ?? "";
    for (const line of parts) out.push(line.trim());
    for (const wake of [...waiters]) wake();
  });
  child.stderr?.setEncoding("utf8");
  child.stderr?.on("data", (chunk: string) => {
    err = (err + chunk).slice(-4000);
  });
  const exited = new Promise<{ code: number | null; signal: NodeJS.Signals | null }>((resolve) => {
    child.once("error", () => resolve({ code: null, signal: null }));
    child.once("exit", (code, signal) => {
      for (const wake of [...waiters]) wake();
      resolve({ code, signal });
    });
  });
  const handle: SpawnedChild = {
    child,
    exited,
    lines: () => [...out],
    stderr: () => err,
    waitForLine(marker, timeoutMs) {
      return new Promise<void>((resolve, reject) => {
        const check = (): void => {
          if (out.includes(marker)) return finish();
          if (child.exitCode !== null || child.signalCode !== null) {
            return finish(new Error(`child exited before "${marker}" (code ${String(child.exitCode)}, signal ${String(child.signalCode)}), stderr: ${err}`));
          }
        };
        const finish = (error?: Error): void => {
          clearTimeout(timer);
          const i = waiters.indexOf(check);
          if (i >= 0) waiters.splice(i, 1);
          if (error === undefined) resolve();
          else reject(error);
        };
        const timer = setTimeout(
          () => finish(new Error(`child printed no "${marker}" within ${timeoutMs} ms (lines: ${out.join(",")}), stderr: ${err}`)),
          timeoutMs,
        );
        waiters.push(check);
        check();
      });
    },
  };
  spawned.push(handle);
  return handle;
}

// A child needs the tsx loader and the whole agent module graph to start, which takes seconds. The per-test timeout
// is 40 s: up to 25 s bounded wait for the marker plus the in-process restart, which stays well under a second.
describe("a child process killed mid-settlement", { timeout: 40_000 }, () => {
  it.each([
    { point: "Receipt_Persistence", crashPoint: "after-receipt", marker: "receipt-persisted", failing: "appendForwardingHistory", history: 0, n: 1561 },
    { point: "History_Persistence", crashPoint: "after-history", marker: "history-persisted", failing: "updateOutgoingState", history: 1, n: 1562 },
  ] as const)(
    "SIGKILL after $point: the restart reconstructs a protected entry and never resends",
    async ({ crashPoint, marker, failing, history, n }) => {
      const messageId = fakeMessageId(n);
      const neighborId = fakeNodeId(2);
      const dir = await createTempDir("relay-agent-crash-");
      dirs.push(dir);
      const id = await createTempIdentity(dir);
      const dbPath = dir.file("node.db");
      const bundle = makeBundle({ messageId, originNodeId: id.identity.nodeId, destinationNodeId: neighborId, createdAt: Date.now(), payload: { text: "crash" } });
      seedRows(dbPath, id.identity.nodeId, [{ bundle, nextHopNodeId: neighborId, state: "pending", attemptCount: 0 }]);
      const persistenceBefore = await persistence(dbPath, id.keyFilePath, id.identity.nodeId);

      // The child's stub neighbor answers with a valid hop receipt. It lives in this process.
      const stub1 = await newStub({ body: { receipt: makeReceipt({ messageId, issuingNodeId: neighborId }), duplicate: false } });

      const child = spawnCrashChild({
        RM_DB: dbPath,
        RM_KEY: id.keyFilePath,
        RM_NEIGHBOR_ID: neighborId,
        RM_NEIGHBOR_URL: stub1.url,
        RM_CRASH_POINT: crashPoint,
      });
      // The marker is written synchronously and the process then freezes inside the Settlement call, so it is
      // announced exactly at the crash point.
      await child.waitForLine(marker, 25_000);
      expect(stub1.requestCount()).toBe(1);
      expect(requestsFor(stub1, messageId)).toBe(1);

      child.child.kill("SIGKILL");
      const exit = await child.exited;
      expect(child.child.killed).toBe(true);
      expect(exit.signal === "SIGKILL" || (exit.code !== null && exit.code !== 0)).toBe(true);
      expect(exit.code === 0).toBe(false); // not a graceful exit

      // What the killed process left on disk, read as the next process would.
      const crashed = readClosedDb(dbPath, id.identity.nodeId);
      expect(rowOf(crashed, messageId)).toMatchObject({ state: "in_flight", attemptCount: 0, nextHopNodeId: neighborId });
      expect(crashed.receipts[messageId]).toEqual([expect.objectContaining({ messageId, receiptType: "hop", issuingNodeId: neighborId })]);
      expect(crashed.history[messageId]).toHaveLength(history);
      expect(crashed.bundles[messageId]).toBe(printBundle(bundle));

      // Restart in this process on the same database and key file, with the next write still failing.
      const stub2 = await newStub();
      const logger = createRecordingLogger();
      const wrap = wrapStorage((fs) => fs.fail(failing, { always: true }));
      const config: AgentConfig = {
        port: 0,
        dbPath,
        keyFilePath: id.keyFilePath,
        neighbors: [{ nodeId: neighborId, url: stub2.url }],
        sendTimeoutMs: 5_000,
        pollIntervalMs: 20,
        backoffBaseMs: 1_000,
        backoffMaxMs: 60_000,
        maxAttempts: 8,
        shutdownTimeoutMs: 1_000,
      };
      const created = await createApp(config, { logger, host: HOST, openStorage: wrap.opener });
      if (!created.ok) throw new Error(`createApp failed: ${created.error}`);
      const app = created.app;
      apps.push(app);
      expect(await app.start()).toEqual({ ok: true });
      expect(app.localNodeId).toBe(id.identity.nodeId); // same identity, nothing regenerated
      expectSamePersistence(persistenceBefore, await persistence(dbPath, id.keyFilePath, app.localNodeId));
      expectRowsPreserved(crashed, readDb(app.storage));

      await settleProtectedEntryAfterRestart({
        app,
        fs: instance(wrap, 0),
        logger,
        logStart: 0,
        stub: stub2,
        expectedStubRequests: 0,
        messageId,
        before: crashed,
        failing,
      });
      expect(stub1.requestCount()).toBe(1); // the first neighbor was never contacted again
      expect(await app.stop()).toBe(0);
      expect(app.lastShutdownResult()).toEqual({ exitCode: 0, causes: [] });
    },
  );
});
