import { readFile } from "node:fs/promises";
import { basename } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { openStorage, type DeliveryReceipt, type MessageId, type NodeId, type OutgoingQueueRow, type StorageError } from "@relaymesh/core";
import { createApp, type App } from "../app.js";
import type { AgentConfig } from "../config.js";
import { fakeMessageId, fakeNodeId, makeReceipt } from "./helpers/bundles.js";
import { createFailingStorage, type FailingStorage } from "./helpers/failing-storage.js";
import { createManualClock } from "./helpers/manual-clock.js";
import { createRecordingLogger } from "./helpers/recording-logger.js";
import { startStubNeighbor, type StubNeighbor } from "./helpers/stub-neighbor.js";
import { createTempDir, createTempIdentity, type TempDir, type TempIdentity } from "./helpers/temp.js";

// Task 13.5: `stop()` shutdown tests (Requirements 10.13, 10.33, 14.3, 14.4, 14.7, 14.8).
//
// Every scenario runs the real createApp (real temp key file, real temp SQLite file, ephemeral port 0) with the
// real HTTP transport against a stub neighbor. Only the storage handle is wrapped (failing-storage) so that
// writes can be made to fail and calls can be counted.
//
// Already covered elsewhere and NOT repeated here:
// - shutdown.test.ts: coordinator order, drain budget arithmetic, drain(0) after Fastify consumed the budget,
//   concurrent shutdown() sharing one run, refusals and throwing collaborators, fake and real-SenderLoop stops.
// - sender-shutdown.test.ts: abort restore details, drain/finalize refusals while a pass runs.
// - app.test.ts "App.stop": exit 0, repeat and concurrent stop(), stop() after a failed start, before start.

const PEER: NodeId = fakeNodeId(2);
const HOST = "127.0.0.1";
const SECRET_PAYLOAD = "SECRET-PAYLOAD-MARKER-13-5";

interface Fixture {
  dir: TempDir;
  id: TempIdentity;
  seed: string;
  config: AgentConfig;
  logger: ReturnType<typeof createRecordingLogger>;
  clock: ReturnType<typeof createManualClock>;
  /** Failing-storage wrapper of the most recently created app. */
  fs: FailingStorage | undefined;
}

const apps: App[] = [];
const stubs: StubNeighbor[] = [];
const dirs: TempDir[] = [];

afterEach(async () => {
  vi.restoreAllMocks();
  for (const app of apps.splice(0)) await app.stop();
  for (const stub of stubs.splice(0)) await stub.close();
  for (const dir of dirs.splice(0)) await dir.cleanup();
});

async function stubNeighbor(...script: Parameters<typeof startStubNeighbor>): Promise<StubNeighbor> {
  const stub = await startStubNeighbor(...script);
  stubs.push(stub);
  return stub;
}

async function fixture(overrides: Partial<AgentConfig> = {}): Promise<Fixture> {
  const dir = await createTempDir();
  dirs.push(dir);
  const id = await createTempIdentity(dir);
  const seed = (JSON.parse(await readFile(id.keyFilePath, "utf8")) as { seed: string }).seed;
  return {
    dir,
    id,
    seed,
    config: {
      port: 0,
      dbPath: dir.file("node.db"),
      keyFilePath: id.keyFilePath,
      neighbors: [{ nodeId: PEER, url: "http://peer.invalid" }],
      sendTimeoutMs: 10_000,
      pollIntervalMs: 20,
      backoffBaseMs: 1000,
      backoffMaxMs: 60_000,
      maxAttempts: 8,
      shutdownTimeoutMs: 300,
      ...overrides,
    },
    logger: createRecordingLogger(),
    // Core stamps next_attempt_at with the wall clock, so the injected clock starts just after it.
    clock: createManualClock(Date.now() + 60_000),
    fs: undefined,
  };
}

interface MakeOptions {
  /** URL of the stub neighbor `PEER` is reached at. */
  neighborUrl: string;
  newMessageId?: () => string;
  pollIntervalMs?: number;
}

/** createApp with the real transport, wrapping storage in failing-storage. Not started. */
async function make(fx: Fixture, options: MakeOptions): Promise<{ app: App; fs: FailingStorage }> {
  const config: AgentConfig = {
    ...fx.config,
    neighbors: [{ nodeId: PEER, url: options.neighborUrl }],
    ...(options.pollIntervalMs !== undefined ? { pollIntervalMs: options.pollIntervalMs } : {}),
  };
  let wrapper: FailingStorage | undefined;
  const created = await createApp(config, {
    clock: fx.clock.now,
    logger: fx.logger,
    host: HOST,
    ...(options.newMessageId !== undefined ? { newMessageId: options.newMessageId } : {}),
    openStorage: (opts) => {
      const opened = openStorage(opts);
      if (!opened.ok) return opened;
      wrapper = createFailingStorage(opened.value);
      return { ok: true, value: wrapper.storage };
    },
  });
  if (!created.ok) throw new Error(`createApp failed: ${created.error}`);
  apps.push(created.app);
  if (wrapper === undefined) throw new Error("openStorage was not called");
  fx.fs = wrapper;
  return { app: created.app, fs: wrapper };
}

