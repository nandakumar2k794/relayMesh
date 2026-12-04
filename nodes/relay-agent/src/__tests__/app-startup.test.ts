import { existsSync } from "node:fs";
import { readFile } from "node:fs/promises";
import net, { type AddressInfo } from "node:net";
import { basename } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { openStorage, type Bundle, type NodeId, type StorageError } from "@relaymesh/core";
import { createApp, type App, type AppDeps } from "../app.js";
import type { AgentConfig } from "../config.js";
import { runCli } from "../index.js";
import type { TransportResult, sendBundle } from "../transport.js";
import { fakeNodeId, makeBundle, makeReceipt } from "./helpers/bundles.js";
import { createFailingStorage, type FailingStorage } from "./helpers/failing-storage.js";
import { createManualClock } from "./helpers/manual-clock.js";
import { createRecordingLogger } from "./helpers/recording-logger.js";
import { createTempDir, createTempIdentity, type TempDir, type TempIdentity } from "./helpers/temp.js";

// Task 13.4: startup sequence tests (Requirements 1.5, 1.6, 1.7, 1.9, 6.4, 10.30, 10.31, 10.32, 16.8, 16.9).
//
// Already covered elsewhere and NOT repeated here:
// - app.test.ts "runs recovery before listening and starts the sender only after listen resolved"
//   (listOutgoing, getDeliveryReceipts, recoverInFlight, listen, sender.start with a real unprotected row),
//   "listOutgoing failure ...", "getDeliveryReceipts failure ...", "recoverInFlight failure ...",
//   "port already in use ..." (App.start level), and the createApp identity/storage/neighbor error tests.
// - recovery-startup.test.ts: runStartupRecovery order and Recovery_Deferred at the module level.
// - cli.test.ts "real createApp": missing key file and neighbor equal to the local id (note: its path checks use
//   the raw path, which on Windows never matches the JSON-escaped path in a log line; the checks below also
//   test the escaped form and the unique temp directory name).
// This file adds: the full order including reconstruction and settlement retry through the real App, the
// deferred-recovery path through the real App, and every startup failure through the CLI path (exit code 1).

const PEER: NodeId = fakeNodeId(2);
const HOST = "127.0.0.1";
const SECRET_CAUSE = "SECRET-CAUSE-MARKER";
const SECRET_REASON = "SECRET-REASON-MARKER";
const SECRET_PAYLOAD = "SECRET-PAYLOAD-MARKER";

interface Fixture {
  dir: TempDir;
  id: TempIdentity;
  seed: string;
  config: AgentConfig;
  logger: ReturnType<typeof createRecordingLogger>;
  clock: ReturnType<typeof createManualClock>;
  transportCalls: Bundle[];
  fs: FailingStorage | undefined;
}

const apps: App[] = [];
const servers: net.Server[] = [];
const dirs: TempDir[] = [];

afterEach(async () => {
  vi.restoreAllMocks();
  for (const app of apps.splice(0)) await app.stop();
  for (const server of servers.splice(0)) await new Promise<void>((resolve) => server.close(() => resolve()));
  for (const dir of dirs.splice(0)) await dir.cleanup();
});

async function fixture(configOverrides: Partial<AgentConfig> = {}): Promise<Fixture> {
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
      sendTimeoutMs: 1000,
      pollIntervalMs: 3_600_000,
      backoffBaseMs: 1000,
      backoffMaxMs: 60_000,
      maxAttempts: 8,
      shutdownTimeoutMs: 1000,
      ...configOverrides,
    },
    logger: createRecordingLogger(),
    clock: createManualClock(Date.now() + 60_000),
    transportCalls: [],
    fs: undefined,
  };
}

function fakeTransport(fx: Fixture): typeof sendBundle {
  return async (bundle, _url, neighborNodeId): Promise<TransportResult> => {
    fx.transportCalls.push(bundle);
    return { ok: true, receipt: makeReceipt({ messageId: bundle.messageId, issuingNodeId: neighborNodeId }), duplicate: false };
  };
}

function wrapOpen(fx: Fixture, prepare?: (fs: FailingStorage) => void): typeof openStorage {
  return (opts) => {
    const opened = openStorage(opts);
    if (!opened.ok) return opened;
    fx.fs = createFailingStorage(opened.value);
    prepare?.(fx.fs);
    return { ok: true, value: fx.fs.storage };
  };
}

