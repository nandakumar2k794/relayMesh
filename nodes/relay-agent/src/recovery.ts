import {
  validateDeliveryReceipt,
  type DeliveryReceipt,
  type MessageId,
  type OutgoingQueueRow,
  type Storage,
  type StorageError,
} from "@relaymesh/core";
import type { OutcomeLedger } from "./outcome-ledger.js";
import type { SenderLoop } from "./sender-loop.js";

/** Minimal logger used by the Recovery_Module. Fields never contain payloads or key material. */
export interface RecoveryLogger {
  info(message: string, fields?: Record<string, unknown>): void;
  warn(message: string, fields?: Record<string, unknown>): void;
}

/** A storage failure during the scan. `messageId` is set for `getDeliveryReceipts` failures. */
export type RecoveryScanError = {
  step: "listOutgoing" | "getDeliveryReceipts";
  kind: StorageError["kind"];
  messageId?: MessageId;
};

export interface ReconstructResult {
  /** Entries newly added to the ledger by this scan. */
  protectedCreated: number;
  /** All protected entries in the ledger after the scan. */
  protectedTotal: number;
  /** `in_flight` rows without a ledger entry and without a valid hop receipt from their next hop. */
  unprotectedInFlight: number;
}

/** A stored receipt protects a row only if it is a valid hop receipt for the row from its next hop. */
function findProtectingReceipt(
  receipts: readonly unknown[],
  row: OutgoingQueueRow,
): DeliveryReceipt | undefined {
  for (const candidate of receipts) {
    const validated = validateDeliveryReceipt(candidate);
    if (
      validated.ok &&
      validated.value.receiptType === "hop" &&
      validated.value.messageId === row.messageId &&
      validated.value.issuingNodeId === row.nextHopNodeId
    ) {
      return validated.value;
    }
  }
  return undefined;
}

/**
 * Scans persistent storage for `in_flight` rows whose Hop_Receipt is already stored and adds one
 * protected success Ledger_Entry per such row (Requirements 16.2, 16.3, 16.10, 16.12).
 *
 * - Calls `listOutgoing` once and `getDeliveryReceipts` once per `in_flight` row without a ledger entry.
 * - Read-only against storage: no writes of any kind.
 * - Idempotent: a row that already has a ledger entry is skipped (an existing protected entry is
 *   counted in `protectedTotal`).
 * - An unusable receipt (wrong type, issuer or messageId, or failed validation) leaves the row
 *   unprotected and logs its `messageId` at warn level.
 * - A scan error returns `{ ok: false, error }`. Results are collected first and applied to the
 *   ledger only after every lookup succeeded, so a failed scan never leaves a partial result.
 *
 * `_clock` is part of the approved signature. The forward time for History_Persistence is read by
 * the Sender_Loop at settlement, so reconstruction itself does not use it.
 */
export function reconstructProtectedEntries(
  storage: Storage,
  ledger: OutcomeLedger,
  _clock: () => number,
  log: RecoveryLogger,
): { ok: true; value: ReconstructResult } | { ok: false; error: RecoveryScanError } {
  const listed = storage.listOutgoing();
  if (!listed.ok) {
    return { ok: false, error: { step: "listOutgoing", kind: listed.error.kind } };
  }

  const found: { row: OutgoingQueueRow; receipt: DeliveryReceipt }[] = [];
  let unprotectedInFlight = 0;
  for (const row of listed.value) {
    if (row.state !== "in_flight" || ledger.has(row.messageId)) continue;
    const stored = storage.getDeliveryReceipts(row.messageId);
    if (!stored.ok) {
      return {
        ok: false,
        error: { step: "getDeliveryReceipts", kind: stored.error.kind, messageId: row.messageId },
      };
    }
    const receipt = findProtectingReceipt(stored.value, row);
    if (receipt === undefined) {
      unprotectedInFlight += 1;
      if (stored.value.length > 0) {
        log.warn("stored receipt is unusable; row treated as unprotected", { messageId: row.messageId });
      }
      continue;
    }
    found.push({ row, receipt });
  }

  for (const { row, receipt } of found) {
    ledger.create({
      messageId: row.messageId,
      outcome: { kind: "success", receipt, nextHopNodeId: row.nextHopNodeId },
      ops: { receiptPersistence: "completed", historyPersistence: "pending", stateUpdate: "pending" },
    });
  }

  const protectedTotal = ledger.entries().filter((e) => ledger.isProtected(e.messageId)).length;
  return { ok: true, value: { protectedCreated: found.length, protectedTotal, unprotectedInFlight } };
}

export type GuardedRecoveryResult =
  | { ran: true; recovered: number }
  | {
      ran: false;
      reason: "sender_active" | "protected_entries" | "scan_error" | "recover_error";
      error?: RecoveryScanError | StorageError["kind"];
    };

/**
 * The only function in the agent that calls `storage.recoverInFlight()` (Requirements 12.11, 16.5, 16.6, 16.11).
 *
 * Evaluation order:
 * 1. If `isSenderActive()` is true it returns `{ ran: false, reason: "sender_active" }` with zero storage
 *    calls and no ledger change. A throwing predicate is treated as active.
 * 2. Runs `reconstructProtectedEntries`, so protection is read from persistent storage and an empty
 *    ledger is never taken as proof that no protected entry exists. A scan error returns
 *    `{ ran: false, reason: "scan_error" }` and `recoverInFlight` is not called.
 * 3. If the ledger holds any protected entry (existing or newly reconstructed) it returns
 *    `{ ran: false, reason: "protected_entries" }` and `recoverInFlight` is not called.
 * 4. Otherwise it calls `recoverInFlight` once. A failure returns `{ ran: false, reason: "recover_error" }`.
 *
 * The guard never retires, resets or mutates a ledger entry and never throws. Logs carry only counts
 * and reasons.
 */