async function startOk(app: App): Promise<void> {
  expect(await app.start()).toEqual({ ok: true });
}

function unwrap<T>(result: { ok: true; value: T } | { ok: false; error: StorageError }, what: string): T {
  if (!result.ok) throw new Error(`${what} failed: ${result.error.kind}`);
  return result.value;
}

async function postMessage(app: App, messageId?: string): Promise<void> {
  const response = await fetch(`http://${HOST}:${app.port()}/messages`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ destinationNodeId: PEER, payload: { text: SECRET_PAYLOAD } }),
  });
  expect(response.status).toBe(201);
  if (messageId !== undefined) expect(((await response.json()) as { messageId: string }).messageId).toBe(messageId);
}

function liveRow(app: App, messageId: MessageId): OutgoingQueueRow {
  const row = unwrap(app.storage.listOutgoing(), "listOutgoing").find((r) => r.messageId === messageId);
  if (row === undefined) throw new Error("outgoing row not found");
  return row;
}

interface Snapshot {
  row: OutgoingQueueRow | undefined;
  states: string[];
  receipts: DeliveryReceipt[];
  historyLength: number;
}

/** Reads the database file through a fresh handle, as the next process would. Call only after `stop()`. */
function snapshot(fx: Fixture, messageId: MessageId): Snapshot {
  const reopened = unwrap(openStorage({ path: fx.config.dbPath, localNodeId: fx.id.identity.nodeId }), "reopen");
  try {
    const rows = unwrap(reopened.listOutgoing(), "listOutgoing");
    return {
      row: rows.find((r) => r.messageId === messageId),
      states: rows.map((r) => r.state),
      receipts: unwrap(reopened.getDeliveryReceipts(messageId), "getDeliveryReceipts"),
      historyLength: unwrap(reopened.getForwardingHistory(messageId), "getForwardingHistory").length,
    };
  } finally {
    reopened.close();
  }
}

function validResponse(messageId: MessageId): { body: unknown } {
  return { body: { receipt: makeReceipt({ messageId, issuingNodeId: PEER }), duplicate: false } };
}

/** Strings that must never appear in a log line or in a shutdown result (JSON-escaped paths included). */
function sensitive(fx: Fixture): string[] {
  const escaped = (value: string): string => JSON.stringify(value).slice(1, -1);
  return [
    fx.config.keyFilePath,
    escaped(fx.config.keyFilePath),
    fx.config.dbPath,
    escaped(fx.config.dbPath),
    basename(fx.dir.path),
    fx.seed,
    SECRET_PAYLOAD,
  ];
}

/** Requirement 14 and the security rules: no payload, key seed, key path or database path anywhere. */
function expectNoLeaks(fx: Fixture, ...apps: App[]): void {
  const results = apps.map((app) => JSON.stringify(app.lastShutdownResult()));
  const logs = fx.logger.serialized();
  expect(logs).toContain("shutdown finished"); // the scan is not vacuous
  for (const secret of sensitive(fx)) {
    expect(secret.length).toBeGreaterThan(8);
    expect(logs, `logs must not contain ${secret.slice(0, 20)}`).not.toContain(secret);
    for (const result of results) expect(result).not.toContain(secret);
  }
}

describe("stop() with a stub neighbor holding the response", { timeout: 15_000 }, () => {
  it("aborts after shutdownTimeoutMs: exit 2, row pending, attemptCount and nextAttemptAt unchanged, no ledger entry, one request", async () => {
    const fx = await fixture({ shutdownTimeoutMs: 300 });
    const stub = await stubNeighbor({ hang: true });
    const messageId = fakeMessageId(1301);
    const { app, fs } = await make(fx, { neighborUrl: stub.url, newMessageId: () => messageId });
    await startOk(app);
    await postMessage(app, messageId);
    const before = liveRow(app, messageId);
    await stub.waitForRequests(1);
    expect(liveRow(app, messageId).state).toBe("in_flight");

    const drainBudgets: number[] = [];
    const realDrain = app.sender.drain.bind(app.sender);
    vi.spyOn(app.sender, "drain").mockImplementation((ms) => {
      drainBudgets.push(ms);
      return realDrain(ms);
    });

    const recoverBeforeStop = fs.callCount("recoverInFlight"); // startup recovery made its own call
    const results = await Promise.all([app.stop(), app.stop()]);

    expect(results).toEqual([2, 2]);
    expect(app.lastShutdownResult()).toEqual({ exitCode: 2, causes: ["forced_abort"] });
    // The coordinator gave drain the whole remaining budget (the injected clock does not move).
    expect(drainBudgets).toEqual([300]);
    const after = snapshot(fx, messageId);
    expect(after.row).toEqual({ ...before, state: "pending" });
    expect(after.row?.attemptCount).toBe(0);
    expect(after.row?.nextAttemptAt).toBe(before.nextAttemptAt);
    expect(app.ledger.entries()).toHaveLength(0);
    expect(stub.requestCount()).toBe(1);
    expect(fs.callCount("close")).toBe(1);
    expect(fs.callCount("recoverInFlight") - recoverBeforeStop).toBe(1); // the final guarded recovery, nothing to recover
    expect(fx.logger.at("error").every((r) => r.message === "shutdown cause recorded")).toBe(true);
    expectNoLeaks(fx, app);
  });
});

