import { mkdir, readFile, writeFile } from "node:fs/promises";
import { existsSync } from "node:fs";
import net, { type AddressInfo } from "node:net";
import { afterEach, describe, expect, it, vi } from "vitest";
import { openStorage, type Bundle, type NodeId, type StorageError } from "@relaymesh/core";
import { createApp, type App, type AppDeps } from "../app.js";
import type { AgentConfig } from "../config.js";
import type { TransportResult, sendBundle } from "../transport.js";
import { fakeNodeId, makeBundle, makeReceipt } from "./helpers/bundles.js";
import { createFailingStorage, type FailingStorage } from "./helpers/failing-storage.js";
import { createManualClock } from "./helpers/manual-clock.js";
import { createRecordingLogger } from "./helpers/recording-logger.js";
import { createTempDir, createTempIdentity, type TempDir, type TempIdentity } from "./helpers/temp.js";

// Task 13.2: composition root. createApp + start() + stop(), with real temp-file SQLite, a real generated
// identity, a fake transport, a manual clock, a recording logger and an ephemeral port.

const PEER: NodeId = fakeNodeId(2);
const HOST = "127.0.0.1";

interface Fixture {
  dir: TempDir;
  id: TempIdentity;
  config: AgentConfig;
  logger: ReturnType<typeof createRecordingLogger>;
  clock: ReturnType<typeof createManualClock>;
  /** Every call the Sender_Loop made to the fake transport. */
  transportCalls: Bundle[];
  /** The failing-storage wrapper around the storage opened by the last `createApp`. */
  fs: FailingStorage | undefined;
}

const apps: App[] = [];
const servers: net.Server[] = [];
const dirs: TempDir[] = [];

afterEach(async () => {
  for (const app of apps.splice(0)) await app.stop();
  for (const server of servers.splice(0)) await new Promise<void>((resolve) => server.close(() => resolve()));
  for (const dir of dirs.splice(0)) await dir.cleanup();
});

async function fixture(configOverrides: Partial<AgentConfig> = {}): Promise<Fixture> {
  const dir = await createTempDir();
  dirs.push(dir);
  const id = await createTempIdentity(dir);
  return {
    dir,
    id,
    config: {
      port: 0,
      dbPath: dir.file("node.db"),
      keyFilePath: id.keyFilePath,
      neighbors: [{ nodeId: PEER, url: "http://peer.invalid" }],
      sendTimeoutMs: 1000,
      pollIntervalMs: 10,
      backoffBaseMs: 1000,
      backoffMaxMs: 60_000,
      maxAttempts: 8,
      shutdownTimeoutMs: 1000,
      ...configOverrides,
    },
    logger: createRecordingLogger(),
    // Core stamps next_attempt_at with the wall clock, so the manual clock starts just after it.
    clock: createManualClock(Date.now() + 60_000),
    transportCalls: [],
    fs: undefined,
  };
}

interface MakeOptions {
  deps?: Partial<AppDeps>;
  /** Runs right after storage is opened and wrapped, before `createApp` continues. */
  prepare?: (fs: FailingStorage) => void;
}

async function make(fx: Fixture, options: MakeOptions = {}): Promise<App> {
  const transport: typeof sendBundle = async (bundle, _url, neighborNodeId): Promise<TransportResult> => {
    fx.transportCalls.push(bundle);
    return { ok: true, receipt: makeReceipt({ messageId: bundle.messageId, issuingNodeId: neighborNodeId }), duplicate: false };
  };
  const wrappedOpen: typeof openStorage = (opts) => {
    const opened = openStorage(opts);
    if (!opened.ok) return opened;
    fx.fs = createFailingStorage(opened.value);
    options.prepare?.(fx.fs);
    return { ok: true, value: fx.fs.storage };
  };
  const created = await createApp(fx.config, {
    clock: fx.clock.now,
    logger: fx.logger,
    transport,
    openStorage: wrappedOpen,
    host: HOST,
    ...options.deps,
  });
  if (!created.ok) throw new Error(`createApp failed: ${created.error}`);
  apps.push(created.app);
  return created.app;
}

function unwrap<T>(result: { ok: true; value: T } | { ok: false; error: StorageError }, what: string): T {
  if (!result.ok) throw new Error(`${what} failed: ${result.error.kind}`);
  return result.value;
}

