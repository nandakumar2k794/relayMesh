import Fastify, { type FastifyInstance } from "fastify";
import { loadIdentity, openStorage, type NodeId, type Storage } from "@relaymesh/core";
import type { AgentConfig } from "./config.js";
import { createNeighborRegistry } from "./neighbor-registry.js";
import { OutcomeLedger } from "./outcome-ledger.js";
import { runStartupRecovery } from "./recovery.js";
import { registerRoutes } from "./routes.js";
import { SenderLoop } from "./sender-loop.js";
import { createShutdownCoordinator, type ShutdownResult } from "./shutdown.js";
import { sendBundle } from "./transport.js";

/**
 * Composition root (design section 10, Requirements 1.5 to 1.9, 6.1, 6.4, 14.10, 16.1).
 *
 * `createApp` builds everything and starts nothing that sends or listens. `App.start()` runs startup recovery,
 * then listens, then starts the Sender_Loop as its very last step. `App.stop()` delegates to the Shutdown
 * Coordinator. This module never touches `process.argv`, `process.env`, `process.exit` or signal handlers
 * (that is `index.ts`, task 13.3), and it never calls `recoverInFlight` itself (only the Recovery_Module does).
 *
 * Exit codes: a failed `createApp` or `start()` means exit code 1. `stop()` resolves 0 or 2.
 *
 * Secrecy: the identity is used only to learn the Local_Node_Id and is not retained. Error strings carry error
 * kinds, step names and listen error codes only: never the key file path, a key file `reason`, a storage
 * `path` or `cause`, an exception message, or a payload.
 */

/** Minimal logger shared by every collaborator. Fields must never contain payloads or key material. */
export interface AppLogger {
  info(message: string, fields?: Record<string, unknown>): void;
  warn(message: string, fields?: Record<string, unknown>): void;
  error(message: string, fields?: Record<string, unknown>): void;
}

/** Injectable collaborators. Every field has a real default. */
export interface AppDeps {
  /** Current time in epoch milliseconds. Default: `Date.now`. */
  clock?: () => number;
  /** Default: one JSON line per record on the console. */
  logger?: AppLogger;
  /** Transport handed to the Sender_Loop. Default: the real HTTP `sendBundle`. */
  transport?: typeof sendBundle;
  /** Default: `loadIdentity` from `@relaymesh/core`. */
  loadIdentity?: typeof loadIdentity;
  /** Default: `openStorage` from `@relaymesh/core`. Tests use it to wrap the real storage. */
  openStorage?: typeof openStorage;
  /** Message id generator for `POST /messages`. Default: random UUID in the message builder. */
  newMessageId?: () => string;
  /** Interface to bind. Default: Fastify's default (`localhost`). */
  host?: string;
}

export type AppFailure = { ok: false; error: string };
/** Exit code 1 when `ok` is false. */
export type StartResult = { ok: true } | AppFailure;
export type CreateAppResult = { ok: true; app: App } | AppFailure;

export interface App {
  readonly fastify: FastifyInstance;
  readonly localNodeId: NodeId;
  /** The storage handle used by every module of this agent. For tests and diagnostics. */
  readonly storage: Storage;
  readonly ledger: OutcomeLedger;
  readonly sender: SenderLoop;
  /**
   * Startup recovery, then `fastify.listen`, then `sender.start()` (last). Resolves ok or a startup error
   * (exit code 1); after an error everything is already unwound. Never rejects. Repeated calls return the
   * same result. After `stop()` was requested it resolves `{ ok: false, error: "app_stopped" }`.
   */
  start(): Promise<StartResult>;
  /**
   * Runs the Shutdown Coordinator and resolves with its exit code. Idempotent and safe to call concurrently,
   * before `start()`, while `start()` is running (it waits for it) and after a failed start (nothing is left
   * to shut down: resolves 0 without touching the closed storage). Tests call it without a signal.
   */
  stop(): Promise<0 | 2>;
  /** Full outcome of the completed `stop()` (exit code and causes), or `undefined` until it has completed. */
  lastShutdownResult(): ShutdownResult | undefined;
  /** The bound port while listening, otherwise `undefined`. */
  port(): number | undefined;
}

function consoleLogger(): AppLogger {
  const write =
    (level: string, sink: (line: string) => void) =>
    (message: string, fields?: Record<string, unknown>): void => {
      sink(JSON.stringify({ level, message, ...(fields ?? {}) }));
    };
  return {
    info: write("info", (line) => console.log(line)),
    warn: write("warn", (line) => console.error(line)),
    error: write("error", (line) => console.error(line)),
  };
}

function errorName(error: unknown): string {
  return error instanceof Error ? error.name : typeof error;
}