describe("clean stop()", { timeout: 15_000 }, () => {
  it("exits 0, leaves no row in_flight, and runs stopScheduling, Fastify close, drain, finalize, storage close in order", async () => {
    const fx = await fixture({ shutdownTimeoutMs: 2000 });
    const messageId = fakeMessageId(1302);
    const stub = await stubNeighbor(validResponse(messageId));
    const { app, fs } = await make(fx, { neighborUrl: stub.url, newMessageId: () => messageId });

    const events: string[] = [];
    const drainBudgets: number[] = [];
    const sender = app.sender;
    const realStop = sender.stopScheduling.bind(sender);
    const realDrain = sender.drain.bind(sender);
    const realFinalize = sender.finalizeSettlement.bind(sender);
    // finalizeSettlement stops scheduling again by design (sender-loop.ts), which is not a coordinator step.
    let insideFinalize = false;
    vi.spyOn(sender, "stopScheduling").mockImplementation(() => {
      if (!insideFinalize) events.push("stopScheduling");
      realStop();
    });
    vi.spyOn(sender, "drain").mockImplementation((ms) => {
      events.push("drain");
      drainBudgets.push(ms);
      return realDrain(ms);
    });
    vi.spyOn(sender, "finalizeSettlement").mockImplementation(() => {
      events.push("finalizeSettlement");
      insideFinalize = true;
      try {
        return realFinalize();
      } finally {
        insideFinalize = false;
      }
    });
    app.fastify.addHook("onClose", async () => {
      events.push("fastify.close");
    });
    fs.onCall("close", 1, () => events.push("storage.close"));

    await startOk(app);
    await postMessage(app, messageId);
    await vi.waitFor(() => expect(liveRow(app, messageId).state).toBe("done"), { timeout: 5000 });

    expect(await app.stop()).toBe(0);

    expect(app.lastShutdownResult()).toEqual({ exitCode: 0, causes: [] });
    expect(events).toEqual(["stopScheduling", "fastify.close", "drain", "finalizeSettlement", "storage.close"]);
    expect(drainBudgets).toHaveLength(1);
    expect(drainBudgets[0]).toBeLessThanOrEqual(2000);
    const after = snapshot(fx, messageId);
    expect(after.row?.state).toBe("done");
    expect(after.states).not.toContain("in_flight");
    expect(after.receipts).toHaveLength(1);
    expect(after.historyLength).toBe(1);
    expect(stub.requestCount()).toBe(1);
    expect(fs.callCount("close")).toBe(1);
    expect(app.sender.isActive()).toBe(false);
    expect(app.fastify.server.listening).toBe(false);
    expectNoLeaks(fx, app);
  });
});