/** An outgoing row already in state `in_flight`, as a crash would leave it. */
function seedInFlight(app: App, fx: Fixture): Bundle {
  const bundle = makeBundle({ originNodeId: app.localNodeId, destinationNodeId: PEER, createdAt: fx.clock.now() });
  unwrap(app.storage.enqueueOutgoing(bundle, PEER), "enqueueOutgoing");
  unwrap(app.storage.updateOutgoingState(bundle.messageId, { state: "in_flight" }), "updateOutgoingState");
  return bundle;
}

function rowState(app: App, bundle: Bundle): string | undefined {
  return unwrap(app.storage.listOutgoing(), "listOutgoing").find((r) => r.messageId === bundle.messageId)?.state;
}

describe("createApp", { timeout: 15_000 }, () => {
  it("builds an agent without listening, sending or starting the sender", async () => {
    const fx = await fixture();
    const app = await make(fx);

    expect(app.localNodeId).toBe(fx.id.identity.nodeId);
    expect(app.port()).toBeUndefined();
    expect(app.fastify.server.listening).toBe(false);
    expect(app.sender.isActive()).toBe(false);
    expect(fx.transportCalls).toHaveLength(0);
    // Only the neighbor NodeId is persisted.
    const neighbors = unwrap(app.storage.listNeighbors(), "listNeighbors");
    expect(neighbors.map((n) => n.nodeId)).toEqual([PEER]);
    expect(JSON.stringify(neighbors)).not.toContain("peer.invalid");
  });

  it("reports only the kind when the key file is missing, and never opens storage", async () => {
    const fx = await fixture();
    fx.config.keyFilePath = fx.dir.file("missing", "secret-dir", "node.key.json");
    const created = await createApp(fx.config, { clock: fx.clock.now, logger: fx.logger, host: HOST });

    expect(created).toEqual({ ok: false, error: "identity: not_found" });
    expect(fx.logger.contains("secret-dir")).toBe(false);
    expect(existsSync(fx.config.dbPath)).toBe(false);
  });

  it("reports only the kind for an invalid key file, without its path or contents", async () => {
    const fx = await fixture();
    const badPath = fx.dir.file("bad-secret-name.key.json");
    await writeFile(badPath, "SECRET-FILE-CONTENT-MARKER", "utf8");
    fx.config.keyFilePath = badPath;
    const created = await createApp(fx.config, { clock: fx.clock.now, logger: fx.logger, host: HOST });

    expect(created).toEqual({ ok: false, error: "identity: invalid_key_file" });
    expect(fx.logger.contains("bad-secret-name")).toBe(false);
    expect(fx.logger.contains("SECRET-FILE-CONTENT-MARKER")).toBe(false);
    expect(existsSync(fx.config.dbPath)).toBe(false);
  });

  it("reports only the kind for an unreadable key file path (io)", async () => {
    const fx = await fixture();
    const dirAsFile = fx.dir.file("io-secret-name");
    await mkdir(dirAsFile);
    fx.config.keyFilePath = dirAsFile;
    const created = await createApp(fx.config, { clock: fx.clock.now, logger: fx.logger, host: HOST });

    expect(created).toEqual({ ok: false, error: "identity: io" });
    expect(fx.logger.contains("io-secret-name")).toBe(false);
  });

  it("rejects a neighbor equal to the local node id before opening storage", async () => {
    const fx = await fixture();
    fx.config.neighbors = [{ nodeId: fx.id.identity.nodeId, url: "http://self.invalid" }];
    const created = await createApp(fx.config, { clock: fx.clock.now, logger: fx.logger, host: HOST });

    expect(created).toEqual({ ok: false, error: "config: neighbors contains the local node id" });
    expect(existsSync(fx.config.dbPath)).toBe(false);
    expect(fx.logger.contains(fx.id.keyFilePath)).toBe(false);
  });

  it("reports only the kind when openStorage fails, never the storage path or cause", async () => {
    const fx = await fixture();
    const created = await createApp(fx.config, {
      clock: fx.clock.now,
      logger: fx.logger,
      host: HOST,
      openStorage: () => ({ ok: false, error: { kind: "io", path: "/secret/db/path", cause: "secret-cause" } }),
    });

    expect(created).toEqual({ ok: false, error: "storage: io" });
    expect(fx.logger.contains("/secret/db/path")).toBe(false);
    expect(fx.logger.contains("secret-cause")).toBe(false);
  });

  it("reports node_id_mismatch when the database belongs to another identity", async () => {
    const fx = await fixture();
    const other = unwrap(openStorage({ path: fx.config.dbPath, localNodeId: fakeNodeId(77) }), "openStorage");
    other.close();
    const created = await createApp(fx.config, { clock: fx.clock.now, logger: fx.logger, host: HOST });

    expect(created).toEqual({ ok: false, error: "storage: node_id_mismatch" });
  });

  it("closes storage and fails when upsertNeighbor fails", async () => {
    const fx = await fixture();
    const created = await createApp(fx.config, {
      clock: fx.clock.now,
      logger: fx.logger,
      host: HOST,
      openStorage: (opts) => {
        const opened = openStorage(opts);
        if (!opened.ok) return opened;
        fx.fs = createFailingStorage(opened.value);
        fx.fs.fail("upsertNeighbor", { always: true });
        return { ok: true, value: fx.fs.storage };
      },
    });

    expect(created).toEqual({ ok: false, error: "storage: upsertNeighbor: io" });
    expect(fx.fs?.callCount("close")).toBe(1);
    expect(fx.logger.contains("failing-storage")).toBe(false);
  });
});

