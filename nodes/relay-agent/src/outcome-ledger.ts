import type { DeliveryReceipt, MessageId, NodeId, OutgoingStatePatch } from "@relaymesh/core";

/**
 * Outcome_Ledger (design section 6): in-memory tracking of the Settlement_Operations of each
 * send outcome. No storage, I/O, transport or timers. It is never read by `status.ts`.
 *
 * A success outcome records that the next hop issued a Hop_Receipt. That is hop-level receipt,
 * not end-to-end delivery.
 */

export type SettlementOpStatus = "pending" | "completed";
export type SettlementOpName = "receiptPersistence" | "historyPersistence" | "stateUpdate";

export type LedgerOutcome =
  | { readonly kind: "success"; readonly receipt: DeliveryReceipt; readonly nextHopNodeId: NodeId }
  | { readonly kind: "failure"; readonly patch: OutgoingStatePatch };

export interface LedgerOps {
  readonly receiptPersistence?: SettlementOpStatus;
  readonly historyPersistence?: SettlementOpStatus;
  readonly stateUpdate: SettlementOpStatus;
}

/** Read-only snapshot of one entry. `outcome` is frozen and never changes after `create`. */
export interface LedgerEntry {
  readonly messageId: MessageId;
  readonly outcome: LedgerOutcome;
  readonly ops: LedgerOps;
  /** Number of failed settlement passes recorded for this entry via `recordUnsettledPass`. */
  readonly unsettledPasses: number;
}

export type LedgerErrorCode =
  | "duplicate_entry"
  | "invalid_entry"
  | "unknown_entry"
  | "op_not_applicable"
  | "op_out_of_order"
  | "not_settled"
  | "protected_entry"
  | "already_settled";

/** Thrown for a caller bug: an invalid or inconsistent ledger operation. State is left unchanged. */
export class LedgerError extends Error {
  constructor(
    readonly code: LedgerErrorCode,
    readonly messageId: MessageId,
    detail: string,
  ) {
    super(`outcome ledger ${code} for ${messageId}: ${detail}`);
    this.name = "LedgerError";
  }
}

/** Settlement order of a success entry (Requirement 12.4). */
const SUCCESS_ORDER: readonly SettlementOpName[] = ["receiptPersistence", "historyPersistence", "stateUpdate"];

interface MutableOps {
  receiptPersistence?: SettlementOpStatus;
  historyPersistence?: SettlementOpStatus;
  stateUpdate: SettlementOpStatus;
}

interface StoredEntry {
  readonly messageId: MessageId;
  readonly outcome: LedgerOutcome;
  readonly ops: MutableOps;
  unsettledPasses: number;
}

function opNamesFor(outcome: LedgerOutcome): readonly SettlementOpName[] {
  return outcome.kind === "success" ? SUCCESS_ORDER : ["stateUpdate"];
}

function isUnsettledEntry(entry: StoredEntry): boolean {
  return opNamesFor(entry.outcome).some((op) => entry.ops[op] !== "completed");
}

function isProtectedEntry(entry: StoredEntry): boolean {
  return (
    entry.outcome.kind === "success" &&
    entry.ops.receiptPersistence === "completed" &&
    isUnsettledEntry(entry)
  );
}

function snapshot(entry: StoredEntry): LedgerEntry {
  return {
    messageId: entry.messageId,
    outcome: entry.outcome,
    ops: { ...entry.ops },
    unsettledPasses: entry.unsettledPasses,
  };
}

function freezeOutcome(outcome: LedgerOutcome): LedgerOutcome {
  if (outcome.kind === "success") {
    return Object.freeze({
      kind: "success" as const,
      receipt: Object.freeze({ ...outcome.receipt }),
      nextHopNodeId: outcome.nextHopNodeId,
    });
  }
  return Object.freeze({ kind: "failure" as const, patch: Object.freeze({ ...outcome.patch }) });
}

export class OutcomeLedger {
  private readonly byId = new Map<MessageId, StoredEntry>();

  /**
   * Adds an entry. The outcome (receipt or failure patch) is copied and frozen here and never
   * recomputed, so retries reuse it verbatim (Requirement 12.5).
   * A success entry must carry all three ops, a failure entry only `stateUpdate`; success ops
   * must respect the settlement order; an entry with every op completed is rejected (it is
   * already settled). A reconstructed protected entry is `receiptPersistence: "completed"` with
   * the other two `pending`.
   */
  create(entry: Omit<LedgerEntry, "unsettledPasses">): void {
    const { messageId, outcome, ops } = entry;
    if (this.byId.has(messageId)) {
      throw new LedgerError("duplicate_entry", messageId, "an entry already exists");
    }
    if (outcome.kind === "success") {
      if (outcome.receipt.messageId !== messageId) {
        throw new LedgerError("invalid_entry", messageId, "receipt.messageId differs from the entry messageId");
      }
      if (outcome.receipt.receiptType !== "hop") {
        throw new LedgerError("invalid_entry", messageId, "a success entry requires a hop receipt");
      }
      if (outcome.receipt.issuingNodeId !== outcome.nextHopNodeId) {
        throw new LedgerError("invalid_entry", messageId, "receipt issuer differs from nextHopNodeId");
      }
      if (
        ops.receiptPersistence === undefined ||
        ops.historyPersistence === undefined
      ) {
        throw new LedgerError("invalid_entry", messageId, "a success entry requires all three operations");
      }
      if (ops.historyPersistence === "completed" && ops.receiptPersistence !== "completed") {
        throw new LedgerError("invalid_entry", messageId, "historyPersistence completed before receiptPersistence");
      }
      if (
        ops.stateUpdate === "completed" &&
        (ops.receiptPersistence !== "completed" || ops.historyPersistence !== "completed")
      ) {
        throw new LedgerError("invalid_entry", messageId, "stateUpdate completed before earlier operations");
      }
    } else if (ops.receiptPersistence !== undefined || ops.historyPersistence !== undefined) {
      throw new LedgerError("invalid_entry", messageId, "a failure entry has only stateUpdate");
    }
    if (opNamesFor(outcome).every((op) => ops[op] === "completed")) {
      throw new LedgerError("already_settled", messageId, "every operation is already completed");
    }
    const copiedOps: MutableOps = { stateUpdate: ops.stateUpdate };
    if (outcome.kind === "success") {
      // Presence of both was verified above for success entries.
      if (ops.receiptPersistence !== undefined) copiedOps.receiptPersistence = ops.receiptPersistence;
      if (ops.historyPersistence !== undefined) copiedOps.historyPersistence = ops.historyPersistence;
    }
    this.byId.set(messageId, {
      messageId,
      outcome: freezeOutcome(outcome),
      ops: copiedOps,
      unsettledPasses: 0,
    });
  }

