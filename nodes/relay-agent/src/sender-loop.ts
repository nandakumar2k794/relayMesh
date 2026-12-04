import { validateDeliveryReceipt } from "@relaymesh/core";
import type {
  Bundle,
  DeliveryReceipt,
  MessageId,
  NodeId,
  OutgoingQueueRow,
  OutgoingStatePatch,
  Storage,
} from "@relaymesh/core";
import type { AgentConfig } from "./config.js";
import type { NeighborRegistry } from "./neighbor-registry.js";
import type { LedgerEntry, OutcomeLedger, SettlementOpName } from "./outcome-ledger.js";
import { guardedRecoverInFlight, type GuardedRecoveryResult } from "./recovery.js";
import type { TransportFailureReason, sendBundle } from "./transport.js";

/**
 * Sender_Loop: one pass (Settlement retry, Safe_Recovery step 2, deferred recovery step 2b, then new
 * sends), Settlement of the send outcome, failure classification and backoff, and timer scheduling.
 *
 * Every global reset of `in_flight` rows goes through `guardedRecoverInFlight` in recovery.ts with the
 * predicate `() => this.isActive()`. Steps 2 and 2b run between operations (the Settlement retry has
 * ended and no new row has started), and they are not counted as Sender_Operations, so the predicate
 * means "no OTHER Sender_Operation is active".
 *
 * Shutdown (design section 7, Requirements 5.16 to 5.18, 14.3, 14.4): `stopScheduling`, `drain` and
 * `finalizeSettlement` are three separate steps driven by the Shutdown_Coordinator. The loop owns an
 * internal Shutdown_Signal (an AbortController created with the loop and passed to the transport as
 * `shutdownSignal`) but no shutdown timer: `drain(timeoutMs)` only uses the budget it is given.
 *
 * What "active" means. `isActive()` is true only inside a transport call or a Settlement, so it is false
 * between operations while a pass is still running (between rows, in the microtask gaps after a send
 * returns, and around the synchronous steps of a pass). Shutdown therefore tracks the WHOLE pass promise
 * (`currentPass`) as well: `drain` waits for it and `finalizeSettlement` refuses while it exists.
 *
 * Stop semantics. `stopScheduling` is permanent. Steps 1, 2, 2b and `listPendingOutgoing` of a pass run
 * synchronously inside the `runPass()` call, so they are never half-done when a stop arrives: by the time
 * anyone can call `stopScheduling` they have finished. A stop can only land in step 3 (during a send, or
 * between the awaits of a row). The row being processed finishes: its outcome is recorded and settled, a
 * Settlement already in progress is never interrupted, and storage calls are never aborted. No further row
 * and no further `in_flight` update starts. After a stop `runPass()` does not start a pass (it returns the
 * running pass if one exists), so no Settlement retry or recovery step runs in a later pass either.
 *
 * `done` means hop-level receipt only. No Destination_Receipt exists in this phase.
 * Logs carry `messageId`, node ids, states, counts and reasons. They never carry a Bundle payload.
 */

/** Minimal logger used by the Sender_Loop. Fields must never contain payloads or key material. */
export interface SenderLogger {
  info(message: string, fields?: Record<string, unknown>): void;
  warn(message: string, fields?: Record<string, unknown>): void;
  error(message: string, fields?: Record<string, unknown>): void;
}

export type SenderConfig = Pick<
  AgentConfig,
  "sendTimeoutMs" | "pollIntervalMs" | "backoffBaseMs" | "backoffMaxMs" | "maxAttempts"
>;

export type BackoffConfig = Pick<AgentConfig, "backoffBaseMs" | "backoffMaxMs">;

/** Why a send was recorded as failed. Extends the transport reasons with sender-side causes. */
export type SendFailureReason = TransportFailureReason | "internal_error" | "bundle_unavailable";

/** `backoffDelay(n) = min(backoffBaseMs * 2^(n-1), backoffMaxMs)` for the incremented attempt count `n >= 1`. */
export function backoffDelay(n: number, config: BackoffConfig): number {
  const exponent = Math.max(0, n - 1);
  return Math.min(config.backoffBaseMs * 2 ** exponent, config.backoffMaxMs);
}

export interface FailureInput {
  /** `attemptCount` of the row before this failure. */
  attemptCount: number;
  kind: "temporary" | "permanent";
  /** Time at which the failure is recorded. */
  now: number;
  config: Pick<AgentConfig, "backoffBaseMs" | "backoffMaxMs" | "maxAttempts">;
}