async function make(fx: Fixture, prepare?: (fs: FailingStorage) => void): Promise<App> {
  const created = await createApp(fx.config, {
    clock: fx.clock.now,
    logger: fx.logger,
    transport: fakeTransport(fx),
    openStorage: wrapOpen(fx, prepare),
    host: HOST,
  });
  if (!created.ok) throw new Error(`createApp failed: ${created.error}`);
  apps.push(created.app);
  return created.app;
}

function unwrap<T>(result: { ok: true; value: T } | { ok: false; error: StorageError }, what: string): T {
  if (!result.ok) throw new Error(`${what} failed: ${result.error.kind}`);
  return result.value;
}

/** An outgoing row already `in_flight`, as a crash would leave it. */
function seedInFlight(app: App, fx: Fixture): Bundle {
  const bundle = makeBundle({ originNodeId: app.localNodeId, destinationNodeId: PEER, createdAt: fx.clock.now() });
  unwrap(app.storage.enqueueOutgoing(bundle, PEER), "enqueueOutgoing");
  unwrap(app.storage.updateOutgoingState(bundle.messageId, { state: "in_flight" }), "updateOutgoingState");
  return bundle;
}

function seedProtected(app: App, fx: Fixture): Bundle {
  const bundle = seedInFlight(app, fx);
  unwrap(app.storage.appendDeliveryReceipt(makeReceipt({ messageId: bundle.messageId, issuingNodeId: PEER })), "appendDeliveryReceipt");
  return bundle;
}

function rowState(app: App, bundle: Bundle): string | undefined {
  return unwrap(app.storage.listOutgoing(), "listOutgoing").find((r) => r.messageId === bundle.messageId)?.state;
}

/** Rows of the database file, read through a fresh handle (the agent's own handle may be closed). */
function persistedStates(fx: Fixture): string[] {
  const reopened = unwrap(openStorage({ path: fx.config.dbPath, localNodeId: fx.id.identity.nodeId }), "reopen");
  try {
    return unwrap(reopened.listOutgoing(), "listOutgoing").map((r) => r.state);
  } finally {
    reopened.close();
  }
}

/** Seeds `count` `in_flight` rows into the database file before the agent opens it. */
function seedDatabase(fx: Fixture, count: number): void {
  const opened = unwrap(openStorage({ path: fx.config.dbPath, localNodeId: fx.id.identity.nodeId }), "open");
  try {
    unwrap(opened.upsertNeighbor({ nodeId: PEER }), "upsertNeighbor");
    for (let i = 0; i < count; i++) {
      const bundle = makeBundle({ originNodeId: fx.id.identity.nodeId, destinationNodeId: PEER, createdAt: fx.clock.now() });
      unwrap(opened.enqueueOutgoing(bundle, PEER), "enqueueOutgoing");
      unwrap(opened.updateOutgoingState(bundle.messageId, { state: "in_flight" }), "updateOutgoingState");
    }
  } finally {
    opened.close();
  }
}

/**
 * Strings that must never appear in output. A Windows path appears in a JSON log line with doubled backslashes,
 * so the escaped form is checked too, together with the unique temp directory name and the private key seed.
 */
function sensitive(fx: Fixture): string[] {
  const escaped = (value: string): string => JSON.stringify(value).slice(1, -1);
  return [
    fx.config.keyFilePath,
    escaped(fx.config.keyFilePath),
    fx.config.dbPath,
    escaped(fx.config.dbPath),
    basename(fx.dir.path),
    fx.seed,
    SECRET_CAUSE,
    SECRET_REASON,
    SECRET_PAYLOAD,
  ];
}

function expectNoLeaks(text: string, fx: Fixture): void {
  for (const secret of sensitive(fx)) expect(text, `output must not contain ${secret.slice(0, 24)}`).not.toContain(secret);
}

