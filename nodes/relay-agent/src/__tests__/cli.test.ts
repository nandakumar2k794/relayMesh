import { readFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createApp, type AppDeps } from "../app.js";
import type { AgentConfig } from "../config.js";
import {
  CLI_PROCESS_EVENTS,
  CLI_SIGNALS,
  isEntryPoint,
  runCli,
  type CliApp,
  type CliCreateApp,
  type CliCreateAppResult,
  type CliProcessEvent,
  type CliSignal,
} from "../index.js";
import { fakeNodeId } from "./helpers/bundles.js";
import { createTempDir, createTempIdentity, type TempDir } from "./helpers/temp.js";

// Task 13.3: CLI entry. Deterministic fakes for process, signals, exit and output; no real signal, exit or sleep.
// The last describe block runs the real createApp against a temp key file and database.

const LOCAL = fakeNodeId(1);
const SECRET_KEY_PATH = "/very/secret/keys/node.key.json";
const SECRET_DB_PATH = "/very/secret/db/node.sqlite";
const VALID_ARGV = ["--port", "4000", "--db", SECRET_DB_PATH, "--key", SECRET_KEY_PATH];

interface Deferred<T> {
  promise: Promise<T>;
  resolve(value: T): void;
  reject(reason: unknown): void;
}
function deferred<T>(): Deferred<T> {
  let resolve!: (value: T) => void;
  let reject!: (reason: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

/** Lets already-resolved promise continuations run. Not a time-based sleep. */
async function flush(): Promise<void> {
  for (let i = 0; i < 5; i++) await new Promise<void>((resolve) => setImmediate(resolve));
}

interface FakeApp extends CliApp {
  events: string[];
  stopCalls: number;
}

interface FakeAppControl {
  start?: () => Promise<{ ok: true } | { ok: false; error: string }>;
  stop?: () => Promise<0 | 2>;
}

function fakeApp(events: string[], control: FakeAppControl = {}): FakeApp {
  const app: FakeApp = {
    events,
    stopCalls: 0,
    localNodeId: LOCAL,
    port: () => 4000,
    start: async () => {
      events.push("start");
      return control.start ? control.start() : { ok: true };
    },
    stop: async () => {
      app.stopCalls++;
      events.push("stop");
      return control.stop ? control.stop() : 0;
    },
  };
  return app;
}

interface Harness {
  events: string[];
  exits: number[];
  out: string[];
  err: string[];
  configs: AgentConfig[];
  depsSeen: AppDeps[];
  handlerCount(signal: CliSignal): number;
  emit(signal: CliSignal): void;
  /** Number of currently registered handlers for a process event. */
  processHandlerCount(event: CliProcessEvent): number;
  emitProcess(event: CliProcessEvent, error: unknown): void;
  run(argv?: readonly string[], env?: Record<string, string | undefined>): Promise<void>;
  output(): string;
}

function harness(makeApp: (events: string[]) => CliCreateAppResult | Promise<CliCreateAppResult>): Harness {
  const events: string[] = [];
  const exits: number[] = [];
  const out: string[] = [];
  const err: string[] = [];
  const configs: AgentConfig[] = [];
  const depsSeen: AppDeps[] = [];
  const handlers = new Map<CliSignal, Array<() => void>>();
  const processHandlers = new Map<CliProcessEvent, Set<(error: unknown) => void>>();
  const create: CliCreateApp = async (config, deps) => {
    events.push("createApp");
    configs.push(config);
    depsSeen.push(deps);
    return makeApp(events);
  };
  return {
    events,
    exits,
    out,
    err,
    configs,
    depsSeen,
    handlerCount: (signal) => handlers.get(signal)?.length ?? 0,
    emit: (signal) => {
      for (const handler of handlers.get(signal) ?? []) handler();
    },
    processHandlerCount: (event) => processHandlers.get(event)?.size ?? 0,
    emitProcess: (event, error) => {
      for (const handler of [...(processHandlers.get(event) ?? [])]) handler(error);
    },
    run: (argv = VALID_ARGV, env = {}) =>
      runCli({
        argv,
        env,
        onProcessEvent: (event, handler) => {
          const set = processHandlers.get(event) ?? new Set();
          set.add(handler);
          processHandlers.set(event, set);
          return () => {
            set.delete(handler);
          };
        },
        onSignal: (signal, handler) => {
          events.push(`onSignal:${signal}`);
          handlers.set(signal, [...(handlers.get(signal) ?? []), handler]);
        },
        exit: (code) => {
          events.push(`exit:${code}`);
          exits.push(code);
        },
        stdout: (line) => out.push(line),
        stderr: (line) => err.push(line),
        createApp: create,
      }),
    output: () => [...out, ...err].join("\n"),
  };
}

const dirs: TempDir[] = [];
afterEach(async () => {
  vi.restoreAllMocks();
  for (const dir of dirs.splice(0)) await dir.cleanup();
});

describe("import safety and entry point guard", () => {
  it("importing the module starts nothing: no signal handler, no exit, no output", async () => {
    vi.resetModules();
    const on = vi.spyOn(process, "on");
    const exit = vi.spyOn(process, "exit").mockImplementation((() => undefined) as never);
    const log = vi.spyOn(console, "log").mockImplementation(() => undefined);
    const error = vi.spyOn(console, "error").mockImplementation(() => undefined);
    const signalsBefore = process.listenerCount("SIGINT") + process.listenerCount("SIGTERM");
    await import("../index.js");
    expect(on.mock.calls.filter(([name]) => name === "SIGINT" || name === "SIGTERM")).toEqual([]);
    expect(process.listenerCount("SIGINT") + process.listenerCount("SIGTERM")).toBe(signalsBefore);
    expect(exit).not.toHaveBeenCalled();
    expect(log).not.toHaveBeenCalled();
    expect(error).not.toHaveBeenCalled();
  });

  it("isEntryPoint is true only for the file the process was started with", () => {
    const self = fileURLToPath(import.meta.url);
    const other = fileURLToPath(new URL("../app.ts", import.meta.url));
    expect(isEntryPoint(import.meta.url, self)).toBe(true);
    expect(isEntryPoint(import.meta.url, other)).toBe(false);
    expect(isEntryPoint(import.meta.url, undefined)).toBe(false);
    expect(isEntryPoint(import.meta.url, `${self}.does-not-exist`)).toBe(false);
  });

  it.runIf(process.platform === "win32")("isEntryPoint ignores path case on Windows", () => {
    const self = fileURLToPath(import.meta.url);
    expect(isEntryPoint(import.meta.url, self.toUpperCase(), "win32")).toBe(true);
    expect(isEntryPoint(import.meta.url, self.toLowerCase(), "win32")).toBe(true);
  });

  it("under a test runner (argv[1] is not index.ts) the bootstrap guard is false", () => {
    expect(isEntryPoint(new URL("../index.ts", import.meta.url).href, process.argv[1])).toBe(false);
  });
});

describe("configuration", () => {
  it("passes CLI values, environment values and defaults through parseConfig", async () => {
    const h = harness((events) => ({ ok: true, app: fakeApp(events) }));
    await h.run(["--port=4001", "--key", SECRET_KEY_PATH], { RELAY_PORT: "5000", RELAY_DB_PATH: SECRET_DB_PATH });
    expect(h.configs).toHaveLength(1);
    expect(h.configs[0]).toMatchObject({
      port: 4001, // CLI wins over RELAY_PORT
      dbPath: SECRET_DB_PATH,
      keyFilePath: SECRET_KEY_PATH,
      neighbors: [],
      sendTimeoutMs: 5000,
      pollIntervalMs: 1000,
      backoffBaseMs: 1000,
      backoffMaxMs: 60000,
      maxAttempts: 8,
      shutdownTimeoutMs: 5000,
    });
  });

  it("does not set a host: Fastify's default (localhost) applies, and no host flag exists", async () => {
    const h = harness((events) => ({ ok: true, app: fakeApp(events) }));
    await h.run();
    expect(h.depsSeen[0]?.host).toBeUndefined();
    const withHost = harness((events) => ({ ok: true, app: fakeApp(events) }));
    await withHost.run([...VALID_ARGV, "--host", "0.0.0.0"]);
    expect(withHost.exits).toEqual([1]);
  });

  it("an unknown option exits 1 with a sanitized message and never creates the app", async () => {
    const h = harness((events) => ({ ok: true, app: fakeApp(events) }));
    await h.run([...VALID_ARGV, "--bogus", "x"]);
    expect(h.exits).toEqual([1]);
    expect(h.events).toEqual(["exit:1"]);
    expect(h.err.join("\n")).toContain("unknown option --bogus");
    expect(h.output()).not.toContain(SECRET_KEY_PATH);
    expect(h.output()).not.toContain(SECRET_DB_PATH);
  });

  it("missing required settings print every error and exit 1 without creating the app", async () => {
    const h = harness((events) => ({ ok: true, app: fakeApp(events) }));
    await h.run([], {});
    expect(h.exits).toEqual([1]);
    expect(h.events).not.toContain("createApp");
    const text = h.err.join("\n");
    for (const field of ["port", "dbPath", "keyFilePath"]) expect(text).toContain(`"field":"${field}"`);
    expect(CLI_SIGNALS.every((s) => h.handlerCount(s) === 0)).toBe(true);
  });

  it("an out-of-range port exits 1 and names the field", async () => {
    const h = harness((events) => ({ ok: true, app: fakeApp(events) }));
    await h.run(["--port", "70000", "--db", SECRET_DB_PATH, "--key", SECRET_KEY_PATH]);
    expect(h.exits).toEqual([1]);
    expect(h.err.join("\n")).toContain('"field":"port"');
    expect(h.output()).not.toContain(SECRET_KEY_PATH);
  });
});

describe("startup", () => {
  it("awaits createApp, then start, then installs handlers; logs a listening line without secrets", async () => {
    const h = harness((events) => ({ ok: true, app: fakeApp(events) }));
    await h.run();
    expect(h.events).toEqual(["createApp", "start", "onSignal:SIGINT", "onSignal:SIGTERM"]);
    expect(h.exits).toEqual([]);
    const listening = h.out.map((l) => JSON.parse(l) as Record<string, unknown>).find((r) => r.message === "relay agent listening");
    expect(listening).toMatchObject({ level: "info", nodeId: LOCAL, port: 4000 });
    expect(h.output()).not.toContain(SECRET_KEY_PATH);
    expect(h.output()).not.toContain(SECRET_DB_PATH);
  });

  it("createApp failure exits 1 with the sanitized error and installs no handler", async () => {
    const h = harness(() => ({ ok: false, error: "identity: invalid_key_file" }));
    await h.run();
    expect(h.exits).toEqual([1]);
    expect(h.err.join("\n")).toContain("identity: invalid_key_file");
    expect(h.events).toEqual(["createApp", "exit:1"]);
    expect(CLI_SIGNALS.every((s) => h.handlerCount(s) === 0)).toBe(true);
    expect(h.output()).not.toContain(SECRET_KEY_PATH);
  });

  it("start failure exits 1 with the listen error code and installs no handler", async () => {
    const h = harness((events) => ({ ok: true, app: fakeApp(events, { start: async () => ({ ok: false, error: "listen: EADDRINUSE" }) }) }));
    await h.run();
    expect(h.exits).toEqual([1]);
    expect(h.err.join("\n")).toContain("listen: EADDRINUSE");
    expect(CLI_SIGNALS.every((s) => h.handlerCount(s) === 0)).toBe(true);
  });

  it("a throwing createApp or start maps to exit 1 and prints only the error name", async () => {
    const thrownCreate = harness(() => {
      throw new TypeError(`boom ${SECRET_KEY_PATH}`);
    });
    await thrownCreate.run();
    expect(thrownCreate.exits).toEqual([1]);
    expect(thrownCreate.err.join("\n")).toContain("TypeError");
    expect(thrownCreate.output()).not.toContain(SECRET_KEY_PATH);

    const thrownStart = harness((events) => ({
      ok: true,
      app: fakeApp(events, {
        start: async () => {
          throw new Error(`boom ${SECRET_DB_PATH}`);
        },
      }),
    }));
    await thrownStart.run();
    expect(thrownStart.exits).toEqual([1]);
    expect(thrownStart.output()).not.toContain(SECRET_DB_PATH);
  });

  it("installs no signal handler while start() is pending (design: default signal behavior during startup)", async () => {
    const start = deferred<{ ok: true }>();
    const h = harness((events) => ({ ok: true, app: fakeApp(events, { start: () => start.promise }) }));
    const running = h.run();
    await flush();
    expect(h.events).toEqual(["createApp", "start"]);
    expect(CLI_SIGNALS.every((s) => h.handlerCount(s) === 0)).toBe(true);
    start.resolve({ ok: true });
    await running;
    expect(CLI_SIGNALS.every((s) => h.handlerCount(s) === 1)).toBe(true);
  });
});

describe("signals and shutdown", () => {
  async function started(control: FakeAppControl = {}): Promise<{ h: Harness; app: FakeApp }> {
    let app!: FakeApp;
    const h = harness((events) => {
      app = fakeApp(events, control);
      return { ok: true, app };
    });
    await h.run();
    return { h, app };
  }

  it.each<[CliSignal, 0 | 2, number]>([
    ["SIGINT", 0, 0],
    ["SIGTERM", 0, 0],
    ["SIGINT", 2, 2],
    ["SIGTERM", 2, 2],
  ])("first %s calls stop() once; stop() resolving %i exits %i", async (signal, stopCode, expected) => {
    const { h, app } = await started({ stop: async () => stopCode });
    h.emit(signal);
    await flush();
    expect(app.stopCalls).toBe(1);
    expect(h.exits).toEqual([expected]);
  });

  it("stop() that rejects maps to exit 2 and prints only the error name", async () => {
    const { h } = await started({
      stop: async () => {
        throw new Error(`boom ${SECRET_DB_PATH}`);
      },
    });
    h.emit("SIGINT");
    await flush();
    expect(h.exits).toEqual([2]);
    expect(h.output()).not.toContain(SECRET_DB_PATH);
  });

  it("a second signal while stop() is pending exits 2 at once, without calling stop() again or waiting", async () => {
    const stop = deferred<0 | 2>();
    const { h, app } = await started({ stop: () => stop.promise });
    h.emit("SIGINT");
    await flush();
    expect(app.stopCalls).toBe(1);
    expect(h.exits).toEqual([]);

    h.emit("SIGINT");
    expect(h.exits).toEqual([2]);
    expect(app.stopCalls).toBe(1);

    // The held stop() settling later must not produce a second exit.
    stop.resolve(0);
    await flush();
    expect(h.exits).toEqual([2]);
    expect(app.stopCalls).toBe(1);
  });

  it.each<[CliSignal, CliSignal]>([
    ["SIGINT", "SIGTERM"],
    ["SIGTERM", "SIGINT"],
    ["SIGTERM", "SIGTERM"],
  ])("%s then %s during shutdown: one stop(), then immediate exit 2", async (first, second) => {
    const stop = deferred<0 | 2>();
    const { h, app } = await started({ stop: () => stop.promise });
    h.emit(first);
    h.emit(second);
    expect(app.stopCalls).toBe(1);
    expect(h.exits).toEqual([2]);
    h.emit(first);
    stop.resolve(0);
    await flush();
    expect(h.exits).toEqual([2]);
    expect(app.stopCalls).toBe(1);
  });

  it("signals delivered back to back before stop() settles never start shutdown twice", async () => {
    const stop = deferred<0 | 2>();
    const { h, app } = await started({ stop: () => stop.promise });
    h.emit("SIGINT");
    h.emit("SIGTERM");
    h.emit("SIGINT");
    expect(app.stopCalls).toBe(1);
    expect(h.exits).toEqual([2]);
  });

  it("a signal after the shutdown exit was reported does not exit again", async () => {
    const { h, app } = await started();
    h.emit("SIGTERM");
    await flush();
    expect(h.exits).toEqual([0]);
    h.emit("SIGINT");
    expect(h.exits).toEqual([0]);
    expect(app.stopCalls).toBe(1);
  });
});

describe.each<CliProcessEvent>(["uncaughtException", "unhandledRejection"])("unexpected error: %s (Requirement 1.10)", (event) => {
  class SeededError extends Error {}
  const boom = (): SeededError => new SeededError(`SECRET-MESSAGE ${SECRET_KEY_PATH} ${SECRET_DB_PATH}`);

  async function started(control: FakeAppControl = {}): Promise<{ h: Harness; app: FakeApp }> {
    let app!: FakeApp;
    const h = harness((events) => {
      app = fakeApp(events, control);
      return { ok: true, app };
    });
    await h.run();
    return { h, app };
  }

  it("registers before createApp and is removed after a startup failure exit", async () => {
    const h = harness(() => ({ ok: false, error: "identity: not_found" }));
    await h.run();
    expect(h.exits).toEqual([1]);
    expect(h.processHandlerCount(event)).toBe(0);
  });

  it("is also removed after an invalid configuration exit", async () => {
    const h = harness((events) => ({ ok: true, app: fakeApp(events) }));
    await h.run([]);
    expect(h.exits).toEqual([1]);
    expect(h.processHandlerCount(event)).toBe(0);
  });

  it("while createApp is pending: exit 1 once, no stop, and startup does not go on", async () => {
    const created = deferred<CliCreateAppResult>();
    let app!: FakeApp;
    const h = harness((events) => {
      app = fakeApp(events);
      return created.promise;
    });
    const running = h.run();
    await flush();
    expect(h.processHandlerCount(event)).toBe(1);
    h.emitProcess(event, boom());
    expect(h.exits).toEqual([1]);
    expect(h.processHandlerCount(event)).toBe(0);
    created.resolve({ ok: true, app });
    await running;
    await flush();
    expect(h.exits).toEqual([1]);
    expect(app.stopCalls).toBe(0);
    expect(h.events).not.toContain("start");
    expect(CLI_SIGNALS.every((s) => h.handlerCount(s) === 0)).toBe(true);
  });

  it("while start() is pending: exit 1 once, no stop, no signal handlers afterwards", async () => {
    const start = deferred<{ ok: true }>();
    let app!: FakeApp;
    const h = harness((events) => {
      app = fakeApp(events, { start: () => start.promise });
      return { ok: true, app };
    });
    const running = h.run();
    await flush();
    h.emitProcess(event, boom());
    expect(h.exits).toEqual([1]);
    start.resolve({ ok: true });
    await running;
    await flush();
    expect(h.exits).toEqual([1]);
    expect(app.stopCalls).toBe(0);
    expect(CLI_SIGNALS.every((s) => h.handlerCount(s) === 0)).toBe(true);
  });

  it("while running: stop() is called once, then exit 2 even when stop() resolves 0", async () => {
    const stop = deferred<0 | 2>();
    const { h, app } = await started({ stop: () => stop.promise });
    h.emitProcess(event, boom());
    await flush();
    expect(app.stopCalls).toBe(1);
    expect(h.exits).toEqual([]);
    stop.resolve(0);
    await flush();
    expect(h.exits).toEqual([2]);
    expect(app.stopCalls).toBe(1);
    expect(h.processHandlerCount(event)).toBe(0);
  });

  it("during a signal-initiated shutdown: no second stop(), a single exit 2 although stop() resolves 0", async () => {
    const stop = deferred<0 | 2>();
    const { h, app } = await started({ stop: () => stop.promise });
    h.emit("SIGTERM");
    h.emitProcess(event, boom());
    await flush();
    expect(app.stopCalls).toBe(1);
    expect(h.exits).toEqual([]);
    stop.resolve(0);
    await flush();
    expect(h.exits).toEqual([2]);
    expect(app.stopCalls).toBe(1);
  });

  it("a second unexpected error during an error-initiated shutdown waits for the one stop() and exits 2 once", async () => {
    const stop = deferred<0 | 2>();
    const { h, app } = await started({ stop: () => stop.promise });
    h.emitProcess(event, boom());
    h.emitProcess(event, boom());
    h.emitProcess(event === "uncaughtException" ? "unhandledRejection" : "uncaughtException", boom());
    await flush();
    expect(app.stopCalls).toBe(1);
    expect(h.exits).toEqual([]);
    stop.resolve(2);
    await flush();
    expect(h.exits).toEqual([2]);
    expect(app.stopCalls).toBe(1);
  });

  it("a signal during an error-initiated shutdown follows the second-signal rule: exit 2 at once, once", async () => {
    const stop = deferred<0 | 2>();
    const { h, app } = await started({ stop: () => stop.promise });
    h.emitProcess(event, boom());
    h.emit("SIGINT");
    expect(h.exits).toEqual([2]);
    expect(app.stopCalls).toBe(1);
    h.emitProcess(event, boom());
    stop.resolve(0); // late result of the held stop() after the forced exit
    await flush();
    expect(h.exits).toEqual([2]);
    expect(app.stopCalls).toBe(1);
  });

  it("a rejecting stop() after an unexpected error still exits 2 once", async () => {
    const { h } = await started({
      stop: async () => {
        throw boom();
      },
    });
    h.emitProcess(event, boom());
    await flush();
    expect(h.exits).toEqual([2]);
  });

  it("logs only the event name and the constructor name: no message, stack, path or secret", async () => {
    const { h } = await started();
    const error = boom();
    h.emitProcess(event, error);
    await flush();
    const line = [...h.out, ...h.err].map((l) => JSON.parse(l) as Record<string, unknown>).find((r) => r.message === "unexpected process error");
    expect(line).toEqual({ level: "error", message: "unexpected process error", event, errorName: "Error" });
    const text = h.output();
    for (const forbidden of ["SECRET-MESSAGE", SECRET_KEY_PATH, SECRET_DB_PATH, String(error.stack).split("\n")[1] ?? "no-stack"]) {
      expect(text).not.toContain(forbidden);
    }
  });

  it("a non-Error value is logged by its type only", async () => {
    const { h } = await started();
    h.emitProcess(event, `SECRET-MESSAGE ${SECRET_DB_PATH}`);
    await flush();
    expect(h.output()).toContain('"errorName":"string"');
    expect(h.output()).not.toContain("SECRET-MESSAGE");
    expect(h.exits).toEqual([2]);
  });
});

describe("process event registration", () => {
  it("covers exactly uncaughtException and unhandledRejection", () => {
    expect([...CLI_PROCESS_EVENTS]).toEqual(["uncaughtException", "unhandledRejection"]);
  });

  it("importing the module registers no process event handler", async () => {
    vi.resetModules();
    const before = CLI_PROCESS_EVENTS.map((e) => process.listenerCount(e));
    await import("../index.js");
    expect(CLI_PROCESS_EVENTS.map((e) => process.listenerCount(e))).toEqual(before);
  });
});

describe("real createApp", { timeout: 15_000 }, () => {
  interface RealCli {
    exits: number[];
    out: string[];
    err: string[];
    emit(signal: CliSignal): void;
    handlerCount(): number;
    app(): CliApp | undefined;
    /** Resolves with the first exit code. */
    exited: Promise<number>;
    output(): string;
  }

  async function realCli(argv: readonly string[]): Promise<RealCli> {
    const exits: number[] = [];
    const out: string[] = [];
    const err: string[] = [];
    const handlers = new Map<CliSignal, () => void>();
    const exited = deferred<number>();
    let created: CliApp | undefined;
    await runCli({
      argv,
      env: {},
      onSignal: (signal, handler) => {
        handlers.set(signal, handler);
      },
      exit: (code) => {
        exits.push(code);
        exited.resolve(code);
      },
      stdout: (line) => out.push(line),
      stderr: (line) => err.push(line),
      // parseConfig rejects port 0, so the real createApp gets an ephemeral port here, on loopback.
      createApp: async (config, deps) => {
        const result = await createApp({ ...config, port: 0 }, { ...deps, host: "127.0.0.1" });
        if (result.ok) created = result.app;
        return result;
      },
    });
    return {
      exits,
      out,
      err,
      emit: (signal) => handlers.get(signal)?.(),
      handlerCount: () => handlers.size,
      app: () => created,
      exited: exited.promise,
      output: () => [...out, ...err].join("\n"),
    };
  }

  async function paths(): Promise<{ dir: TempDir; keyFilePath: string; dbPath: string; seed: string; nodeId: string }> {
    const dir = await createTempDir();
    dirs.push(dir);
    const id = await createTempIdentity(dir);
    const parsed = JSON.parse(await readFile(id.keyFilePath, "utf8")) as { seed: string; nodeId: string };
    return { dir, keyFilePath: id.keyFilePath, dbPath: dir.file("node.db"), seed: parsed.seed, nodeId: parsed.nodeId };
  }

  it("starts, serves, handles SIGINT with a clean shutdown (exit 0) and closes its server", async () => {
    const p = await paths();
    const cli = await realCli(["--port", "1", "--db", p.dbPath, "--key", p.keyFilePath]);
    const running = cli.app();
    expect(cli.exits).toEqual([]);
    expect(running).toBeDefined();
    expect(cli.handlerCount()).toBe(2);
    const port = running?.port();
    expect(typeof port).toBe("number");

    const listening = cli.out.map((l) => JSON.parse(l) as Record<string, unknown>).find((r) => r.message === "relay agent listening");
    expect(listening).toMatchObject({ nodeId: p.nodeId, host: "127.0.0.1", port });

    const before = await fetch(`http://127.0.0.1:${port}/status`);
    expect(before.status).toBe(200);

    cli.emit("SIGINT");
    expect(await cli.exited).toBe(0);
    expect(cli.exits).toEqual([0]);
    expect(running?.port()).toBeUndefined();
    await expect(fetch(`http://127.0.0.1:${port}/status`)).rejects.toThrow();

    for (const secret of [p.seed, p.keyFilePath, p.dbPath]) expect(cli.output()).not.toContain(secret);
  });

  it("SIGTERM also shuts the real agent down with exit 0", async () => {
    const p = await paths();
    const cli = await realCli(["--port", "1", "--db", p.dbPath, "--key", p.keyFilePath]);
    cli.emit("SIGTERM");
    expect(await cli.exited).toBe(0);
    expect(cli.app()?.port()).toBeUndefined();
  });

  it("a missing key file exits 1 with only the error kind: no key path, no db path", async () => {
    const p = await paths();
    const missing = p.dir.file("missing.key.json");
    const cli = await realCli(["--port", "1", "--db", p.dbPath, "--key", missing]);
    expect(cli.exits).toEqual([1]);
    expect(cli.err.join("\n")).toContain("identity:");
    expect(cli.output()).not.toContain(missing);
    expect(cli.output()).not.toContain(p.dbPath);
    expect(cli.handlerCount()).toBe(0);
  });

  it("a neighbor equal to the local node id exits 1 and prints no key material or paths", async () => {
    const p = await paths();
    const cli = await realCli([
      "--port", "1", "--db", p.dbPath, "--key", p.keyFilePath,
      "--neighbor", `${p.nodeId}=http://peer.invalid`,
    ]);
    expect(cli.exits).toEqual([1]);
    for (const secret of [p.seed, p.keyFilePath, p.dbPath]) expect(cli.output()).not.toContain(secret);
    expect(cli.handlerCount()).toBe(0);
  });
});