describe("App.start", { timeout: 15_000 }, () => {
  it("runs recovery before listening and starts the sender only after listen resolved", async () => {
    const fx = await fixture();
    const app = await make(fx);
    seedInFlight(app, fx); // unprotected row: recovery resets it
    const events: string[] = [];
    const fs = fx.fs as FailingStorage;
    fs.onCall("listOutgoing", 1, () => events.push("listOutgoing"));
    fs.onCall("getDeliveryReceipts", 1, () => events.push("getDeliveryReceipts"));
    fs.onCall("recoverInFlight", 1, () => events.push(`recoverInFlight listening=${app.fastify.server.listening}`));
    app.fastify.addHook("onListen", async () => {
      events.push("listen");
    });
    const realStart = app.sender.start.bind(app.sender);
    vi.spyOn(app.sender, "start").mockImplementation(() => {
      events.push(`sender.start listening=${app.fastify.server.listening}`);
      realStart();
    });

    expect(await app.start()).toEqual({ ok: true });

    expect(events).toEqual([
      "listOutgoing",
      "getDeliveryReceipts",
      "recoverInFlight listening=false",
      "listen",
      "sender.start listening=true",
    ]);
    expect(app.port()).toBeGreaterThan(0);
  });

  it("returns the same result when started twice and listens once", async () => {
    const fx = await fixture();
    const app = await make(fx);
    let listens = 0;
    app.fastify.addHook("onListen", async () => {
      listens += 1;
    });
    const first = app.start();
    const second = app.start();
    expect(await first).toEqual({ ok: true });
    expect(await second).toEqual({ ok: true });
    expect(await app.start()).toEqual({ ok: true });
    expect(listens).toBe(1);
  });

  it("serves HTTP on the ephemeral port and creates, sends and settles a message", async () => {
    const fx = await fixture();
    const app = await make(fx);
    expect(await app.start()).toEqual({ ok: true });
    const base = `http://${HOST}:${app.port()}`;

    const created = await fetch(`${base}/messages`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ destinationNodeId: PEER, payload: { text: "hello" } }),
    });
    expect(created.status).toBe(201);
    const { messageId } = (await created.json()) as { messageId: string };

    await vi.waitFor(
      () => {
        const row = unwrap(app.storage.listOutgoing(), "listOutgoing").find((r) => r.messageId === messageId);
        expect(row?.state).toBe("done");
      },
      { timeout: 5000, interval: 10 },
    );
    expect(fx.transportCalls.map((b) => b.messageId)).toEqual([messageId]);

    const status = await fetch(`${base}/status`);
    expect(status.status).toBe(200);

    expect(await app.stop()).toBe(0);
    // The row is not left in_flight: reopen the same file and look.
    const reopened = unwrap(openStorage({ path: fx.config.dbPath, localNodeId: app.localNodeId }), "reopen");
    expect(unwrap(reopened.listOutgoing(), "listOutgoing").map((r) => r.state)).toEqual(["done"]);
    reopened.close();
  });

  it("settles a receipt-protected row at startup without any transport call", async () => {
    const fx = await fixture();
    const app = await make(fx);
    const bundle = seedInFlight(app, fx);
    unwrap(
      app.storage.appendDeliveryReceipt(makeReceipt({ messageId: bundle.messageId, issuingNodeId: PEER })),
      "appendDeliveryReceipt",
    );

    expect(await app.start()).toEqual({ ok: true });

    expect(rowState(app, bundle)).toBe("done");
    expect(unwrap(app.storage.getForwardingHistory(bundle.messageId), "history")).toHaveLength(1);
    expect(app.ledger.hasProtected()).toBe(false);
    expect(await app.stop()).toBe(0);
    expect(fx.transportCalls).toHaveLength(0);
  });

  describe("failure unwinds (exit code 1)", () => {
    it("listOutgoing failure: no recoverInFlight, no listen, no sender, fastify then storage closed", async () => {
      const fx = await fixture();
      const app = await make(fx);
      seedInFlight(app, fx);
      const events: string[] = [];
      const fs = fx.fs as FailingStorage;
      fs.fail("listOutgoing", { always: true });
      fs.onCall("close", 1, () => events.push("storage.close"));
      app.fastify.addHook("onClose", async () => {
        events.push("fastify.close");
      });
      const senderStart = vi.spyOn(app.sender, "start");

      expect(await app.start()).toEqual({ ok: false, error: "startup_recovery: listOutgoing: io" });

      expect(fs.callCount("recoverInFlight")).toBe(0);
      expect(app.fastify.server.listening).toBe(false);
      expect(senderStart).not.toHaveBeenCalled();
      expect(events).toEqual(["fastify.close", "storage.close"]);
      expect(fx.transportCalls).toHaveLength(0);
    });

    it("getDeliveryReceipts failure for an in_flight row: no recoverInFlight, storage closed, row untouched", async () => {
      const fx = await fixture();
      const app = await make(fx);
      const bundle = seedInFlight(app, fx);
      const fs = fx.fs as FailingStorage;
      fs.fail("getDeliveryReceipts", { always: true });
      const senderStart = vi.spyOn(app.sender, "start");

      expect(await app.start()).toEqual({ ok: false, error: "startup_recovery: getDeliveryReceipts: io" });

      expect(fs.callCount("recoverInFlight")).toBe(0);
      expect(fs.callCount("close")).toBe(1);
      expect(senderStart).not.toHaveBeenCalled();
      const reopened = unwrap(openStorage({ path: fx.config.dbPath, localNodeId: app.localNodeId }), "reopen");
      expect(unwrap(reopened.listOutgoing(), "list").find((r) => r.messageId === bundle.messageId)?.state).toBe("in_flight");
      reopened.close();
    });

    it("recoverInFlight failure: storage closed, error returned, nothing listening", async () => {
      const fx = await fixture();
      const app = await make(fx, { prepare: (fs) => fs.fail("recoverInFlight", { always: true }) });
      const senderStart = vi.spyOn(app.sender, "start");

      expect(await app.start()).toEqual({ ok: false, error: "startup_recovery: recoverInFlight: io" });

      expect(fx.fs?.callCount("close")).toBe(1);
      expect(app.fastify.server.listening).toBe(false);
      expect(senderStart).not.toHaveBeenCalled();
    });

    it("port already in use: no sender, no transport call, fastify closed before storage", async () => {
      const blocker = net.createServer();
      servers.push(blocker);
      await new Promise<void>((resolve) => blocker.listen(0, HOST, resolve));
      const fx = await fixture({ port: (blocker.address() as AddressInfo).port });
      const app = await make(fx);
      const bundle = seedInFlight(app, fx);
      const events: string[] = [];
      (fx.fs as FailingStorage).onCall("close", 1, () => events.push("storage.close"));
      app.fastify.addHook("onClose", async () => {
        events.push("fastify.close");
      });
      const senderStart = vi.spyOn(app.sender, "start");

      expect(await app.start()).toEqual({ ok: false, error: "listen: EADDRINUSE" });

      expect(senderStart).not.toHaveBeenCalled();
      expect(app.sender.isActive()).toBe(false);
      expect(fx.transportCalls).toHaveLength(0);
      expect(events).toEqual(["fastify.close", "storage.close"]);
      // Recovery ran before listen and committed its reset: the row is pending again, not sent.
      const reopened = unwrap(openStorage({ path: fx.config.dbPath, localNodeId: app.localNodeId }), "reopen");
      expect(unwrap(reopened.listOutgoing(), "list").find((r) => r.messageId === bundle.messageId)?.state).toBe("pending");
      reopened.close();
      expect(fx.logger.contains(fx.id.keyFilePath)).toBe(false);
    });
  });
});