describe("startup order through the real App (Requirement 10.31)", { timeout: 15_000 }, () => {
  it("scans, reconstructs, retries settlement, then recoverInFlight, then listen, then sender.start", async () => {
    const fx = await fixture();
    const app = await make(fx);
    const protectedRow = seedProtected(app, fx);
    const bare = seedInFlight(app, fx);
    const fs = fx.fs as FailingStorage;
    fs.resetCounts();

    const markers: Array<{ name: string; at: number }> = [];
    const mark = (name: string): void => {
      markers.push({ name, at: fs.log.length });
    };
    let protectedAtRetry = false;
    let listeningAtSenderStart: boolean | undefined;
    const realRetry = app.sender.retrySettlement.bind(app.sender);
    vi.spyOn(app.sender, "retrySettlement").mockImplementation(() => {
      protectedAtRetry = app.ledger.hasProtected();
      mark("retrySettlement");
      realRetry();
    });
    vi.spyOn(app.sender, "start").mockImplementation(() => {
      listeningAtSenderStart = app.fastify.server.listening;
      mark("sender.start");
    });
    app.fastify.addHook("onListen", async () => {
      mark("listen");
    });

    expect(await app.start()).toEqual({ ok: true });

    const order = fs.methodOrder();
    expect(markers.map((m) => m.name)).toEqual(["retrySettlement", "listen", "sender.start"]);
    const [retry, listen, senderStart] = markers as [(typeof markers)[number], (typeof markers)[number], (typeof markers)[number]];

    // 1. The scan: listOutgoing, then getDeliveryReceipts for each of the two in_flight rows.
    expect(order.slice(0, retry.at)).toEqual(["listOutgoing", "getDeliveryReceipts", "getDeliveryReceipts"]);
    // 2. Reconstruction happened (the ledger holds the protected entry) before the settlement retry started.
    expect(protectedAtRetry).toBe(true);
    // 3. Settlement retry (history, then state), then the guard's own scan, then recoverInFlight last.
    const betweenRetryAndListen = order.slice(retry.at, listen.at);
    expect(betweenRetryAndListen.slice(0, 2)).toEqual(["appendForwardingHistory", "updateOutgoingState"]);
    expect(betweenRetryAndListen.indexOf("listOutgoing")).toBeGreaterThan(1);
    expect(betweenRetryAndListen.at(-1)).toBe("recoverInFlight");
    expect(order.filter((m) => m === "recoverInFlight")).toHaveLength(1);
    // 4. listen follows recoverInFlight directly; the sender starts after listen resolved with nothing in between.
    expect(order[listen.at - 1]).toBe("recoverInFlight");
    expect(senderStart.at).toBe(listen.at);
    expect(listeningAtSenderStart).toBe(true);

    expect(rowState(app, protectedRow)).toBe("done");
    expect(rowState(app, bare)).toBe("pending");
    expect(fx.transportCalls).toHaveLength(0);
  });
});

describe("deferred recovery through the real App (Requirement 10.30)", { timeout: 15_000 }, () => {
  it("a protected entry that cannot settle skips recoverInFlight, keeps both rows in_flight and still listens and starts the sender", async () => {
    const fx = await fixture();
    const app = await make(fx);
    const protectedRow = seedProtected(app, fx);
    const bare = seedInFlight(app, fx);
    const fs = fx.fs as FailingStorage;
    fs.fail("updateOutgoingState", { always: true });
    fs.resetCounts();

    const events: string[] = [];
    vi.spyOn(app.sender, "start").mockImplementation(() => {
      events.push(`sender.start listening=${app.fastify.server.listening}`);
    });
    app.fastify.addHook("onListen", async () => {
      events.push("listen");
    });

    expect(await app.start()).toEqual({ ok: true });

    expect(fs.callCount("recoverInFlight")).toBe(0);
    expect(events).toEqual(["listen", "sender.start listening=true"]);
    expect(app.sender.isRecoveryDeferred()).toBe(true);
    expect(app.ledger.isProtected(protectedRow.messageId)).toBe(true);
    expect(rowState(app, protectedRow)).toBe("in_flight");
    expect(rowState(app, bare)).toBe("in_flight");
    const started = fx.logger.at("info").find((r) => r.message === "agent started");
    expect(started?.fields.recoveryDeferred).toBe(true);
    expect(fx.transportCalls).toHaveLength(0);
  });
});