/**
 * Pure failure classifier (Requirements 5.5, 5.6, 5.7). Increments `attemptCount` once.
 * A permanent failure, or a temporary one that reaches `maxAttempts`, gives state `failed`
 * and leaves `nextAttemptAt` out of the patch (unchanged). Otherwise the row returns to `pending`
 * with `nextAttemptAt = now + backoffDelay(attemptCount + 1)`.
 */
export function classifyFailure(input: FailureInput): OutgoingStatePatch {
  const attemptCount = input.attemptCount + 1;
  if (input.kind === "permanent" || attemptCount >= input.config.maxAttempts) {
    return { state: "failed", attemptCount };
  }
  return { state: "pending", attemptCount, nextAttemptAt: input.now + backoffDelay(attemptCount, input.config) };
}

/** Result of `drain` (design section 7). */
export interface DrainResult {
  /** True when the caller's budget expired while a send was in progress and the Shutdown_Signal was fired. */
  forcedAbort: boolean;
}

/** Result of `finalizeSettlement` (design section 7). */
export interface FinalizeResult {
  /** True when called while a pass or a Sender_Operation was still running: nothing was done. */
  refused: boolean;
  /** Ledger_Entries still unsettled after the final retry (protected entries included). */
  unsettledEntries: number;
  /** Whether `recoverInFlight` was called (through the guard) during the final step. */
  recoveryRan: boolean;
  /** Any Node_Storage error during the final step. */
  storageError: boolean;
}

export interface SenderLoopDeps {
  storage: Storage;
  neighbors: NeighborRegistry;
  ledger: OutcomeLedger;
  transport: typeof sendBundle;
  clock: () => number;
  config: SenderConfig;
  log: SenderLogger;
}

/**
 * Max_Settlement_Passes (glossary): a constant, not a config value. It is only the recovery-eligibility
 * threshold for an unprotected entry: `unsettledPasses` reaches it at the Settlement retry of pass 3 (the
 * creating pass counts as pass 1) and recovery is first attempted in that pass. It does not suppress or
 * delay the error log of a failed settlement pass, and it never authorizes retiring or resending a
 * Protected_Entry.
 */
export const MAX_SETTLEMENT_PASSES = 3;

type RecoveryOrigin = "safe_recovery" | "deferred_recovery";

/**
 * "Intended final state" (design section 7): `done` for a success entry. For a failure entry it is the
 * stored patch: `state`, `attemptCount` and, when the patch carries one, `nextAttemptAt`.
 */
function showsIntendedFinalState(rows: readonly OutgoingQueueRow[], entry: LedgerEntry): boolean {
  const row = rows.find((r) => r.messageId === entry.messageId);
  if (row === undefined) return false;
  if (entry.outcome.kind === "success") return row.state === "done";
  const patch = entry.outcome.patch;
  if (row.state !== patch.state) return false;
  if (patch.attemptCount !== undefined && row.attemptCount !== patch.attemptCount) return false;
  if (patch.nextAttemptAt !== undefined && row.nextAttemptAt !== patch.nextAttemptAt) return false;
  return true;
}

/** Same acceptance test the transport and the Recovery_Module apply to a hop receipt (design sections 5 and 6a). */
function isHopReceiptFrom(candidate: unknown, messageId: MessageId, issuer: NodeId): boolean {
  const validated = validateDeliveryReceipt(candidate);
  return (
    validated.ok &&
    validated.value.receiptType === "hop" &&
    validated.value.messageId === messageId &&
    validated.value.issuingNodeId === issuer
  );
}

const SUCCESS_OPS: readonly SettlementOpName[] = ["receiptPersistence", "historyPersistence", "stateUpdate"];
const FAILURE_OPS: readonly SettlementOpName[] = ["stateUpdate"];

/** What is remembered to log a row when its failure patch finally reaches storage. */
interface FailureContext {
  neighborNodeId: NodeId;
  reason: SendFailureReason;
}