describe("App.stop", { timeout: 15_000 }, () => {
  it("returns 0, records the full result, closes the server and storage, and is safe to repeat and overlap", async () => {
    const fx = await fixture();
    const app = await make(fx);
    expect(await app.start()).toEqual({ ok: true });
    expect(app.lastShutdownResult()).toBeUndefined();

    const results = await Promise.all([app.stop(), app.stop()]);
    expect(results).toEqual([0, 0]);
    expect(await app.stop()).toBe(0);

    expect(app.lastShutdownResult()).toEqual({ exitCode: 0, causes: [] });
    expect(app.fastify.server.listening).toBe(false);
    expect(app.port()).toBeUndefined();
    expect(fx.fs?.callCount("close")).toBe(1);
  });

  it("resolves 2 with the causes available through lastShutdownResult, and still closes storage", async () => {
    const fx = await fixture();
    const app = await make(fx);
    expect(await app.start()).toEqual({ ok: true });
    (fx.fs as FailingStorage).fail("listOutgoing", { always: true });

    expect(await app.stop()).toBe(2);

    const result = app.lastShutdownResult();
    expect(result?.exitCode).toBe(2);
    expect(result?.causes).toContain("storage_error");
    expect(fx.fs?.callCount("close")).toBe(1);
  });

  it("is a safe no-op after a failed start and does not touch the closed storage again", async () => {
    const fx = await fixture();
    const app = await make(fx, { prepare: (fs) => fs.fail("recoverInFlight", { always: true }) });
    expect((await app.start()).ok).toBe(false);
    const callsBefore = fx.fs?.log.length;

    expect(await app.stop()).toBe(0);
    expect(await app.stop()).toBe(0);

    expect(app.lastShutdownResult()).toEqual({ exitCode: 0, causes: [] });
    expect(fx.fs?.log.length).toBe(callsBefore);
    expect(fx.fs?.callCount("close")).toBe(1);
  });

  it("works before start, after which start reports app_stopped and nothing listens", async () => {
    const fx = await fixture();
    const app = await make(fx);

    expect(await app.stop()).toBe(0);
    expect(await app.start()).toEqual({ ok: false, error: "app_stopped" });

    expect(app.fastify.server.listening).toBe(false);
    expect(fx.fs?.callCount("close")).toBe(1);
    expect(fx.transportCalls).toHaveLength(0);
  });

  it("waits for an in-progress start when called concurrently", async () => {
    const fx = await fixture();
    const app = await make(fx);

    const [started, code] = await Promise.all([app.start(), app.stop()]);

    expect(started).toEqual({ ok: true });
    expect(code).toBe(0);
    expect(app.fastify.server.listening).toBe(false);
    expect(fx.fs?.callCount("close")).toBe(1);
  });
});

describe("key material", { timeout: 15_000 }, () => {
  it("never appears in logs, HTTP responses or startup errors", async () => {
    const fx = await fixture();
    const keyFile = JSON.parse(await readFile(fx.id.keyFilePath, "utf8")) as { seed: string };
    const app = await make(fx);
    expect(await app.start()).toEqual({ ok: true });
    const base = `http://${HOST}:${app.port()}`;

    const status = await (await fetch(`${base}/status`)).text();
    const missing = await (await fetch(`${base}/nope`)).text();
    await app.stop();

    for (const text of [status, missing, fx.logger.serialized()]) {
      expect(text).not.toContain(keyFile.seed);
      expect(text).not.toContain(fx.id.keyFilePath);
    }
  });
});