describe("a protected entry that cannot settle at shutdown", { timeout: 15_000 }, () => {
  it.each<[string, "appendForwardingHistory" | "updateOutgoingState"]>([
    ["History_Persistence keeps failing (crash after Receipt_Persistence)", "appendForwardingHistory"],
    ["State_Update keeps failing (crash after History_Persistence)", "updateOutgoingState"],
  ])("%s: exit 2, recoverInFlight 0, row in_flight; the next start settles it with zero transport requests", async (_name, failing) => {
    const fx = await fixture({ shutdownTimeoutMs: 1000 });
    const messageId = fakeMessageId(failing === "appendForwardingHistory" ? 1303 : 1304);
    const stub = await stubNeighbor(validResponse(messageId));
    const first = await make(fx, { neighborUrl: stub.url, newMessageId: () => messageId });
    if (failing === "appendForwardingHistory") {
      first.fs.fail(failing, { always: true });
    } else {
      // Call 1 is the in_flight transition before the send; every later call fails.
      first.fs.onCall(failing, 2, () => first.fs.fail(failing, { always: true }));
    }
    await startOk(first.app);
    await postMessage(first.app, messageId);
    await stub.waitForRequests(1);
    await vi.waitFor(() => expect(first.app.ledger.isProtected(messageId)).toBe(true), { timeout: 5000 });
    await vi.waitFor(() => expect(first.fs.callCount(failing)).toBeGreaterThanOrEqual(failing === "appendForwardingHistory" ? 1 : 2), {
      timeout: 5000,
    });

    // Startup recovery (empty database, no protected entry) legitimately called recoverInFlight once. From here
    // on, with a protected entry in the ledger, no pass and no shutdown step may call it again.
    const recoverBeforeStop = first.fs.callCount("recoverInFlight");
    expect(await first.app.stop()).toBe(2);

    const result = first.app.lastShutdownResult();
    expect(result?.exitCode).toBe(2);
    expect(result?.causes).toContain("unsettled_entries");
    expect(first.fs.callCount("recoverInFlight") - recoverBeforeStop).toBe(0);
    expect(first.fs.callCount("close")).toBe(1);
    expect(first.app.ledger.isProtected(messageId)).toBe(true);
    const left = snapshot(fx, messageId);
    expect(left.row?.state).toBe("in_flight");
    expect(left.receipts).toHaveLength(1);
    expect(left.historyLength).toBe(failing === "appendForwardingHistory" ? 0 : 1);
    expect(stub.requestCount()).toBe(1);

    // A following createApp and start on the same database file, with the failure gone.
    const stub2 = await stubNeighbor();
    const second = await make(fx, { neighborUrl: stub2.url, pollIntervalMs: 3_600_000 });
    expect(second.app.ledger.entries()).toHaveLength(0); // a new process starts with an empty ledger
    await startOk(second.app);

    expect(liveRow(second.app, messageId).state).toBe("done");
    expect(unwrap(second.app.storage.getForwardingHistory(messageId), "history")).toHaveLength(1);
    expect(unwrap(second.app.storage.getDeliveryReceipts(messageId), "receipts")).toEqual(left.receipts);
    expect(second.app.ledger.hasProtected()).toBe(false);
    await second.app.sender.runPass(); // even an explicit pass sends nothing for it
    expect(stub2.requestCount()).toBe(0);
    expect(stub.requestCount()).toBe(1);

    expect(await second.app.stop()).toBe(0);
    expect(second.app.lastShutdownResult()).toEqual({ exitCode: 0, causes: [] });
    expect(snapshot(fx, messageId).row?.state).toBe("done");
    expectNoLeaks(fx, first.app, second.app);
  });
});

describe("an unprotected row left in_flight by shutdown", { timeout: 15_000 }, () => {
  it("is reset by the next start's guarded recovery and then sent once", async () => {
    const fx = await fixture({ shutdownTimeoutMs: 300 });
    const messageId = fakeMessageId(1305);
    const stub = await stubNeighbor({ hang: true });
    const first = await make(fx, { neighborUrl: stub.url, newMessageId: () => messageId });
    await startOk(first.app);
    await postMessage(first.app, messageId);
    await stub.waitForRequests(1);
    expect(liveRow(first.app, messageId).state).toBe("in_flight");
    // The targeted restore after the abort fails, and so does the final step's recoverInFlight.
    first.fs.fail("updateOutgoingState", { always: true });
    first.fs.fail("recoverInFlight", { always: true });

    expect(await first.app.stop()).toBe(2);

    expect(first.app.lastShutdownResult()?.causes).toContain("forced_abort");
    expect(first.fs.callCount("close")).toBe(1);
    const left = snapshot(fx, messageId);
    expect(left.row).toMatchObject({ state: "in_flight", attemptCount: 0 });
    expect(left.receipts).toHaveLength(0);
    expect(stub.requestCount()).toBe(1);

    // The next start: guarded recovery resets the row, then the sender sends it once.
    const stub2 = await stubNeighbor(validResponse(messageId));
    const second = await make(fx, { neighborUrl: stub2.url });
    await startOk(second.app);
    await vi.waitFor(() => expect(liveRow(second.app, messageId).state).toBe("done"), { timeout: 5000 });

    const order = second.fs.methodOrder();
    expect(second.fs.callCount("recoverInFlight")).toBe(1);
    expect(order.indexOf("recoverInFlight")).toBeLessThan(order.indexOf("updateOutgoingState"));
    expect(
      fx.logger.records.some((r) => r.message === "guarded recovery reset in_flight rows" && r.fields["recovered"] === 1),
    ).toBe(true);
    expect(stub2.requestCount()).toBe(1);
    expect(stub.requestCount()).toBe(1);

    expect(await second.app.stop()).toBe(0);
    expect(snapshot(fx, messageId).states).toEqual(["done"]);
    expectNoLeaks(fx, first.app, second.app);
  });
});