  has(messageId: MessageId): boolean {
    return this.byId.has(messageId);
  }

  get(messageId: MessageId): LedgerEntry | undefined {
    const entry = this.byId.get(messageId);
    return entry === undefined ? undefined : snapshot(entry);
  }

  /** All entries in creation order. */
  entries(): LedgerEntry[] {
    return [...this.byId.values()].map(snapshot);
  }

  /** Entries with at least one pending operation, in creation order. */
  unsettledEntries(): LedgerEntry[] {
    return [...this.byId.values()].filter(isUnsettledEntry).map(snapshot);
  }

  /**
   * Marks one operation completed. Completing an already-completed operation is a no-op.
   * Throws `unknown_entry`, `op_not_applicable` (e.g. `receiptPersistence` on a failure entry)
   * or `op_out_of_order` (an earlier operation of a success entry is still pending).
   */
  markOpCompleted(messageId: MessageId, op: SettlementOpName): void {
    const entry = this.require(messageId);
    if (!opNamesFor(entry.outcome).includes(op)) {
      throw new LedgerError("op_not_applicable", messageId, `${op} does not exist for a ${entry.outcome.kind} entry`);
    }
    if (entry.ops[op] === "completed") return;
    const earlier = SUCCESS_ORDER.slice(0, SUCCESS_ORDER.indexOf(op));
    if (entry.outcome.kind === "success" && earlier.some((e) => entry.ops[e] !== "completed")) {
      throw new LedgerError("op_out_of_order", messageId, `${op} requires ${earlier.join(", ")} to be completed first`);
    }
    entry.ops[op] = "completed";
  }

  /** True when an entry exists with at least one pending operation. False for an unknown id. */
  isUnsettled(messageId: MessageId): boolean {
    const entry = this.byId.get(messageId);
    return entry !== undefined && isUnsettledEntry(entry);
  }

  /** The Bundle must not be sent while this is true (Requirement 12.7). Same as `isUnsettled`. */
  isAwaitingSettlement(messageId: MessageId): boolean {
    return this.isUnsettled(messageId);
  }

  /** True for an unsettled success entry whose `receiptPersistence` is completed. */
  isProtected(messageId: MessageId): boolean {
    const entry = this.byId.get(messageId);
    return entry !== undefined && isProtectedEntry(entry);
  }

  hasProtected(): boolean {
    for (const entry of this.byId.values()) {
      if (isProtectedEntry(entry)) return true;
    }
    return false;
  }

  /**
   * Increments `unsettledPasses` once per failed settlement pass and returns the new count.
   * The count never authorizes retiring or resending a protected entry.
   */
  recordUnsettledPass(messageId: MessageId): number {
    const entry = this.require(messageId);
    if (!isUnsettledEntry(entry)) {
      throw new LedgerError("already_settled", messageId, "the entry is settled; retire it");
    }
    entry.unsettledPasses += 1;
    return entry.unsettledPasses;
  }

  /** Retires an entry whose operations are all completed. Throws `not_settled` otherwise. */
  retire(messageId: MessageId): void {
    const entry = this.require(messageId);
    if (isUnsettledEntry(entry)) {
      throw new LedgerError(
        isProtectedEntry(entry) ? "protected_entry" : "not_settled",
        messageId,
        "operations are still pending",
      );
    }
    this.byId.delete(messageId);
  }

  /**
   * Retires an unsettled, UNPROTECTED entry without settlement. The caller (Recovery_Module)
   * must have confirmed the Safe_Recovery condition; the ledger cannot check storage.
   * Throws `protected_entry` for a protected entry, under any circumstance.
   */
  retireAfterSafeRecovery(messageId: MessageId): void {
    const entry = this.require(messageId);
    if (isProtectedEntry(entry)) {
      throw new LedgerError("protected_entry", messageId, "a protected entry cannot be retired by Safe_Recovery");
    }
    if (!isUnsettledEntry(entry)) {
      throw new LedgerError("already_settled", messageId, "the entry is settled; use retire");
    }
    this.byId.delete(messageId);
  }

  private require(messageId: MessageId): StoredEntry {
    const entry = this.byId.get(messageId);
    if (entry === undefined) throw new LedgerError("unknown_entry", messageId, "no such entry");
    return entry;
  }
}