export function guardedRecoverInFlight(
  storage: Storage,
  ledger: OutcomeLedger,
  clock: () => number,
  log: RecoveryLogger,
  isSenderActive: () => boolean,
): GuardedRecoveryResult {
  let active: boolean;
  try {
    active = isSenderActive();
  } catch {
    active = true;
  }
  if (active) {
    log.warn("guarded recovery blocked: sender operation active", { reason: "sender_active" });
    return { ran: false, reason: "sender_active" };
  }

  let scan: ReturnType<typeof reconstructProtectedEntries>;
  try {
    scan = reconstructProtectedEntries(storage, ledger, clock, log);
  } catch {
    log.warn("guarded recovery blocked: scan threw", { reason: "scan_error" });
    return { ran: false, reason: "scan_error" };
  }
  if (!scan.ok) {
    log.warn("guarded recovery blocked: scan failed", {
      reason: "scan_error",
      step: scan.error.step,
      kind: scan.error.kind,
    });
    return { ran: false, reason: "scan_error", error: scan.error };
  }

  if (ledger.hasProtected()) {
    log.warn("guarded recovery blocked: protected entries exist", {
      reason: "protected_entries",
      protectedTotal: scan.value.protectedTotal,
      protectedCreated: scan.value.protectedCreated,
    });
    return { ran: false, reason: "protected_entries" };
  }

  try {
    const recovered = storage.recoverInFlight();
    if (!recovered.ok) {
      log.warn("guarded recovery failed: recoverInFlight returned an error", {
        reason: "recover_error",
        kind: recovered.error.kind,
      });
      return { ran: false, reason: "recover_error", error: recovered.error.kind };
    }
    log.info("guarded recovery reset in_flight rows", { recovered: recovered.value.recovered });
    return { ran: true, recovered: recovered.value.recovered };
  } catch {
    log.warn("guarded recovery failed: recoverInFlight threw", { reason: "recover_error" });
    return { ran: false, reason: "recover_error" };
  }
}

export interface StartupRecoveryDeps {
  storage: Storage;
  ledger: OutcomeLedger;
  sender: Pick<SenderLoop, "retrySettlement" | "markRecoveryDeferred">;
  clock: () => number;
  log: RecoveryLogger;
}

/**
 * `ok: false` means startup fails with exit code 1. `error` holds the failing step and the storage error
 * kind only (never a payload, key material or an exception message).
 */
export type StartupRecoveryResult = { ok: true; recoveryDeferred: boolean } | { ok: false; error: string };

/**
 * Startup recovery, run by `App.start()` before `listen` while the Sender_Loop is not started
 * (design "Startup sequence", steps 1 to 6; Requirements 16.1 to 16.9).
 *
 * 1. `reconstructProtectedEntries` (`listOutgoing`, then `getDeliveryReceipts` per `in_flight` row). A scan
 *    error returns `{ ok: false }` and `recoverInFlight` is never called. The empty startup ledger is never
 *    taken as proof that no protected entry exists.
 * 2. `sender.retrySettlement()` once (no transport call).
 * 3. If a protected entry remains unsettled, `recoverInFlight` is skipped, `sender.markRecoveryDeferred()`
 *    is called and the result is `{ ok: true, recoveryDeferred: true }`. Every `in_flight` row stays as is.
 * 4. Otherwise `guardedRecoverInFlight(storage, ledger, clock, log, () => false)` runs (the sender is not
 *    started, so no Sender_Operation exists). `ran: true` gives `recoveryDeferred: false`. `scan_error` and
 *    `recover_error` give `{ ok: false }`. `protected_entries` (a protected entry appeared between the steps)
 *    and the defensive `sender_active` give a deferred result.
 *
 * Never throws; an unexpected exception is mapped to `{ ok: false }`.
 */
export function runStartupRecovery(deps: StartupRecoveryDeps): StartupRecoveryResult {
  const { storage, ledger, sender, clock, log } = deps;
  try {
    const scan = reconstructProtectedEntries(storage, ledger, clock, log);
    if (!scan.ok) {
      log.warn("startup recovery failed: scan error", { step: scan.error.step, kind: scan.error.kind });
      return { ok: false, error: `${scan.error.step}: ${scan.error.kind}` };
    }

    sender.retrySettlement();

    const deferred = (reason: string): StartupRecoveryResult => {
      sender.markRecoveryDeferred();
      log.warn("startup recovery deferred", {
        reason,
        protectedCreated: scan.value.protectedCreated,
        unprotectedInFlight: scan.value.unprotectedInFlight,
      });
      return { ok: true, recoveryDeferred: true };
    };

    if (ledger.hasProtected()) return deferred("protected_entries");

    const guarded = guardedRecoverInFlight(storage, ledger, clock, log, () => false);
    if (guarded.ran) {
      log.info("startup recovery complete", {
        protectedCreated: scan.value.protectedCreated,
        recovered: guarded.recovered,
      });
      return { ok: true, recoveryDeferred: false };
    }
    switch (guarded.reason) {
      case "protected_entries":
      case "sender_active":
        return deferred(guarded.reason);
      case "scan_error": {
        const e = guarded.error;
        return { ok: false, error: typeof e === "object" ? `${e.step}: ${e.kind}` : "scan: unknown" };
      }
      case "recover_error":
        return { ok: false, error: `recoverInFlight: ${typeof guarded.error === "string" ? guarded.error : "unknown"}` };
    }
  } catch {
    log.warn("startup recovery failed: unexpected exception", { reason: "internal_error" });
    return { ok: false, error: "internal_error" };
  }
}
