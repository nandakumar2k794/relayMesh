import { realpathSync } from "node:fs";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { createApp, type App, type AppDeps, type AppFailure, type AppLogger } from "./app.js";
import { parseConfig, type AgentConfig } from "./config.js";

/**
 * CLI entry (design section 10, Requirements 1.4 to 1.6, 1.8, 14.1, 14.9). This is the only module that touches
 * `process.argv`, `process.env`, `process.exit` and signal handlers, and it does so only in `realCliOptions()`.
 *
 * Importing this module has no side effects. The agent starts only when the file is the process entry point
 * (`isEntryPoint`), for example `tsx src/index.ts`.
 *
 * Exit codes:
 * - 0: clean shutdown (`stop()` resolved 0).
 * - 1: invalid configuration, `createApp` failure, `start()` failure, or an unexpected error before the agent
 *   is running. Nothing is left to clean up in these cases (`start()` already unwinds).
 * - 2: shutdown forced or incomplete (`stop()` resolved 2, `stop()` threw), or a second SIGINT/SIGTERM while
 *   shutdown is in progress (immediate exit without further cleanup, Requirement 14.9).
 *
 * Signals: SIGINT and SIGTERM handlers are installed only after `start()` succeeded (design: "A signal during
 * startup uses Node's default behavior"). Startup recovery is synchronous storage work and every earlier step
 * is unwound by `start()` itself, so the default action cannot leave a half-built state that the next start
 * cannot recover (Requirement 16).
 *
 * Secrecy: only error kinds, listen error codes, field names, node ids and ports are printed. Never the key
 * file path or contents, the database path, or any payload.
 */

export const EXIT_OK = 0;
export const EXIT_STARTUP_FAILURE = 1;
export const EXIT_SHUTDOWN_FORCED = 2;

export type CliSignal = "SIGINT" | "SIGTERM";
export const CLI_SIGNALS: readonly CliSignal[] = ["SIGINT", "SIGTERM"];

/** Process-level events that mean an unexpected error (Requirement 1.10). */
export type CliProcessEvent = "uncaughtException" | "unhandledRejection";
export const CLI_PROCESS_EVENTS: readonly CliProcessEvent[] = ["uncaughtException", "unhandledRejection"];

/** The part of an `App` the CLI uses. `fastify` is optional so tests can pass a small fake. */
export type CliApp = Pick<App, "start" | "stop" | "localNodeId" | "port"> & Partial<Pick<App, "fastify">>;
export type CliCreateAppResult = { ok: true; app: CliApp } | AppFailure;
export type CliCreateApp = (config: AgentConfig, deps: AppDeps) => Promise<CliCreateAppResult>;

/** Everything `runCli` needs from the process. Every field is injectable. */
export interface CliOptions {
  /** User arguments (without the `node` and script entries). */
  argv: readonly string[];
  env: Readonly<Record<string, string | undefined>>;
  /** Registers a persistent handler for a signal (the handler must stay installed for a second signal). */
  onSignal(signal: CliSignal, handler: () => void): void;
  /**
   * Registers a handler for an unexpected-error process event and returns its unsubscribe function. `runCli`
   * registers at its start and unsubscribes when it requests the process exit. Optional so that callers that
   * do not care about Requirement 1.10 (most tests) can omit it.
   */
  onProcessEvent?(event: CliProcessEvent, handler: (error: unknown) => void): () => void;
  /** Ends the process. Called at most once per `runCli`. */
  exit(code: number): void;
  stdout(line: string): void;
  stderr(line: string): void;
  /** Default: the real `createApp`. */
  createApp?: CliCreateApp;
}

function errorName(error: unknown): string {
  return error instanceof Error ? error.name : typeof error;
}

function jsonLogger(out: (line: string) => void, err: (line: string) => void): AppLogger {
  const write =
    (level: string, sink: (line: string) => void) =>
    (message: string, fields?: Record<string, unknown>): void => {
      sink(JSON.stringify({ level, message, ...(fields ?? {}) }));
    };
  return { info: write("info", out), warn: write("warn", err), error: write("error", err) };
}

/** Bound host and port from the listening server. Fastify's default host is `localhost`. */
function listenAddress(app: CliApp): { host?: string; port?: number } {
  const address = app.fastify?.server.address();
  if (typeof address === "object" && address !== null) return { host: address.address, port: address.port };
  const port = app.port();
  return port === undefined ? {} : { port };
}

/**
 * Runs the agent. Resolves once startup finished: either `exit` was called (failure) or the agent is listening
 * and the signal handlers are installed. Shutdown continues in the background and ends in a single `exit` call.
 * Never rejects.
 */
