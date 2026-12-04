import { afterEach, describe, expect, it, vi } from "vitest";
import { createShutdownCoordinator, type ShutdownResult } from "../shutdown.js";
import type { DrainResult, FinalizeResult } from "../sender-loop.js";
import type { TransportResult } from "../transport.js";
import { createManualClock, type ManualClock } from "./helpers/manual-clock.js";
import { createRecordingLogger, type RecordingLogger } from "./helpers/recording-logger.js";
import { SECRET_PAYLOAD, createSenderHarness, type SenderHarness } from "./helpers/sender-harness.js";

/**
 * Task 12.1 acceptance tests (the plan places the coordinator tests in this file under task 12.2).
 * Fakes record an ordered event log; promises are held with deferreds, no sleeps.
 */

interface Deferred<T> {
  promise: Promise<T>;
  resolve(value: T): void;
  reject(error: unknown): void;
}

function deferred<T>(): Deferred<T> {
  let resolve!: (value: T) => void;
  let reject!: (error: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

const CLEAN_FINALIZE: FinalizeResult = { refused: false, unsettledEntries: 0, recoveryRan: true, storageError: false };

interface Rig {
  events: string[];
  clock: ManualClock;
  log: RecordingLogger;
  drainArgs: number[];
  active: { value: boolean };
  /** Hooks a test may replace. */
  fastifyClose: () => Promise<void>;
  drain: () => Promise<DrainResult>;
  finalize: () => FinalizeResult;
  storageClose: () => void;
  coordinator: ReturnType<typeof createShutdownCoordinator>;
}

function rig(shutdownTimeoutMs = 5000): Rig {
  const events: string[] = [];
  const clock = createManualClock(1_000);
  const log = createRecordingLogger();
  const drainArgs: number[] = [];
  const active = { value: false };
  const r = {
    events,
    clock,
    log,
    drainArgs,
    active,
    fastifyClose: async (): Promise<void> => undefined,
    drain: async (): Promise<DrainResult> => ({ forcedAbort: false }),
    finalize: (): FinalizeResult => CLEAN_FINALIZE,
    storageClose: (): void => undefined,
  } as Rig;
  r.coordinator = createShutdownCoordinator({
    shutdownTimeoutMs,
    clock: clock.now,
    log,
    fastify: {
      close: async () => {
        events.push("fastify.close");
        await r.fastifyClose();
        events.push("fastify.closed");
      },
    },
    sender: {
      stopScheduling: () => void events.push("stopScheduling"),
      drain: async (ms) => {
        events.push("drain");
        drainArgs.push(ms);
        const result = await r.drain();
        events.push("drain.resolved");
        return result;
      },
      finalizeSettlement: () => {
        events.push("finalizeSettlement");
        return r.finalize();
      },
      isActive: () => active.value,
    },
    storage: {
      close: () => {
        events.push("storage.close");
        r.storageClose();
      },
    },
  });
  return r;
}

const flush = async (): Promise<void> => {
  for (let i = 0; i < 10; i++) await Promise.resolve();
};

describe("order and exit codes", () => {
  it("runs the steps in the fixed order and exits 0 when nothing went wrong", async () => {
    const r = rig();
    const result = await r.coordinator.shutdown();
    expect(result).toEqual<ShutdownResult>({ exitCode: 0, causes: [] });
    expect(r.events).toEqual([
      "stopScheduling",
      "fastify.close",
      "fastify.closed",
      "drain",
      "drain.resolved",
      "finalizeSettlement",
      "storage.close",
    ]);
  });

  it("forced abort => 2, storage still closed", async () => {
    const r = rig();
    r.drain = async () => ({ forcedAbort: true });
    const result = await r.coordinator.shutdown();
    expect(result).toEqual({ exitCode: 2, causes: ["forced_abort"] });
    expect(r.events.at(-1)).toBe("storage.close");
  });

  it("unsettled (including protected) entries => 2, storage still closed", async () => {
    const r = rig();
    r.finalize = () => ({ ...CLEAN_FINALIZE, recoveryRan: false, unsettledEntries: 2 });
    const result = await r.coordinator.shutdown();
    expect(result).toEqual({ exitCode: 2, causes: ["unsettled_entries"] });
    expect(r.events.at(-1)).toBe("storage.close");
  });

  it("storageError from the final step => 2, storage still closed", async () => {
    const r = rig();
    r.finalize = () => ({ ...CLEAN_FINALIZE, recoveryRan: false, storageError: true });
    const result = await r.coordinator.shutdown();
    expect(result).toEqual({ exitCode: 2, causes: ["storage_error"] });
    expect(r.events.at(-1)).toBe("storage.close");
  });

  it("a throwing storage.close is recorded as a cause and never thrown", async () => {
    const r = rig();
    r.storageClose = () => {
      throw new Error("disk says SECRET-EXCEPTION-TEXT");
    };
    const result = await r.coordinator.shutdown();
    expect(result).toEqual({ exitCode: 2, causes: ["storage_close_failed"] });
    expect(r.log.contains("SECRET-EXCEPTION-TEXT")).toBe(false);
  });
});

describe("budget", () => {
  it("passes deadline - now to drain, measured from the first request", async () => {
    const r = rig(5000);
    r.fastifyClose = async () => {
      r.clock.advance(1200);
    };
    await r.coordinator.shutdown();
    expect(r.drainArgs).toEqual([3800]);
  });

  it("calls drain(0) when Fastify consumed the whole budget, and when it overshot", async () => {
    const exact = rig(5000);
    exact.fastifyClose = async () => void exact.clock.advance(5000);
    await exact.coordinator.shutdown();
    expect(exact.drainArgs).toEqual([0]);

    const over = rig(5000);
    over.fastifyClose = async () => void over.clock.advance(9000);
    await over.coordinator.shutdown();
    expect(over.drainArgs).toEqual([0]);
  });

  it("a repeated or concurrent request returns the same run and does not reset the deadline", async () => {
    const r = rig(5000);
    const gate = deferred<void>();
    r.fastifyClose = () => gate.promise;
    const first = r.coordinator.shutdown();
    r.clock.advance(2000);
    const second = r.coordinator.shutdown(); // concurrent, later clock
    expect(second).toBe(first);
    r.clock.advance(1000);
    gate.resolve();
    const [a, b] = await Promise.all([first, second]);
    expect(a).toBe(b);
    expect(r.drainArgs).toEqual([2000]); // 5000 - 3000, not 5000 - 1000
    const third = await r.coordinator.shutdown(); // after completion
    expect(third).toBe(a);
    expect(r.events.filter((e) => e === "storage.close")).toHaveLength(1);
    expect(r.events.filter((e) => e === "stopScheduling")).toHaveLength(1);
    expect(r.drainArgs).toHaveLength(1);
  });
});

describe("storage is closed only when nothing can still use it", () => {
  it("waits for a slow Fastify close past the deadline; no hard deadline", async () => {
    const r = rig(5000);
    const gate = deferred<void>();
    r.fastifyClose = () => gate.promise;
    const pending = r.coordinator.shutdown();
    r.clock.advance(60_000); // far beyond shutdownTimeoutMs
    await flush();
    expect(r.events).toEqual(["stopScheduling", "fastify.close"]);
    expect(r.events).not.toContain("storage.close");
    gate.resolve();
    const result = await pending;
    expect(r.drainArgs).toEqual([0]);
    expect(r.events.indexOf("storage.close")).toBeGreaterThan(r.events.indexOf("fastify.closed"));
    expect(result.exitCode).toBe(0);
  });

  it("does not finalize or close storage until drain resolved", async () => {
    const r = rig();
    const gate = deferred<DrainResult>();
    r.drain = () => gate.promise;
    const pending = r.coordinator.shutdown();
    await flush();
    expect(r.events).toEqual(["stopScheduling", "fastify.close", "fastify.closed", "drain"]);
    gate.resolve({ forcedAbort: false });
    await pending;
    expect(r.events.slice(-3)).toEqual(["drain.resolved", "finalizeSettlement", "storage.close"]);
  });

  it("does not close storage while the sender is still active", async () => {
    const r = rig();
    r.active.value = true;
    const result = await r.coordinator.shutdown();
    expect(r.events).not.toContain("storage.close");
    expect(result).toEqual({ exitCode: 2, causes: ["sender_active"] });
  });

  it("finalizeSettlement refusal is a cause and leaves storage open", async () => {
    const r = rig();
    r.finalize = () => ({ refused: true, unsettledEntries: 0, recoveryRan: false, storageError: false });
    const result = await r.coordinator.shutdown();
    expect(result).toEqual({ exitCode: 2, causes: ["finalize_refused"] });
    expect(r.events).not.toContain("storage.close");
  });

  it("a rejecting Fastify close is handled: still drains and finalizes, leaves storage open, exits 2", async () => {
    const r = rig();
    r.fastifyClose = () => Promise.reject(new Error("SECRET-EXCEPTION-TEXT"));
    const result = await r.coordinator.shutdown();
    expect(result).toEqual({ exitCode: 2, causes: ["fastify_close_failed"] });
    expect(r.events).toContain("drain");
    expect(r.events).toContain("finalizeSettlement");
    expect(r.events).not.toContain("storage.close");
    expect(r.log.contains("SECRET-EXCEPTION-TEXT")).toBe(false);
  });

  it("a rejecting drain never reaches finalize or storage.close and never throws out", async () => {
    const r = rig();
    r.drain = () => Promise.reject(new Error("boom"));
    const result = await r.coordinator.shutdown();
    expect(result).toEqual({ exitCode: 2, causes: ["drain_failed"] });
    expect(r.events).not.toContain("finalizeSettlement");
    expect(r.events).not.toContain("storage.close");
  });
});

describe("coordinator robustness (task 12.2 audit gaps)", () => {
  /** Builds a coordinator over fakes that may throw, to exercise the defensive paths of shutdown.ts. */
  function custom(parts: {
    stopScheduling?: () => void;
    finalize?: () => FinalizeResult;
    log?: RecordingLogger;
    clock?: ManualClock;
    shutdownTimeoutMs?: number;
  }) {
    const events: string[] = [];
    const drainArgs: number[] = [];
    const clock = parts.clock ?? createManualClock(1_000);
    const log = parts.log ?? createRecordingLogger();
    const coordinator = createShutdownCoordinator({
      shutdownTimeoutMs: parts.shutdownTimeoutMs ?? 5000,
      clock: clock.now,
      log,
      fastify: { close: async () => void events.push("fastify.close") },
      sender: {
        stopScheduling: () => {
          events.push("stopScheduling");
          parts.stopScheduling?.();
        },
        drain: async (ms) => {
          events.push("drain");
          drainArgs.push(ms);
          return { forcedAbort: false };
        },
        finalizeSettlement: () => {
          events.push("finalizeSettlement");
          return parts.finalize?.() ?? CLEAN_FINALIZE;
        },
        isActive: () => false,
      },
      storage: { close: () => void events.push("storage.close") },
    });
    return { coordinator, events, drainArgs, log, clock };
  }

  it("the deadline starts at the first shutdown() call, before stopScheduling, not when fastify.close begins", async () => {
    const clock = createManualClock(1_000);
    const c = custom({ clock, shutdownTimeoutMs: 5000, stopScheduling: () => void clock.advance(700) });
    await c.coordinator.shutdown();
    expect(c.drainArgs).toEqual([4300]); // 5000 - 700 spent before fastify.close, not 5000
  });

  it("a throwing stopScheduling is logged by name only and the remaining steps still run in order", async () => {
    const c = custom({
      stopScheduling: () => {
        throw new TypeError("SECRET-EXCEPTION-TEXT");
      },
    });
    const result = await c.coordinator.shutdown();
    expect(result).toEqual({ exitCode: 0, causes: [] });
    expect(c.events).toEqual(["stopScheduling", "fastify.close", "drain", "finalizeSettlement", "storage.close"]);
    expect(c.log.contains("SECRET-EXCEPTION-TEXT")).toBe(false);
    expect(c.log.contains("TypeError")).toBe(true);
  });

  it("a throwing finalizeSettlement is a storage_error cause, never thrown, storage still closed, no exception text logged", async () => {
    const c = custom({
      finalize: () => {
        throw new Error("SECRET-EXCEPTION-TEXT");
      },
    });
    const result = await c.coordinator.shutdown();
    expect(result).toEqual({ exitCode: 2, causes: ["storage_error"] });
    expect(c.events.at(-1)).toBe("storage.close");
    expect(c.log.contains("SECRET-EXCEPTION-TEXT")).toBe(false);
  });

  it("a refused finalize records only finalize_refused even when it reports unsettled entries", async () => {
    const c = custom({ finalize: () => ({ refused: true, unsettledEntries: 3, recoveryRan: false, storageError: false }) });
    const result = await c.coordinator.shutdown();
    expect(result).toEqual({ exitCode: 2, causes: ["finalize_refused"] });
    expect(c.events).not.toContain("storage.close");
  });

  it("several causes are all recorded and storage is still closed once", async () => {
    const r = rig();
    r.drain = async () => ({ forcedAbort: true });
    r.finalize = () => ({ refused: false, unsettledEntries: 1, recoveryRan: false, storageError: true });
    const result = await r.coordinator.shutdown();
    expect(result).toEqual({ exitCode: 2, causes: ["forced_abort", "unsettled_entries", "storage_error"] });
    expect(r.events.filter((e) => e === "storage.close")).toHaveLength(1);
  });

  it("an exception message from drain or Fastify close never reaches a log", async () => {
    const r = rig();
    r.drain = () => Promise.reject(new Error("SECRET-EXCEPTION-TEXT"));
    await r.coordinator.shutdown();
    expect(r.log.contains("SECRET-EXCEPTION-TEXT")).toBe(false);
    expect(r.log.contains("drain_failed")).toBe(true);
  });

  it("shutdown() never rejects even if the logger itself throws", async () => {
    const log = createRecordingLogger();
    const throwing = {
      ...log,
      info: () => {
        throw new Error("logger down");
      },
      warn: log.warn,
      error: log.error,
    };
    const c = custom({ log: throwing as unknown as RecordingLogger });
    await expect(c.coordinator.shutdown()).resolves.toEqual({ exitCode: 2, causes: ["storage_error"] });
  });
});

describe("real SenderLoop and SQLite storage", () => {
  let h: SenderHarness | undefined;
  afterEach(async () => {
    vi.useRealTimers();
    await h?.cleanup();
    h = undefined;
  });

  function realCoordinator(harness: SenderHarness, events: string[], onFastifyClose?: () => void, beforeStorageClose?: () => void) {
    const loop = harness.loop;
    return createShutdownCoordinator({
      shutdownTimeoutMs: 5000,
      clock: harness.clock.now,
      log: harness.logger,
      fastify: {
        close: async () => {
          events.push("fastify.close");
          onFastifyClose?.();
        },
      },
      sender: {
        stopScheduling: () => {
          events.push("stopScheduling");
          loop.stopScheduling();
        },
        drain: async (ms) => {
          events.push("drain");
          return loop.drain(ms);
        },
        finalizeSettlement: () => {
          events.push("finalizeSettlement");
          return loop.finalizeSettlement();
        },
        isActive: () => loop.isActive(),
      },
      storage: {
        close: () => {
          events.push("storage.close");
          beforeStorageClose?.();
          harness.real.close();
        },
      },
    });
  }

  it("clean stop after a delivered pass exits 0 and leaves no row in_flight", async () => {
    h = await createSenderHarness();
    const b = h.enqueue();
    await h.loop.runPass();
    const events: string[] = [];
    let stateAtClose = "";
    const harness = h;
    const result = await realCoordinator(h, events, undefined, () => (stateAtClose = harness.row(b).state)).shutdown();
    expect(result).toEqual({ exitCode: 0, causes: [] });
    expect(stateAtClose).not.toBe("in_flight");
    expect(stateAtClose).not.toBe("pending");
    expect(events).toEqual(["stopScheduling", "fastify.close", "drain", "finalizeSettlement", "storage.close"]);
    expect(h.logger.contains(SECRET_PAYLOAD)).toBe(false);
  });

  it("a protected entry that cannot settle exits 2, leaves the row in_flight and never calls recoverInFlight", async () => {
    h = await createSenderHarness();
    const b = h.enqueue();
    h.fs.fail("appendForwardingHistory", { always: true });
    await h.loop.runPass();
    const events: string[] = [];
    let stateAtClose = "";
    const harness = h;
    const result = await realCoordinator(h, events, undefined, () => (stateAtClose = harness.row(b).state)).shutdown();
    expect(stateAtClose).toBe("in_flight");
    expect(result.exitCode).toBe(2);
    expect(result.causes).toContain("unsettled_entries");
    expect(events.at(-1)).toBe("storage.close");
    expect(h.fs.callCount("recoverInFlight")).toBe(0);
    expect(h.ledger.isUnsettled(b.messageId)).toBe(true);
  });

  it("a failing listOutgoing scan at the final step exits 2 with storage_error, never calls recoverInFlight, and storage still closes", async () => {
    h = await createSenderHarness();
    h.enqueue();
    await h.loop.runPass();
    h.fs.fail("listOutgoing", { always: true });
    const events: string[] = [];
    const harness = h;
    let closed = false;
    const result = await realCoordinator(h, events, undefined, () => (closed = true)).shutdown();
    expect(result.exitCode).toBe(2);
    expect(result.causes).toContain("storage_error");
    expect(closed).toBe(true);
    expect(events.at(-1)).toBe("storage.close");
    expect(harness.fs.callCount("recoverInFlight")).toBe(0);
  });

  it("a send held past the budget is aborted by drain(0): row pending, exit 2", async () => {
    h = await createSenderHarness();
    const b = h.enqueue();
    h.setTransport(
      (call) =>
        new Promise<TransportResult>((resolve) => {
          call.opts?.shutdownSignal?.addEventListener("abort", () => resolve({ ok: false, kind: "aborted_by_shutdown" }), {
            once: true,
          });
        }),
    );
    const pass = h.loop.runPass();
    await vi.waitFor(() => expect(h?.calls).toHaveLength(1));
    const harness = h;
    const events: string[] = [];
    let stateAtClose = "";
    let attemptsAtClose = -1;
    const result = await realCoordinator(harness, events, () => harness.clock.advance(5000), () => {
      const row = harness.row(b);
      stateAtClose = row.state;
      attemptsAtClose = row.attemptCount;
    }).shutdown();
    await pass;
    expect(stateAtClose).toBe("pending");
    expect(attemptsAtClose).toBe(0);
    expect(result.exitCode).toBe(2);
    expect(result.causes).toContain("forced_abort");
    expect(events.at(-1)).toBe("storage.close");
  });
});
