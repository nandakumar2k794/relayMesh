import net from "node:net";
import type { Storage } from "@relaymesh/core";
import { createApp, type App, type AppDeps } from "../../app.js";
import { CONFIG_DEFAULTS, type AgentConfig } from "../../config.js";
import type { StatusBody } from "../../status.js";
import { createRecordingLogger, type RecordingLogger } from "./recording-logger.js";
import { createTempDir, createTempIdentity, type TempDir } from "./temp.js";

/**
 * Harness for tests that run two real Relay_Agents (A and B) in one Vitest process (task 15.1).
 *
 * Each agent has its own temp directory, generated key file, SQLite file, recording logger and port, and is
 * configured with the other agent as its only Neighbor. Real Fastify, real sender loop, real receiver pipeline
 * and the real HTTP transport are used: nothing is faked.
 *
 * Port allocation: `AgentConfig.port` must be >= 1 for the CLI, and each agent needs the other's URL at
 * `createApp` time, which an ephemeral port 0 cannot provide. So two free ports are reserved up front by
 * listening on port 0 with `node:net` and closing again. This has a small time-of-check/time-of-use race (another
 * process can take the port between close and listen). Setup is retried once on `listen: EADDRINUSE`.
 *
 * Host: 127.0.0.1 is used for both the listen host and the neighbor URLs (no ::1 / IPv4 mismatch).
 *
 * Secrecy: error messages thrown here carry only step names and sanitized app error strings. The key file
 * content is never read or logged by this module.
 */

export const HARNESS_HOST = "127.0.0.1";

export type AgentName = "A" | "B";

/** Optional hook run on every freshly created app (also after a restart), before `start()`. Test-only. */
export type OnAppCreated = (name: AgentName, app: App) => void;

export interface TwoAgentOptions {
  /** Tuning overrides applied to both agents (defaults: production defaults except a short `pollIntervalMs`). */
  tuning?: Partial<Pick<AgentConfig, "sendTimeoutMs" | "pollIntervalMs" | "backoffBaseMs" | "backoffMaxMs" | "maxAttempts" | "shutdownTimeoutMs">>;
  onAppCreated?: OnAppCreated;
  /**
   * Task 15.2: point an agent's only Neighbor at another URL (for example a stub neighbor). The Neighbor's
   * NodeId stays the real other agent's id. Default: the other agent's own URL.
   */
  neighborUrls?: Partial<Record<AgentName, string>>;
  /**
   * Task 15.2: extra `createApp` collaborators per agent (a transport spy, a recording clock, a message id).
   * Task 15.4: `openStorage` lets a test wrap the real Storage (failing-storage). It is called again for every
   * restart, so each instance can get its own wrapper.
   */
  appDeps?: (name: AgentName) => Pick<AppDeps, "transport" | "clock" | "newMessageId" | "openStorage">;
}

/** One agent of the pair. `app` and `storage` always reflect the most recently started instance. */
export interface AgentHandle {
  readonly name: AgentName;
  readonly nodeId: string;
  readonly url: string;
  readonly port: number;
  readonly config: AgentConfig;
  readonly logger: RecordingLogger;
  /** Current app instance. After `stopAgent`, its storage is closed: do not use it for reads. */
  readonly app: App;
  /** Storage of the current instance. Tests use it read-only. */
  readonly storage: Storage;
  readonly running: boolean;
}

export interface TwoAgents {
  readonly a: AgentHandle;
  readonly b: AgentHandle;
  /** `POST /messages` on `from` over real HTTP. Returns the 201 body; throws on any other status. */
  createMessage(
    from: AgentHandle,
    destinationNodeId: string,
    payload: unknown,
    extra?: { priority?: string; ttlMs?: number; hopLimit?: number },
  ): Promise<{ messageId: string; state: string; nextHopNodeId: string }>;
  /** `GET /status` on `agent` over real HTTP. */
  status(agent: AgentHandle): Promise<StatusBody>;
  /** Stops one agent (idempotent) and returns the exit code of its stop. */
  stopAgent(agent: AgentHandle): Promise<0 | 2>;
  /** Restarts a stopped (or running) agent on the same database, key file and port. Throws on failure. */
  restartAgent(agent: AgentHandle): Promise<void>;
  /** Stops both agents. Idempotent. */
  stopAll(): Promise<void>;
  /** `stopAll`, then removes the temp directories. Idempotent and safe after a partial setup. */
  dispose(): Promise<void>;
}

interface AgentState {
  name: AgentName;
  nodeId: string;
  port: number;
  dir: TempDir;
  config: AgentConfig;
  logger: RecordingLogger;
  app: App | undefined;
  running: boolean;
  lastExit: 0 | 2 | undefined;
}

class ListenInUseError extends Error {}

async function reservePorts(): Promise<[number, number]> {
  const servers: net.Server[] = [];
  const ports: number[] = [];
  try {
    for (let i = 0; i < 2; i++) {
      const server = net.createServer();
      servers.push(server);
      await new Promise<void>((resolve, reject) => {
        server.once("error", reject);
        server.listen(0, HARNESS_HOST, () => resolve());
      });
      ports.push((server.address() as net.AddressInfo).port);
    }
  } finally {
    // Both are held open until both ports are known so that the two ports are distinct.
    await Promise.all(servers.map((s) => new Promise<void>((resolve) => s.close(() => resolve()))));
  }
  return [ports[0] as number, ports[1] as number];
}