export class SenderLoop {
  private readonly deps: SenderLoopDeps;
  private currentPass: Promise<void> | undefined;
  private timer: ReturnType<typeof setTimeout> | undefined;
  private started = false;
  private schedulingStopped = false;
  private recoveryDeferred = false;
  private activeOperations = 0;
  /** Transport calls in progress (a subset of `activeOperations`). */
  private sendsInProgress = 0;
  /** The Shutdown_Signal: fired only by `drain` when the caller's budget expires. */
  private readonly shutdownController = new AbortController();
  /** Monotonic counters, compared before and after the final step or a drain. */
  private storageErrors = 0;
  private recoveriesRan = 0;
  private abortedSends = 0;
  private readonly failureContexts = new Map<MessageId, FailureContext>();

  constructor(deps: SenderLoopDeps) {
    this.deps = deps;
  }

  /**
   * Arms the pass timer. The first pass runs on the next timer tick; each following pass is armed
   * `pollIntervalMs` after the previous pass finished, so two passes never overlap. Idempotent.
   * Does nothing after `stopScheduling`.
   */
  start(): void {
    if (this.started || this.schedulingStopped) return;
    this.started = true;
    this.arm(0);
  }

  /**
   * Clears the timer and sets the scheduling-stopped flag, permanently. Synchronous and idempotent. Does not
   * wait for or abort active work: the row being processed finishes, no further row starts (Requirement 14.1).
   */
  stopScheduling(): void {
    this.schedulingStopped = true;
    if (this.timer !== undefined) {
      clearTimeout(this.timer);
      this.timer = undefined;
    }
  }

  /**
   * Called once by startup when global recovery was skipped because protected entries remained. Sets
   * Recovery_Deferred, which makes each pass run step 2b. Any successful guarded recovery clears it.
   */
  markRecoveryDeferred(): void {
    this.recoveryDeferred = true;
  }

  /** True while Recovery_Deferred is set. */
  isRecoveryDeferred(): boolean {
    return this.recoveryDeferred;
  }

  /** True while a transport call or a Settlement is in progress. */
  isActive(): boolean {
    return this.activeOperations > 0;
  }

  /**
   * Pass step 1. Synchronous and never calls the transport. For every unsettled ledger entry it resumes
   * at the first `pending` operation, stops at the first error, retires an entry whose operations all
   * completed and counts one unsettled pass for each entry that remains unsettled (Requirements 12.3,
   * 12.4, 12.6).
   */
  retrySettlement(): void {
    for (const entry of this.deps.ledger.unsettledEntries()) {
      let settled = false;
      try {
        settled = this.settleEntry(entry.messageId);
      } catch (error) {
        this.deps.log.error("settlement retry threw", { messageId: entry.messageId, errorName: errorName(error) });
      }
      if (!settled) this.countFailedPass(entry.messageId);
    }
  }

  /**
   * Pass accounting (Requirements 12.8, 12.13): called exactly once per pass for an entry that is still
   * unsettled after that pass's Settlement attempt. Step 1 calls it for the retry of an existing entry;
   * step 3 calls it for the immediate attempt of an entry created in that pass (the creating pass counts
   * as pass 1, and the entry is not retried again in step 1 of the same pass). It increments
   * `unsettledPasses` and logs one error with `messageId`, `unsettledPasses` and `protected` only, from the
   * first failed pass on. `MAX_SETTLEMENT_PASSES` does not gate this log.
   */
  private countFailedPass(messageId: MessageId): void {
    const { ledger, log } = this.deps;
    if (!ledger.isUnsettled(messageId)) return;
    const unsettledPasses = ledger.recordUnsettledPass(messageId);
    log.error("settlement still failing", {
      messageId,
      unsettledPasses,
      protected: ledger.isProtected(messageId),
    });
  }

  /**
   * Runs one pass. A call made while a pass is running returns that pass instead of starting a second one.
   * Never rejects: every failure inside a pass is logged and absorbed.
   */
  runPass(): Promise<void> {
    if (this.currentPass !== undefined) return this.currentPass;
    // After a stop no pass starts: no storage call and no transport call (Requirement 14.1).
    if (this.schedulingStopped) return Promise.resolve();
    const pass: Promise<void> = this.doPass()
      .catch((error: unknown) => {
        this.deps.log.error("sender pass failed unexpectedly", { errorName: errorName(error) });
      })
      .finally(() => {
        if (this.currentPass === pass) this.currentPass = undefined;
      });
    this.currentPass = pass;
    return pass;
  }

  // ---------------------------------------------------------------------------------------------
  // Shutdown