/** A listen error code such as `EADDRINUSE`, or `unknown`. Never the error message (it can contain an address). */
function listenErrorCode(error: unknown): string {
  if (typeof error === "object" && error !== null && "code" in error) {
    const code = (error as { code?: unknown }).code;
    if (typeof code === "string" && /^[A-Za-z0-9_]{1,40}$/.test(code)) return code;
  }
  return "unknown";
}

/** Best-effort close used only on failure paths of `createApp`. Never throws. */
async function closeQuietly(fastify: FastifyInstance | undefined, storage: Storage, log: AppLogger): Promise<void> {
  let fastifyClosed = true;
  if (fastify !== undefined) {
    try {
      await fastify.close();
    } catch (error) {
      fastifyClosed = false;
      log.error("fastify close failed during unwind", { errorName: errorName(error) });
    }
  }
  if (!fastifyClosed) {
    log.error("storage left open because fastify did not close");
    return;
  }
  try {
    storage.close();
  } catch (error) {
    log.error("storage close failed during unwind", { errorName: errorName(error) });
  }
}

/**
 * Builds the agent. Order (Requirements 1.5 to 1.9):
 * 1. `loadIdentity` (a failure reports only its kind).
 * 2. Reject a Neighbor equal to the Local_Node_Id (before any storage is opened).
 * 3. `openStorage` with `localNodeId`.
 * 4. `upsertNeighbor` per Neighbor (a failure closes storage).
 * 5. Build Fastify with routes and error handlers (not listening), the Sender_Loop (not started) and the
 *    Shutdown Coordinator.
 *
 * `loadIdentity` is async, so `createApp` is async (approved deviation from the design's sync signature).
 * Never rejects.
 */
export async function createApp(config: AgentConfig, deps: AppDeps = {}): Promise<CreateAppResult> {
  const log = deps.logger ?? consoleLogger();
  const clock = deps.clock ?? Date.now;
  const load = deps.loadIdentity ?? loadIdentity;
  const open = deps.openStorage ?? openStorage;
  const transport = deps.transport ?? sendBundle;

  // 1. Identity. Only the kind is reported: the error also carries the key file path and a reason.
  let localNodeId: NodeId;
  try {
    const loaded = await load(config.keyFilePath);
    if (!loaded.ok) {
      log.error("identity could not be loaded", { kind: loaded.error.kind });
      return { ok: false, error: `identity: ${loaded.error.kind}` };
    }
    localNodeId = loaded.value.nodeId;
  } catch (error) {
    log.error("identity load threw", { errorName: errorName(error) });
    return { ok: false, error: "identity: internal_error" };
  }

  // 2. A Neighbor must not be this node.
  if (config.neighbors.some((n) => n.nodeId === localNodeId)) {
    log.error("a configured neighbor equals the local node id");
    return { ok: false, error: "config: neighbors contains the local node id" };
  }

  // 3. Storage. Only the kind is reported: the storage error also carries a path and a cause.
  let storage: Storage;
  try {
    const opened = open({ path: config.dbPath, localNodeId });
    if (!opened.ok) {
      log.error("storage could not be opened", { kind: opened.error.kind });
      return { ok: false, error: `storage: ${opened.error.kind}` };
    }
    storage = opened.value;
  } catch (error) {
    log.error("storage open threw", { errorName: errorName(error) });
    return { ok: false, error: "storage: internal_error" };
  }

  let fastify: FastifyInstance | undefined;
  try {
    // 4. Persist each Neighbor's NodeId (never its URL).
    for (const neighbor of config.neighbors) {
      const upserted = storage.upsertNeighbor({ nodeId: neighbor.nodeId });
      if (!upserted.ok) {
        log.error("upsertNeighbor failed", { kind: upserted.error.kind });
        await closeQuietly(undefined, storage, log);
        return { ok: false, error: `storage: upsertNeighbor: ${upserted.error.kind}` };
      }
    }

    // 5. Build, but start nothing.
    const neighbors = createNeighborRegistry(config.neighbors);
    const ledger = new OutcomeLedger();
    fastify = Fastify({ logger: false });
    registerRoutes(fastify, {
      storage,
      localNodeId,
      neighbors,
      now: clock,
      ...(deps.newMessageId !== undefined ? { newMessageId: deps.newMessageId } : {}),
      logger: log,
    });
    const sender = new SenderLoop({
      storage,
      neighbors,
      ledger,
      transport,
      clock,
      config: {
        sendTimeoutMs: config.sendTimeoutMs,
        pollIntervalMs: config.pollIntervalMs,
        backoffBaseMs: config.backoffBaseMs,
        backoffMaxMs: config.backoffMaxMs,
        maxAttempts: config.maxAttempts,
      },
      log,
    });
    const coordinator = createShutdownCoordinator({
      fastify,
      sender,
      storage,
      shutdownTimeoutMs: config.shutdownTimeoutMs,
      clock,
      log,
    });

    return { ok: true, app: assembleApp({ config, deps, log, clock, localNodeId, storage, fastify, ledger, sender, coordinator }) };
  } catch (error) {
    log.error("agent composition threw", { errorName: errorName(error) });
    await closeQuietly(fastify, storage, log);
    return { ok: false, error: "internal_error" };
  }
}