/** Starts agents A and B. On any failure everything created so far is stopped and removed, then it throws. */
export async function startTwoAgents(options: TwoAgentOptions = {}): Promise<TwoAgents> {
  for (let attempt = 0; ; attempt++) {
    try {
      return await setup(options);
    } catch (error) {
      if (error instanceof ListenInUseError && attempt === 0) continue; // port race: reserve again once
      throw error;
    }
  }
}

async function setup(options: TwoAgentOptions): Promise<TwoAgents> {
  const dirs: TempDir[] = [];
  const states: AgentState[] = [];
  let disposed = false;

  const stopState = async (state: AgentState): Promise<0 | 2> => {
    if (state.app === undefined) return 0;
    if (!state.running) return state.lastExit ?? 0;
    state.running = false;
    const code = await state.app.stop();
    state.lastExit = code;
    return code;
  };
  const dispose = async (): Promise<void> => {
    if (disposed) return;
    disposed = true;
    for (const state of states) {
      try {
        await stopState(state);
      } catch {
        // A stop failure must not prevent removing the other agent and the temp directories.
      }
    }
    for (const dir of dirs) {
      try {
        await dir.cleanup();
      } catch {
        // Best effort: a leftover temp directory must not fail a test run.
      }
    }
  };

  const launch = async (state: AgentState): Promise<void> => {
    const created = await createApp(state.config, {
      ...(options.appDeps?.(state.name) ?? {}),
      logger: state.logger,
      host: HARNESS_HOST,
    });
    if (!created.ok) throw new Error(`two-agent harness: createApp failed for ${state.name}: ${created.error}`);
    options.onAppCreated?.(state.name, created.app);
    const started = await created.app.start();
    if (!started.ok) {
      // A failed start has already unwound the app. Keep it so that stop() is a harmless no-op.
      state.app = created.app;
      state.running = false;
      if (started.error === "listen: EADDRINUSE") throw new ListenInUseError(started.error);
      throw new Error(`two-agent harness: start failed for ${state.name}: ${started.error}`);
    }
    state.app = created.app;
    state.running = true;
    state.lastExit = undefined;
  };

  try {
    const [portA, portB] = await reservePorts();
    const names: AgentName[] = ["A", "B"];
    const ids = [];
    for (const name of names) {
      const dir = await createTempDir(`relay-agent-two-${name}-`);
      dirs.push(dir);
      ids.push({ name, dir, id: await createTempIdentity(dir) });
    }
    const [idA, idB] = ids as [(typeof ids)[number], (typeof ids)[number]];
    const tuning = { ...CONFIG_DEFAULTS, pollIntervalMs: 50, ...options.tuning };
    const make = (
      self: typeof idA,
      other: typeof idA,
      port: number,
      otherPort: number,
    ): AgentState => ({
      name: self.name,
      nodeId: self.id.identity.nodeId,
      port,
      dir: self.dir,
      config: {
        port,
        dbPath: self.dir.file("node.db"),
        keyFilePath: self.id.keyFilePath,
        neighbors: [{ nodeId: other.id.identity.nodeId, url: options.neighborUrls?.[self.name] ?? `http://${HARNESS_HOST}:${otherPort}` }],
        ...tuning,
      },
      logger: createRecordingLogger(),
      app: undefined,
      running: false,
      lastExit: undefined,
    });
    const stateA = make(idA, idB, portA, portB);
    const stateB = make(idB, idA, portB, portA);
    states.push(stateA, stateB);

    await launch(stateA);
    await launch(stateB);

    const handle = (state: AgentState): AgentHandle => ({
      name: state.name,
      nodeId: state.nodeId,
      url: `http://${HARNESS_HOST}:${state.port}`,
      port: state.port,
      config: state.config,
      logger: state.logger,
      get app(): App {
        return state.app as App;
      },
      get storage(): Storage {
        return (state.app as App).storage;
      },
      get running(): boolean {
        return state.running;
      },
    });
    const a = handle(stateA);
    const b = handle(stateB);
    const stateOf = (agent: AgentHandle): AgentState => (agent.name === "A" ? stateA : stateB);

    return {
      a,
      b,
      async createMessage(from, destinationNodeId, payload, extra = {}) {
        const response = await fetch(`${from.url}/messages`, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ destinationNodeId, payload, ...extra }),
          signal: AbortSignal.timeout(5000),
        });
        const body = (await response.json()) as { messageId: string; state: string; nextHopNodeId: string };
        if (response.status !== 201) {
          const code = (body as unknown as { error?: { code?: string } }).error?.code;
          throw new Error(`POST /messages on ${from.name} returned ${response.status} ${code ?? ""}`.trim());
        }
        return body;
      },
      async status(agent) {
        const response = await fetch(`${agent.url}/status`, { signal: AbortSignal.timeout(5000) });
        if (response.status !== 200) throw new Error(`GET /status on ${agent.name} returned ${response.status}`);
        return (await response.json()) as StatusBody;
      },
      stopAgent: (agent) => stopState(stateOf(agent)),
      async restartAgent(agent) {
        const state = stateOf(agent);
        await stopState(state);
        await launch(state);
      },
      async stopAll() {
        for (const state of states) await stopState(state);
      },
      dispose,
    };
  } catch (error) {
    await dispose();
    if (error instanceof ListenInUseError) throw error;
    // Messages here are built from step names and sanitized app error strings only.
    throw new Error(error instanceof Error ? error.message : "two-agent harness setup failed");
  }
}