  /**
   * Waits for the running pass, and with it every Sender_Operation, to end. Call `stopScheduling()` first
   * (the Shutdown_Coordinator does), otherwise the pass may keep starting rows until it runs out of them.
   *
   * `timeoutMs` is the remaining budget supplied by the caller. The loop owns no shutdown timer of its own
   * (this one only carries the caller's budget). When it elapses while the pass is still running, the
   * Shutdown_Signal is fired and the aborted send is awaited; nothing else is interrupted, and a
   * Settlement in progress is synchronous and always completes. `timeoutMs <= 0` fires the signal at once
   * when a pass is running. A drain that finishes in time never fires the signal. Safe to call repeatedly.
   *
   * `forcedAbort` is true when the signal was fired while a transport call was in progress, or when a send
   * of this pass then ended as `aborted_by_shutdown`.
   */
  async drain(timeoutMs: number): Promise<DrainResult> {
    if (this.currentPass === undefined) return { forcedAbort: false };

    const abortedBefore = this.abortedSends;
    let sendWasActive = false;
    const fire = (): void => {
      if (this.currentPass === undefined) return;
      sendWasActive = this.sendsInProgress > 0;
      this.shutdownController.abort();
    };

    let timer: ReturnType<typeof setTimeout> | undefined;
    if (timeoutMs <= 0) fire();
    else timer = setTimeout(fire, timeoutMs);
    try {
      // `isActive()` is false between operations, so the pass promise is what is awaited.
      while (this.currentPass !== undefined) await this.currentPass;
    } finally {
      if (timer !== undefined) clearTimeout(timer);
    }
    return { forcedAbort: sendWasActive || this.abortedSends > abortedBefore };
  }

  /**
   * Final shutdown step, valid after `drain` resolved. Synchronous because every Node_Storage call is.
   *
   * Refuses (`refused: true`, no storage call) while a pass or a Sender_Operation is still running, so it can
   * never race a storage write of the pass. Otherwise: one Settlement retry (every failed attempt counts one
   * unsettled pass and logs at error level, as in any pass), then `safeRecoveryStep(true)` with the pass gate
   * lifted. That step calls the guard only now, with `() => isActive()`, and the guard still refuses while a
   * protected entry exists. An empty or fully settled ledger still reaches the guard (decision table row 10),
   * which restores a row left `in_flight` by a failed targeted restore. A protected entry is never retired,
   * resent or recovered here.
   *
   * Marks the loop stopped for good (no timer, no pass can start afterwards), so the loop touches no storage
   * after this returns. Never throws. Repeated calls are safe; each repeats the retry and the guarded step.
   */
  finalizeSettlement(): FinalizeResult {
    const { ledger, log } = this.deps;
    this.stopScheduling();
    if (this.currentPass !== undefined || this.isActive()) {
      return { refused: true, unsettledEntries: ledger.unsettledEntries().length, recoveryRan: false, storageError: false };
    }

    const errorsBefore = this.storageErrors;
    const recoveriesBefore = this.recoveriesRan;
    let threw = false;
    try {
      this.retrySettlement();
    } catch (error) {
      threw = true;
      log.error("final settlement retry threw", { errorName: errorName(error) });
    }
    try {
      this.safeRecoveryStep(true);
    } catch (error) {
      threw = true;
      log.error("final safe recovery step threw", { errorName: errorName(error) });
    }
    return {
      refused: false,
      unsettledEntries: ledger.unsettledEntries().length,
      recoveryRan: this.recoveriesRan > recoveriesBefore,
      storageError: threw || this.storageErrors > errorsBefore,
    };
  }

  // ---------------------------------------------------------------------------------------------
  // Scheduling

  private arm(delayMs: number): void {
    if (this.schedulingStopped) return;
    this.timer = setTimeout(() => {
      this.timer = undefined;
      void this.runPass().finally(() => this.arm(this.deps.config.pollIntervalMs));
    }, delayMs);
  }

  // ---------------------------------------------------------------------------------------------
  // Pass

  private async doPass(): Promise<void> {
    const { storage, log } = this.deps;

    // Step 1: Settlement retry runs before any new row is selected (Requirement 12.6).
    this.retrySettlement();

    // Steps 2 and 2b: recovery, between the Settlement retry and any new row (Requirement 5.1, 12.8).
    this.runRecoverySteps();

    // Step 3: new sends.
    let listed: ReturnType<Storage["listPendingOutgoing"]>;
    try {
      listed = storage.listPendingOutgoing();
    } catch (error) {
      log.error("listPendingOutgoing threw", { errorName: errorName(error) });
      return;
    }
    if (!listed.ok) {
      log.warn("listPendingOutgoing failed", { kind: listed.error.kind });
      return;
    }

    for (const row of listed.value) {
      if (this.schedulingStopped) return;
      const proceed = await this.processRow(row);
      if (!proceed) return;
    }
  }