describe("startup failures through the CLI path (exit code 1)", { timeout: 15_000 }, () => {
  interface CliRun {
    exits: number[];
    out: string[];
    err: string[];
    app: App | undefined;
    /** The unwind events recorded by `onCreated` hooks, in order. */
    events: string[];
    output(): string;
  }

  interface CliOptions {
    /** Port in the argv. Default 1 (parseConfig rejects 0); the real createApp is then given port 0. */
    port?: number;
    deps?: Partial<AppDeps>;
    prepare?: (fs: FailingStorage) => void;
    onCreated?: (app: App, run: CliRun) => void;
    extraArgv?: string[];
  }

  async function runAgentCli(fx: Fixture, options: CliOptions = {}): Promise<CliRun> {
    const run: CliRun = {
      exits: [],
      out: [],
      err: [],
      app: undefined,
      events: [],
      output: () => [...run.out, ...run.err].join("\n"),
    };
    const port = options.port ?? 1;
    await runCli({
      argv: [
        "--port", String(port),
        "--db", fx.config.dbPath,
        "--key", fx.config.keyFilePath,
        "--neighbor", `${PEER}=http://peer.invalid`,
        ...(options.extraArgv ?? []),
      ],
      env: {},
      onSignal: () => undefined,
      exit: (code) => {
        run.exits.push(code);
      },
      stdout: (line) => run.out.push(line),
      stderr: (line) => run.err.push(line),
      createApp: async (config, deps) => {
        const result = await createApp(
          { ...config, port: options.port ?? 0 },
          {
            ...deps,
            clock: fx.clock.now,
            transport: fakeTransport(fx),
            openStorage: wrapOpen(fx, options.prepare),
            host: HOST,
            ...options.deps,
          },
        );
        if (result.ok) {
          apps.push(result.app);
          run.app = result.app;
          options.onCreated?.(result.app, run);
        }
        return result;
      },
    });
    return run;
  }

  const secretIo: StorageError = { kind: "io", path: "SECRET-PATH-PLACEHOLDER", cause: SECRET_CAUSE };

  it.each<[string, number, (fs: FailingStorage) => void, string, number]>([
    ["listOutgoing fails", 1, (fs) => fs.fail("listOutgoing", { always: true, error: secretIo }), "startup_recovery: listOutgoing: io", 0],
    [
      "getDeliveryReceipts fails for the second of two rows",
      2,
      (fs) => fs.fail("getDeliveryReceipts", { calls: [2], error: secretIo }),
      "startup_recovery: getDeliveryReceipts: io",
      0,
    ],
    ["recoverInFlight fails", 1, (fs) => fs.fail("recoverInFlight", { always: true, error: secretIo }), "startup_recovery: recoverInFlight: io", 1],
  ])("%s: exit 1, storage closed, nothing listening, no transport call, rows untouched", async (_name, rows, inject, error, recoverCalls) => {
    const fx = await fixture();
    seedDatabase(fx, rows);
    const run = await runAgentCli(fx, {
      prepare: inject,
      onCreated: (app) => {
        vi.spyOn(app.sender, "start");
        vi.spyOn(app.sender, "runPass");
      },
    });

    expect(run.exits).toEqual([1]);
    expect(run.err.join("\n")).toContain(error);
    const app = run.app as App;
    const fs = fx.fs as FailingStorage;
    // The only recoverInFlight call that may exist is the one that returned the injected error (Requirement 16.9).
    expect(fs.callCount("recoverInFlight")).toBe(recoverCalls);
    expect(fs.callCount("close")).toBe(1);
    expect(app.fastify.server.listening).toBe(false);
    expect(app.port()).toBeUndefined();
    expect(app.sender.start).not.toHaveBeenCalled();
    expect(app.sender.runPass).not.toHaveBeenCalled();
    expect(fx.transportCalls).toHaveLength(0);
    expect(persistedStates(fx)).toEqual(Array<string>(rows).fill("in_flight"));
    expectNoLeaks(run.output(), fx);
  });

  it("port already in use: exit 1 with the listen code, no sender pass, no transport call, Fastify closed before storage", async () => {
    const blocker = net.createServer();
    servers.push(blocker);
    let connections = 0;
    blocker.on("connection", () => {
      connections += 1;
    });
    await new Promise<void>((resolve) => blocker.listen(0, HOST, resolve));
    const fx = await fixture();
    seedDatabase(fx, 1);

    const run = await runAgentCli(fx, {
      port: (blocker.address() as AddressInfo).port,
      onCreated: (app, r) => {
        (fx.fs as FailingStorage).onCall("close", 1, () => r.events.push("storage.close"));
        app.fastify.addHook("onClose", async () => {
          r.events.push("fastify.close");
        });
        vi.spyOn(app.sender, "start");
        vi.spyOn(app.sender, "runPass");
      },
    });

    expect(run.exits).toEqual([1]);
    expect(run.err.join("\n")).toContain("listen: EADDRINUSE");
    const app = run.app as App;
    expect(app.sender.start).not.toHaveBeenCalled();
    expect(app.sender.runPass).not.toHaveBeenCalled();
    expect(app.sender.isActive()).toBe(false);
    expect(fx.transportCalls).toHaveLength(0);
    expect(connections).toBe(0);
    expect(run.events).toEqual(["fastify.close", "storage.close"]);
    // Recovery ran before listen and committed: the unprotected row is pending again, never sent.
    expect(persistedStates(fx)).toEqual(["pending"]);
    expectNoLeaks(run.output(), fx);
  });

  describe("configuration, identity and storage errors", () => {
    type LoadResult = Awaited<ReturnType<NonNullable<AppDeps["loadIdentity"]>>>;
    // Each error carries the real key file path, as the real loader's errors do.
    it.each<[string, (path: string) => LoadResult]>([
      ["not_found", (path) => ({ ok: false, error: { kind: "not_found", path } })],
      ["invalid_key_file", (path) => ({ ok: false, error: { kind: "invalid_key_file", path, reason: SECRET_REASON } })],
      ["key_mismatch", (path) => ({ ok: false, error: { kind: "key_mismatch", path } })],
      ["io", (path) => ({ ok: false, error: { kind: "io", path, cause: SECRET_CAUSE } })],
    ])("loadIdentity error %s: exit 1, only the kind is printed, storage never opened", async (kind, makeError) => {
      const fx = await fixture();
      const run = await runAgentCli(fx, { deps: { loadIdentity: async (path) => makeError(path) } });

      expect(run.exits).toEqual([1]);
      expect(run.app).toBeUndefined();
      expect(run.err.join("\n")).toContain(`identity: ${kind}`);
      expect(existsSync(fx.config.dbPath)).toBe(false);
      expectNoLeaks(run.output(), fx);
    });

    it.each<[StorageError]>([
      [{ kind: "io", path: "<DB>", cause: SECRET_CAUSE }],
      [{ kind: "migration", failedVersion: 3, cause: SECRET_CAUSE }],
      [{ kind: "version_too_new", foundVersion: 99, knownVersion: 1 }],
      [{ kind: "node_id_mismatch", expected: fakeNodeId(5), actual: fakeNodeId(6) }],
    ])("openStorage error %j: exit 1, only the kind is printed, never the database path", async (storageError) => {
      const fx = await fixture();
      const error: StorageError = storageError.kind === "io" ? { ...storageError, path: fx.config.dbPath } : storageError;
      const run = await runAgentCli(fx, { deps: { openStorage: () => ({ ok: false, error }) } });

      expect(run.exits).toEqual([1]);
      expect(run.app).toBeUndefined();
      expect(run.err.join("\n")).toContain(`storage: ${error.kind}`);
      expectNoLeaks(run.output(), fx);
      expect(run.output()).not.toContain(fakeNodeId(5));
      expect(run.output()).not.toContain(fakeNodeId(6));
    });

    it("a neighbor equal to the local node id: exit 1, storage never opened, nothing sensitive printed", async () => {
      const fx = await fixture();
      const run = await runAgentCli(fx, { extraArgv: ["--neighbor", `${fx.id.identity.nodeId}=http://self.invalid`] });

      expect(run.exits).toEqual([1]);
      expect(run.app).toBeUndefined();
      expect(run.err.join("\n")).toContain("config: neighbors contains the local node id");
      expect(existsSync(fx.config.dbPath)).toBe(false);
      expectNoLeaks(run.output(), fx);
    });
  });
});