interface Assembly {
  config: AgentConfig;
  deps: AppDeps;
  log: AppLogger;
  clock: () => number;
  localNodeId: NodeId;
  storage: Storage;
  fastify: FastifyInstance;
  ledger: OutcomeLedger;
  sender: SenderLoop;
  coordinator: { shutdown(): Promise<ShutdownResult> };
}

function assembleApp(parts: Assembly): App {
  const { config, deps, log, clock, localNodeId, storage, fastify, ledger, sender, coordinator } = parts;

  let startPromise: Promise<StartResult> | undefined;
  let stopPromise: Promise<ShutdownResult> | undefined;
  let startFailed = false;
  let shutdownResult: ShutdownResult | undefined;

  /**
   * Reverse-order unwind after a failed start (Requirement 1.9): no sender is running (it was never started, or
   * `start()` threw before arming), so `stopScheduling()` is only defensive; then Fastify; then storage, and
   * only when no Sender_Operation is active and Fastify really closed.
   */
  async function unwind(): Promise<void> {
    startFailed = true;
    try {
      sender.stopScheduling();
    } catch (error) {
      log.error("stopScheduling threw during unwind", { errorName: errorName(error) });
    }
    let fastifyClosed = false;
    try {
      await fastify.close();
      fastifyClosed = true;
    } catch (error) {
      log.error("fastify close failed during unwind", { errorName: errorName(error) });
    }
    if (!fastifyClosed || sender.isActive()) {
      log.error("storage left open during unwind", { fastifyClosed, senderActive: sender.isActive() });
      return;
    }
    try {
      storage.close();
    } catch (error) {
      log.error("storage close failed during unwind", { errorName: errorName(error) });
    }
  }

  async function failStart(error: string): Promise<StartResult> {
    await unwind();
    return { ok: false, error };
  }

  async function doStart(): Promise<StartResult> {
    try {
      // 1. Startup recovery (Requirement 16). No listen, no sender before it.
      const recovered = runStartupRecovery({ storage, ledger, sender, clock, log });
      if (!recovered.ok) {
        log.error("startup recovery failed", { error: recovered.error });
        return await failStart(`startup_recovery: ${recovered.error}`);
      }

      // 2. Listen.
      try {
        await fastify.listen({ port: config.port, ...(deps.host !== undefined ? { host: deps.host } : {}) });
      } catch (error) {
        const code = listenErrorCode(error);
        log.error("listen failed", { code });
        return await failStart(`listen: ${code}`);
      }

      // 3. The Sender_Loop starts last.
      sender.start();
      log.info("agent started", { port: port(), recoveryDeferred: sender.isRecoveryDeferred() });
      return { ok: true };
    } catch (error) {
      log.error("startup threw", { errorName: errorName(error) });
      return await failStart("internal_error");
    }
  }

  async function doStop(): Promise<ShutdownResult> {
    // doStart never rejects.
    if (startPromise !== undefined) await startPromise;
    // A failed start already unwound everything, so the closed storage must not be touched again.
    const result: ShutdownResult = startFailed ? { exitCode: 0, causes: [] } : await coordinator.shutdown();
    shutdownResult = { exitCode: result.exitCode, causes: [...result.causes] };
    return result;
  }

  function port(): number | undefined {
    const address = fastify.server.address();
    return typeof address === "object" && address !== null ? address.port : undefined;
  }

  return {
    fastify,
    localNodeId,
    storage,
    ledger,
    sender,
    start(): Promise<StartResult> {
      if (startPromise !== undefined) return startPromise;
      if (stopPromise !== undefined) return Promise.resolve({ ok: false, error: "app_stopped" });
      startPromise = doStart();
      return startPromise;
    },
    async stop(): Promise<0 | 2> {
      stopPromise ??= doStop();
      return (await stopPromise).exitCode;
    },
    lastShutdownResult(): ShutdownResult | undefined {
      return shutdownResult === undefined
        ? undefined
        : { exitCode: shutdownResult.exitCode, causes: [...shutdownResult.causes] };
    },
    port,
  };
}
