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