describe("responses and logs of a running agent leak nothing sensitive", { timeout: 15_000 }, () => {
  it("GET /status, a 500 storage_error from POST /messages, a 500 from GET /status and every log line", async () => {
    const fx = await fixture();
    const app = await make(fx);
    expect(await app.start()).toEqual({ ok: true });
    const base = `http://${HOST}:${app.port()}`;
    const fs = fx.fs as FailingStorage;
    const secretIo: StorageError = { kind: "io", path: fx.config.dbPath, cause: SECRET_CAUSE };
    const post = (): Promise<Response> =>
      fetch(`${base}/messages`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ destinationNodeId: PEER, payload: { text: SECRET_PAYLOAD } }),
      });

    const created = await post();
    expect(created.status).toBe(201);
    const okStatus = await fetch(`${base}/status`);
    expect(okStatus.status).toBe(200);
    const okStatusText = await okStatus.text();
    expect(okStatusText).toContain(fx.id.identity.nodeId);

    fs.fail("enqueueOutgoing", { always: true, error: secretIo });
    const failedPost = await post();
    expect(failedPost.status).toBe(500);
    const failedPostText = await failedPost.text();
    expect(JSON.parse(failedPostText)).toMatchObject({ error: { code: "storage_error" } });

    fs.fail("listOutgoing", { always: true, error: secretIo });
    const failedStatus = await fetch(`${base}/status`);
    expect(failedStatus.status).toBe(500);
    const failedStatusText = await failedStatus.text();

    await app.stop();

    for (const text of [okStatusText, failedPostText, failedStatusText, fx.logger.serialized()]) expectNoLeaks(text, fx);
  });
});