  /** Returns false when the pass must start no further row. */
  private async processRow(row: OutgoingQueueRow): Promise<boolean> {
    const { storage, neighbors, ledger, clock, log } = this.deps;
    const { messageId } = row;

    // A row with a ledger entry awaits local Settlement and is never sent again (Requirement 12.7).
    if (ledger.has(messageId)) return true;
    if (row.nextAttemptAt > clock()) return true;

    let bundle: Bundle | undefined;
    try {
      const loaded = storage.getBundle(messageId);
      if (!loaded.ok) {
        log.warn("getBundle failed", { messageId, kind: loaded.error.kind });
      } else {
        bundle = loaded.value;
        if (bundle === undefined) log.warn("bundle missing for outgoing row", { messageId });
      }
    } catch (error) {
      log.error("getBundle threw", { messageId, errorName: errorName(error) });
    }
    if (bundle === undefined) {
      this.recordFailure(row, "temporary", "bundle_unavailable");
      return true;
    }

    const neighbor = neighbors.get(row.nextHopNodeId);
    if (neighbor === undefined) {
      log.warn("next hop is not a configured neighbor", { messageId, neighborNodeId: row.nextHopNodeId });
      this.failWithoutSend(row, "unknown_neighbor");
      return true;
    }
    if (bundle.expiresAt <= clock()) {
      this.failWithoutSend(row, "expired");
      return true;
    }

    if (this.schedulingStopped) return false;
    if (!this.updateRow(messageId, { state: "in_flight" }, "mark in_flight")) return true;

    // From here the row is in_flight: any unexpected exception becomes a temporary internal_error (5.15).
    try {
      const result = await this.send(bundle, neighbor.url, row.nextHopNodeId);
      if (result.ok) {
        this.recordSuccess(row, result.receipt);
        return true;
      }
      if (result.kind === "aborted_by_shutdown") {
        // Not a failure (Requirement 5.16): no attempt counted, no backoff, no ledger entry, `messageId`
        // logged only, and no further row in this pass.
        this.abortedSends += 1;
        log.info("send aborted by shutdown", { messageId });
        // One best-effort targeted restore (Requirement 5.17): only `state` is written, so `attemptCount`
        // and `nextAttemptAt` stay as they are. It happens immediately, not in finalize. If it fails or
        // throws, `updateRow` logs `messageId` and the error kind, the row stays `in_flight`, and nothing is
        // retried here: `finalizeSettlement` restores it through the guard when no protected entry exists,
        // otherwise the next start does. Never a blind global recovery.
        this.active(() => this.updateRow(messageId, { state: "pending" }, "restore after shutdown abort"));
        return false;
      }
      this.recordFailure(row, result.kind, result.reason);
      return true;
    } catch (error) {
      log.error("unexpected exception while processing row", { messageId, errorName: errorName(error) });
      if (!ledger.has(messageId)) this.recordFailure(row, "temporary", "internal_error");
      return true;
    }
  }

  private async send(
    bundle: Bundle,
    url: string,
    neighborNodeId: NodeId,
  ): Promise<Awaited<ReturnType<typeof sendBundle>>> {
    this.activeOperations += 1;
    this.sendsInProgress += 1;
    try {
      return await this.deps.transport(bundle, url, neighborNodeId, {
        timeoutMs: this.deps.config.sendTimeoutMs,
        shutdownSignal: this.shutdownController.signal,
      });
    } finally {
      this.sendsInProgress -= 1;
      this.activeOperations -= 1;
    }
  }

  // ---------------------------------------------------------------------------------------------
  // Outcomes

