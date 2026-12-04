import type { DrainResult, FinalizeResult } from "./sender-loop.js";

/**
 * Shutdown Coordinator (design section 10, Requirement 14).
 *
 * Owns the Shutdown_Timeout and the order of the shutdown steps:
 *   1. sender.stopScheduling()
 *   2. await fastify.close()
 *   3. await sender.drain(remainingMs)       remainingMs = max(0, deadline - clock())
 *   4. sender.finalizeSettlement()
 *   5. storage.close()                       only when it is provably safe
 *
 * The deadline starts at the first `shutdown()` call and is shared by steps 2 and 3. The timeout is not a hard
 * deadline: it only becomes the budget handed to `drain`, which aborts sender transport work. The coordinator
 * never races `fastify.close()` against a timer; if Fastify is still draining handlers it keeps waiting, so
 * storage is never closed under a running handler (Requirement 14.6).
 *
 * Signal handling (second signal exits 2 immediately) and the startup unwind belong to `index.ts` / `app.ts`
 * (tasks 13.2 and 13.3), not to this module. Nothing here touches `process`.
 *
 * Logs carry cause codes only: never payloads, key material or exception messages.
 */

/** Why a shutdown was not clean. Each recorded cause makes the exit code 2. */
export type ShutdownCause =
  | "forced_abort" // the timeout forced a sender abort (DrainResult.forcedAbort)
  | "unsettled_entries" // Ledger_Entries (including protected ones) still unsettled after the final step
  | "storage_error" // the final step hit a storage error (or threw)
  | "fastify_close_failed" // fastify.close() rejected: handlers not confirmed finished, storage left open
  | "drain_failed" // sender.drain() rejected: sender work not confirmed ended, storage left open
  | "finalize_refused" // finalizeSettlement refused: a sender operation was still active, storage left open
  | "sender_active" // isActive() was still true before closing storage, storage left open
  | "storage_close_failed"; // storage.close() threw

export interface ShutdownResult {
  exitCode: 0 | 2;
  causes: ShutdownCause[];
}

/** Structural views of the collaborators so tests can use fakes. */
export interface ShutdownFastify {
  close(): Promise<unknown>;
}

export interface ShutdownSender {
  stopScheduling(): void;
  drain(timeoutMs: number): Promise<DrainResult>;
  finalizeSettlement(): FinalizeResult;
  isActive(): boolean;
}

export interface ShutdownStorage {
  close(): void;
}

export interface ShutdownLogger {
  info(message: string, fields?: Record<string, unknown>): void;
  warn(message: string, fields?: Record<string, unknown>): void;
  error(message: string, fields?: Record<string, unknown>): void;
}

export interface ShutdownCoordinatorDeps {
  fastify: ShutdownFastify;
  sender: ShutdownSender;
  storage: ShutdownStorage;
  shutdownTimeoutMs: number;
  clock: () => number;
  log: ShutdownLogger;
}

export interface ShutdownCoordinator {
  /** Idempotent: every call, concurrent or later, returns the same promise and never restarts the deadline. */
  shutdown(): Promise<ShutdownResult>;
}

function errorName(error: unknown): string {
  return error instanceof Error ? error.name : typeof error;
}

export function createShutdownCoordinator(deps: ShutdownCoordinatorDeps): ShutdownCoordinator {
  let inFlight: Promise<ShutdownResult> | undefined;

  async function run(deadline: number): Promise<ShutdownResult> {
    const { fastify, sender, storage, clock, log } = deps;
    const causes: ShutdownCause[] = [];
    const record = (cause: ShutdownCause, fields?: Record<string, unknown>): void => {
      causes.push(cause);
      log.error("shutdown cause recorded", { cause, ...fields });
    };

    // 1. No new pass and no new row. Does not abort active work.
    try {
      sender.stopScheduling();
    } catch (error) {
      log.error("stopScheduling threw", { errorName: errorName(error) });
    }

    // 2. Stop accepting connections and wait for active requests. No timer here: see module comment.
    let fastifyClosed = false;
    try {
      await fastify.close();
      fastifyClosed = true;
    } catch (error) {
      record("fastify_close_failed", { errorName: errorName(error) });
    }

    // 3. Wait for sender work with whatever is left of the single budget. 0 aborts active work at once.
    const remainingMs = Math.max(0, deadline - clock());
    let drainResolved = false;
    try {
      const drained = await sender.drain(remainingMs);
      drainResolved = true;
      if (drained.forcedAbort) record("forced_abort", { remainingMs });
    } catch (error) {
      record("drain_failed", { errorName: errorName(error) });
    }

    // 4. Only after drain resolved.
    let finalizeRefused = false;
    if (drainResolved) {
      try {
        const finalized = sender.finalizeSettlement();
        if (finalized.refused) {
          finalizeRefused = true;
          record("finalize_refused");
        } else {
          if (finalized.unsettledEntries > 0) record("unsettled_entries", { unsettledEntries: finalized.unsettledEntries });
          if (finalized.storageError) record("storage_error");
        }
      } catch (error) {
        record("storage_error", { errorName: errorName(error) });
      }
    }

    // 5. Close storage only when no handler and no sender operation can still touch it. Causes alone
    //    (forced abort, unsettled entries, storage error) do not prevent the close (Requirement 14.8).
    const senderActive = sender.isActive();
    if (senderActive) record("sender_active");
    if (fastifyClosed && drainResolved && !finalizeRefused && !senderActive) {
      try {
        storage.close();
      } catch (error) {
        record("storage_close_failed", { errorName: errorName(error) });
      }
    } else {
      log.error("storage left open because shutdown could not confirm that all work ended", {
        fastifyClosed,
        drainResolved,
        finalizeRefused,
        senderActive,
      });
    }

    const exitCode = causes.length === 0 ? 0 : 2;
    log.info("shutdown finished", { exitCode, causes });
    return { exitCode, causes };
  }

  return {
    shutdown(): Promise<ShutdownResult> {
      if (inFlight === undefined) {
        // The deadline starts here, before step 1, and is never recomputed.
        const deadline = deps.clock() + deps.shutdownTimeoutMs;
        inFlight = run(deadline).catch((error: unknown): ShutdownResult => {
          // run() handles every expected failure itself; this keeps the promise settled if it did not.
          deps.log.error("shutdown failed unexpectedly", { errorName: errorName(error) });
          return { exitCode: 2, causes: ["storage_error"] };
        });
      }
      return inFlight;
    },
  };
}
