import {
  validateDeliveryReceipt,
  type DeliveryReceipt,
  type MessageId,
  type OutgoingQueueRow,
  type Storage,
  type StorageError,
} from "@relaymesh/core";
import type { OutcomeLedger } from "./outcome-ledger.js";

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