  /**
   * A valid Hop_Receipt arrived. The transport already checked `issuingNodeId`; the check is repeated here
   * so a receipt from any other node can never be stored for this row (Requirement 13.8).
   */
  private recordSuccess(row: OutgoingQueueRow, receipt: DeliveryReceipt): void {
    if (
      receipt.receiptType !== "hop" ||
      receipt.messageId !== row.messageId ||
      receipt.issuingNodeId !== row.nextHopNodeId
    ) {
      this.deps.log.warn("receipt does not match the row and next hop", { messageId: row.messageId });
      this.recordFailure(row, "temporary", "invalid_receipt");
      return;
    }
    this.deps.ledger.create({
      messageId: row.messageId,
      outcome: { kind: "success", receipt, nextHopNodeId: row.nextHopNodeId },
      ops: { receiptPersistence: "pending", historyPersistence: "pending", stateUpdate: "pending" },
    });
    if (!this.settleEntry(row.messageId)) this.countFailedPass(row.messageId);
  }

  /** Computes the failure patch once, stores it in a failure entry and attempts its single operation. */
  private recordFailure(row: OutgoingQueueRow, kind: "temporary" | "permanent", reason: SendFailureReason): void {
    const patch = classifyFailure({
      attemptCount: row.attemptCount,
      kind,
      now: this.deps.clock(),
      config: this.deps.config,
    });
    this.deps.ledger.create({
      messageId: row.messageId,
      outcome: { kind: "failure", patch },
      ops: { stateUpdate: "pending" },
    });
    this.failureContexts.set(row.messageId, { neighborNodeId: row.nextHopNodeId, reason });
    if (!this.settleEntry(row.messageId)) this.countFailedPass(row.messageId);
  }

  /** Expired Bundle or unknown neighbor: straight to `failed`, `attemptCount` unchanged, no transport call. */
  private failWithoutSend(row: OutgoingQueueRow, reason: "expired" | "unknown_neighbor"): void {
    const written = this.active(() => this.updateRow(row.messageId, { state: "failed" }, `fail row (${reason})`));
    if (written) this.logFailed(row.messageId, row.nextHopNodeId, row.attemptCount, reason);
  }

  private logFailed(messageId: MessageId, neighborNodeId: NodeId, attemptCount: number, reason: SendFailureReason | "expired" | "unknown_neighbor"): void {
    this.deps.log.warn("outgoing row failed", { messageId, neighborNodeId, attemptCount, reason });
  }

  // ---------------------------------------------------------------------------------------------
  // Settlement

  /**
   * Runs the pending operations of one entry in order, stopping at the first error, and retires the entry
   * when every operation completed. Returns true when the entry was retired.
   * Each completed operation is recorded in the ledger on its own, so a repeated call never repeats it.
   */
  private settleEntry(messageId: MessageId): boolean {
    const { ledger } = this.deps;
    const entry = ledger.get(messageId);
    if (entry === undefined) return true;
    return this.active(() => {
      const order = entry.outcome.kind === "success" ? SUCCESS_OPS : FAILURE_OPS;
      for (const op of order) {
        if (entry.ops[op] !== "pending") continue;
        if (!this.runOperation(entry, op)) return false;
        ledger.markOpCompleted(messageId, op);
        if (op === "stateUpdate") this.afterStateUpdate(entry);
      }
      ledger.retire(messageId);
      return true;
    });
  }

  private afterStateUpdate(entry: LedgerEntry): void {
    if (entry.outcome.kind !== "failure") return;
    const context = this.failureContexts.get(entry.messageId);
    this.failureContexts.delete(entry.messageId);
    if (entry.outcome.patch.state === "failed" && context !== undefined) {
      this.logFailed(entry.messageId, context.neighborNodeId, entry.outcome.patch.attemptCount ?? 0, context.reason);
    }
  }

  /** One Node_Storage write. True only when the call returned success. */
  private runOperation(entry: LedgerEntry, op: SettlementOpName): boolean {
    const { storage, clock, log } = this.deps;
    const { messageId, outcome } = entry;
    try {
      let result: ReturnType<Storage["updateOutgoingState"]>;
      if (outcome.kind === "success") {
        if (op === "receiptPersistence") {
          result = storage.appendDeliveryReceipt(outcome.receipt);
        } else if (op === "historyPersistence") {
          result = storage.appendForwardingHistory({
            messageId,
            forwardedToNodeId: outcome.nextHopNodeId,
            forwardTime: clock(),
          });
        } else {
          result = storage.updateOutgoingState(messageId, { state: "done" });
        }
      } else {
        // The stored patch is reused verbatim on every retry; it is never recomputed (Requirement 12.5).
        result = storage.updateOutgoingState(messageId, { ...outcome.patch });
      }
      if (!result.ok) {
        this.storageErrors += 1;
        log.warn("settlement operation failed", { messageId, operation: op, kind: result.error.kind });
        return false;
      }
      return true;
    } catch (error) {
      this.storageErrors += 1;
      log.error("settlement operation threw", { messageId, operation: op, errorName: errorName(error) });
      return false;
    }
  }