export async function runCli(options: CliOptions): Promise<void> {
  let exited = false;
  const unsubscribers: Array<() => void> = [];
  const exit = (code: number): void => {
    if (exited) return;
    exited = true;
    for (const unsubscribe of unsubscribers.splice(0)) unsubscribe();
    options.exit(code);
  };
  const log = jsonLogger(options.stdout, options.stderr);
  const create: CliCreateApp = options.createApp ?? ((config, deps) => createApp(config, deps));

  let app: CliApp | undefined;
  let running = false;
  let unexpected = false;
  let shutdown: Promise<void> | undefined;

  const runShutdown = async (): Promise<void> => {
    try {
      const code = await (app as CliApp).stop();
      exit(code === 0 && !unexpected ? EXIT_OK : EXIT_SHUTDOWN_FORCED);
    } catch (error) {
      log.error("shutdown threw", { errorName: errorName(error) });
      exit(EXIT_SHUTDOWN_FORCED);
    }
  };

  // Requirement 1.10. Registered first so the startup phase is covered. Only the event name and the error's
  // constructor name are logged. Before the agent is running: exit 1. Once running: the same shutdown path as
  // the first signal (one shared stop()), and the exit is 2 whatever stop() resolves. A further unexpected
  // error during an in-progress shutdown does not call stop() again and does not cut the shutdown short
  // (the second-signal rule is about an operator's repeated request, not about errors): the exit stays 2.
  for (const event of CLI_PROCESS_EVENTS) {
    const unsubscribe = options.onProcessEvent?.(event, (error) => {
      if (exited) return;
      log.error("unexpected process error", { event, errorName: errorName(error) });
      if (!running) {
        exit(EXIT_STARTUP_FAILURE);
        return;
      }
      unexpected = true;
      shutdown ??= runShutdown();
    });
    if (unsubscribe !== undefined) unsubscribers.push(unsubscribe);
  }

  try {
    const parsed = parseConfig(options.argv, options.env);
    if (!parsed.ok) {
      for (const e of parsed.errors) log.error("invalid configuration", { field: e.field, message: e.message });
      exit(EXIT_STARTUP_FAILURE);
      return;
    }
    const created = await create(parsed.value, { logger: log });
    if (!created.ok) {
      log.error("startup failed", { error: created.error });
      exit(EXIT_STARTUP_FAILURE);
      return;
    }
    if (exited) return; // an unexpected error already ended startup
    app = created.app;
    const started = await app.start();
    if (!started.ok) {
      log.error("startup failed", { error: started.error });
      exit(EXIT_STARTUP_FAILURE);
      return;
    }
    if (exited) return;
  } catch (error) {
    log.error("unexpected error during startup", { errorName: errorName(error) });
    exit(EXIT_STARTUP_FAILURE);
    return;
  }

  // Handlers go in synchronously right after `start()` resolved, so no signal event can fall in between.
  running = true;
  const runningApp = app;
  const handle = (signal: CliSignal): void => {
    if (shutdown !== undefined) {
      log.warn("second signal during shutdown, exiting immediately", { signal });
      exit(EXIT_SHUTDOWN_FORCED);
      return;
    }
    log.info("shutdown requested", { signal });
    shutdown = runShutdown();
  };
  for (const signal of CLI_SIGNALS) options.onSignal(signal, () => handle(signal));

  log.info("relay agent listening", { nodeId: runningApp.localNodeId, ...listenAddress(runningApp) });
}

/**
 * True when `moduleUrl` (pass `import.meta.url`) is the file the process was started with (`process.argv[1]`).
 * Compares real paths, so it works for `tsx src/index.ts` and for Windows paths (case-insensitive there).
 */
export function isEntryPoint(moduleUrl: string, argv1: string | undefined, platform: string = process.platform): boolean {
  if (argv1 === undefined) return false;
  try {
    const self = realpathSync.native(fileURLToPath(moduleUrl));
    const entry = realpathSync.native(resolve(argv1));
    return platform === "win32" ? self.toLowerCase() === entry.toLowerCase() : self === entry;
  } catch {
    return false;
  }
}

/** The only place that reads the real process. */
function realCliOptions(): CliOptions {
  return {
    argv: process.argv.slice(2),
    env: process.env,
    onSignal: (signal, handler) => {
      process.on(signal, handler);
    },
    onProcessEvent: (event, handler) => {
      process.on(event, handler);
      return () => {
        process.off(event, handler);
      };
    },
    exit: (code) => process.exit(code),
    stdout: (line) => console.log(line),
    stderr: (line) => console.error(line),
  };
}

if (isEntryPoint(import.meta.url, process.argv[1])) {
  const options = realCliOptions();
  runCli(options).catch((error: unknown) => {
    // `runCli` never rejects. This is a last resort and prints only the error name.
    options.stderr(JSON.stringify({ level: "error", message: "unexpected error", errorName: errorName(error) }));
    options.exit(EXIT_STARTUP_FAILURE);
  });
}