  // ---------------------------------------------------------------------------------------------
  // Recovery (steps 2 and 2b)

  /** Runs step 2 then step 2b. An unexpected throw is absorbed so the pass continues with step 3. */
  private runRecoverySteps(): void {
    try {
      this.safeRecoveryStep(false);
    } catch (error) {
      this.deps.log.error("safe recovery step threw", { errorName: errorName(error) });
    }
    try {
      this.deferredRecoveryStep();
    } catch (error) {
      this.deps.log.error("deferred recovery step threw", { errorName: errorName(error) });
    }
  }

  /**
   * Step 2, following the decision table of design section 7. `finalize` lifts the
   * `unsettledPasses >= Max_Settlement_Passes` gate and, for an empty ledger, still calls the guard
   * (row 10); only the shutdown variant of task 10.6 passes `true`.
   *
   * Called between operations, so no Sender_Operation of this loop is active. The guard receives
   * `() => this.isActive()` and refuses with `sender_active` (row 11) if one nevertheless is.
   *
   * Reading of the table where it and the requirements differ in detail (all in the safe direction):
   * - Row 1 never retires a protected entry (Requirement 12.9, glossary). Its Settlement retry completes it.
   * - The Receipt_Probe covers every unsettled success entry whose receipt is pending and whose row is
   *   `in_flight`, not only the entries past the pass gate, because `recoverInFlight` resets ALL rows
   *   (Requirement 12.19, table row 3).
   */
  private safeRecoveryStep(finalize: boolean): void {
    const { storage, ledger, log } = this.deps;

    if (ledger.unsettledEntries().length === 0) {
      // An empty ledger does not mean no row is in_flight (row 10). A running pass leaves that to step 2b.
      if (finalize) this.runGuardedRecovery("safe_recovery");
      return;
    }

    const before = storage.listOutgoing();
    if (!before.ok) {
      this.storageErrors += 1;
      log.warn("safe recovery: listOutgoing failed", { step: "safe_recovery", kind: before.error.kind });
      return; // row 6
    }

    for (const entry of ledger.unsettledEntries()) {
      if (!ledger.isProtected(entry.messageId) && showsIntendedFinalState(before.value, entry)) {
        this.retireWithoutSettlement(entry, "intended_final_state"); // row 1
      }
    }

    const left = ledger.unsettledEntries();
    const candidates = left.filter((e) => finalize || e.unsettledPasses >= MAX_SETTLEMENT_PASSES);
    if (candidates.length === 0) return; // row 7
    if (ledger.hasProtected()) return; // row 2

    for (const entry of left) {
      const row = before.value.find((r) => r.messageId === entry.messageId);
      if (row === undefined) {
        log.warn("safe recovery: outgoing row missing", { step: "safe_recovery", messageId: entry.messageId });
        return; // row 6: retain every entry
      }
      if (
        row.state === "in_flight" &&
        entry.outcome.kind === "success" &&
        entry.ops.receiptPersistence === "pending" &&
        this.receiptProbeIsAmbiguous(entry)
      ) {
        return; // row 3: treated as protected for this pass
      }
    }

    const recovery = this.runGuardedRecovery("safe_recovery");
    if (!recovery.ran) return; // rows 2, 6, 11

    const after = storage.listOutgoing();
    if (!after.ok) {
      this.storageErrors += 1;
      log.warn("safe recovery: listOutgoing after recovery failed", { step: "safe_recovery", kind: after.error.kind });
      return; // row 6: every entry is retained, step 3 keeps skipping their messageIds
    }
    for (const candidate of candidates) {
      const entry = ledger.get(candidate.messageId);
      if (entry === undefined || ledger.isProtected(entry.messageId) || !ledger.isUnsettled(entry.messageId)) continue;
      const row = after.value.find((r) => r.messageId === entry.messageId);
      if (row === undefined) continue;
      if (showsIntendedFinalState(after.value, entry)) {
        this.retireWithoutSettlement(entry, "intended_final_state"); // rows 1, 4, 5
      } else if (row.state === "pending") {
        this.retireWithoutSettlement(entry, "row_pending_after_recovery"); // rows 4, 5
      }
    }
  }

  /**
   * Step 2b (Requirement 5.19): while Recovery_Deferred is set and no entry is unsettled, call the guard.
   * Success clears the flag inside `runGuardedRecovery` and step 3 may send the rows that became `pending`.
   * Any `ran: false` keeps the flag and is logged with its reason.
   */
  private deferredRecoveryStep(): void {
    if (!this.recoveryDeferred) return;
    if (this.deps.ledger.unsettledEntries().length > 0) return;
    this.runGuardedRecovery("deferred_recovery");
  }

  /** The only place this module requests a global reset, always through the guard. Clears Recovery_Deferred on success. */
  private runGuardedRecovery(origin: RecoveryOrigin): GuardedRecoveryResult {
    const { storage, ledger, clock, log } = this.deps;
    const result = guardedRecoverInFlight(storage, ledger, clock, log, () => this.isActive());
    if (result.ran) {
      this.recoveryDeferred = false;
      this.recoveriesRan += 1;
      return result;
    }
    if (result.reason === "scan_error" || result.reason === "recover_error") this.storageErrors += 1;
    const errorKind = typeof result.error === "string" ? result.error : result.error?.kind;
    log.warn("recovery did not run", {
      step: origin,
      reason: result.reason,
      ...(errorKind !== undefined ? { kind: errorKind } : {}),
    });
    return result;
  }

  /**
   * Receipt_Probe (Requirement 12.19): true when `getDeliveryReceipts` fails or a valid hop receipt from the
   * row's next hop is already stored. The entry is then treated as protected for this pass. Read-only.
   */
  private receiptProbeIsAmbiguous(entry: LedgerEntry): boolean {
    if (entry.outcome.kind !== "success") return false;
    const { nextHopNodeId } = entry.outcome;
    const { storage, log } = this.deps;
    try {
      const stored = storage.getDeliveryReceipts(entry.messageId);
      if (!stored.ok) {
        this.storageErrors += 1;
        log.warn("receipt probe failed; entry treated as protected for this pass", {
          messageId: entry.messageId,
          kind: stored.error.kind,
        });
        return true;
      }
      if (stored.value.some((receipt) => isHopReceiptFrom(receipt, entry.messageId, nextHopNodeId))) {
        log.warn("receipt probe found a stored hop receipt; entry treated as protected for this pass", {
          messageId: entry.messageId,
        });
        return true;
      }
      return false;
    } catch (error) {
      this.storageErrors += 1;
      log.error("receipt probe threw; entry treated as protected for this pass", {
        messageId: entry.messageId,
        errorName: errorName(error),
      });
      return true;
    }
  }

  /** Retires an unsettled, unprotected entry after storage showed a safe state. Logs the `messageId`. */
  private retireWithoutSettlement(entry: LedgerEntry, reason: "intended_final_state" | "row_pending_after_recovery"): void {
    const { ledger, log } = this.deps;
    ledger.retireAfterSafeRecovery(entry.messageId);
    const context = this.failureContexts.get(entry.messageId);
    this.failureContexts.delete(entry.messageId);
    log.info("ledger entry retired without settlement", { messageId: entry.messageId, reason });
    if (
      reason === "intended_final_state" &&
      entry.outcome.kind === "failure" &&
      entry.outcome.patch.state === "failed" &&
      context !== undefined
    ) {
      this.logFailed(entry.messageId, context.neighborNodeId, entry.outcome.patch.attemptCount ?? 0, context.reason);
    }
  }

  // ---------------------------------------------------------------------------------------------
  // Helpers

  private updateRow(messageId: MessageId, patch: OutgoingStatePatch, what: string): boolean {
    try {
      const result = this.deps.storage.updateOutgoingState(messageId, patch);
      if (!result.ok) {
        this.storageErrors += 1;
        this.deps.log.warn("updateOutgoingState failed", { messageId, step: what, kind: result.error.kind });
        return false;
      }
      return true;
    } catch (error) {
      this.storageErrors += 1;
      this.deps.log.error("updateOutgoingState threw", { messageId, step: what, errorName: errorName(error) });
      return false;
    }
  }

  /** Runs `fn` while counting as a Sender_Operation. */
  private active<T>(fn: () => T): T {
    this.activeOperations += 1;
    try {
      return fn();
    } finally {
      this.activeOperations -= 1;
    }
  }
}

function errorName(error: unknown): string {
  return error instanceof Error ? error.name : "unknown";
}
