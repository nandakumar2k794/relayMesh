import {
  printBundle,
  validateBundle,
  validateDeliveryReceipt,
  type Bundle,
  type DeliveryReceipt,
  type MessageId,
  type NodeId,
  type Storage,
  type ValidationIssue,
} from "@relaymesh/core";

/** Result of `POST /bundles` handling. Rejections map directly onto an Error_Envelope. */
export type ReceiveOutcome =
  | { kind: "accepted"; receipt: DeliveryReceipt; duplicate: boolean; status: 200 }
  | {
      kind: "rejected";
      status: number;
      code: string;
      /** Short static text; never contains payload content. */
      message: string;
      retryable: boolean;
      issues?: ValidationIssue[];
    };

type Rejected = Extract<ReceiveOutcome, { kind: "rejected" }>;

function reject(status: number, code: string, message: string, retryable: boolean): Rejected {
  return { kind: "rejected", status, code, message, retryable };
}

const storageError = (): Rejected =>
  reject(500, "storage_error", "storage operation failed", true);

type ReceiptResult = { ok: true; receipt: DeliveryReceipt } | { ok: false };

/** A stored receipt is usable only if it is a valid hop receipt for this message issued by the local node. */
function findValidHopReceipt(
  receipts: readonly unknown[],
  localNodeId: NodeId,
  messageId: MessageId,
): DeliveryReceipt | undefined {
  for (const candidate of receipts) {
    const validated = validateDeliveryReceipt(candidate);
    if (
      validated.ok &&
      validated.value.receiptType === "hop" &&
      validated.value.messageId === messageId &&
      validated.value.issuingNodeId === localNodeId
    ) {
      return validated.value;
    }
  }
  return undefined;
}

/**
 * Reuses a valid stored Hop_Receipt, or issues one (Requirement 13.4 to 13.6).
 * `appendDeliveryReceipt` is called at most once, and its result is never used to decide
 * whether a row was inserted. The response is always the re-read, validated stored receipt.
 * Stored rows are never deleted or rewritten.
 */
function issueOrRecoverHopReceipt(
  storage: Storage,
  localNodeId: NodeId,
  messageId: MessageId,
  now: number,
): ReceiptResult {
  const existing = storage.getDeliveryReceipts(messageId);
  if (!existing.ok) return { ok: false };
  const reusable = findValidHopReceipt(existing.value, localNodeId, messageId);
  if (reusable !== undefined) return { ok: true, receipt: reusable };

  const fresh = validateDeliveryReceipt({
    messageId,
    receiptType: "hop",
    issuingNodeId: localNodeId,
    receiptTime: now,
  });
  if (!fresh.ok) return { ok: false };

  const appended = storage.appendDeliveryReceipt(fresh.value);
  if (!appended.ok) return { ok: false };

  const reread = storage.getDeliveryReceipts(messageId);
  if (!reread.ok) return { ok: false };
  const confirmed = findValidHopReceipt(reread.value, localNodeId, messageId);
  return confirmed === undefined ? { ok: false } : { ok: true, receipt: confirmed };
}

/** Equality is identical canonical output (Requirement 4.6). */
function resolveStoredBundle(
  storage: Storage,
  localNodeId: NodeId,
  now: number,
  received: Bundle,
  stored: Bundle,
): ReceiveOutcome {
  if (printBundle(stored) !== printBundle(received)) {
    return reject(409, "message_id_conflict", "messageId already stored with different content", false);
  }
  const issued = issueOrRecoverHopReceipt(storage, localNodeId, received.messageId, now);
  if (!issued.ok) return storageError();
  return { kind: "accepted", receipt: issued.receipt, duplicate: true, status: 200 };
}

/**
 * Handles one `POST /bundles` body in the order fixed by Requirement 4.1:
 * schema, destination, existing-message lookup, then (new messageId only) kind, expiry, hop limit.
 * Nothing is written before every check has passed, and a receipt is issued only after the
 * Bundle is durably stored. Never forwards, never generates an ACK, never consumes the incoming row.
 */
export function handleIncomingBundle(
  storage: Storage,
  localNodeId: NodeId,
  now: number,
  body: unknown,
): ReceiveOutcome {
  const validated = validateBundle(body);
  if (!validated.ok) {
    return { ...reject(400, "invalid_bundle", "bundle failed schema validation", false), issues: validated.error.issues };
  }
  const bundle = validated.value;

  if (bundle.destinationNodeId !== localNodeId) {
    return reject(422, "not_destination", "this node is not the bundle destination", false);
  }

  const lookup = storage.getBundle(bundle.messageId);
  if (!lookup.ok) return storageError();
  if (lookup.value !== undefined) {
    return resolveStoredBundle(storage, localNodeId, now, bundle, lookup.value);
  }

  if (bundle.kind === "ACK") {
    return reject(422, "unsupported_kind", "ACK bundles are not accepted", false);
  }
  if (bundle.expiresAt <= now) {
    return reject(410, "expired", "bundle has expired", false);
  }
  if (bundle.hopCount >= bundle.hopLimit) {
    return reject(422, "hop_limit_exceeded", "bundle hop limit reached", false);
  }

  const enqueued = storage.enqueueIncoming(bundle);
  if (!enqueued.ok) return storageError();

  if (!enqueued.value.duplicate) {
    const issued = issueOrRecoverHopReceipt(storage, localNodeId, bundle.messageId, now);
    if (!issued.ok) return storageError();
    return { kind: "accepted", receipt: issued.receipt, duplicate: false, status: 200 };
  }

  // Concurrent request stored the Bundle between lookup and enqueue (Requirement 4.13).
  // Expiry and hop-limit are not re-applied.
  const relookup = storage.getBundle(bundle.messageId);
  if (!relookup.ok) return storageError();
  if (relookup.value === undefined) {
    return reject(500, "internal_error", "stored bundle missing after duplicate enqueue", true);
  }
  return resolveStoredBundle(storage, localNodeId, now, bundle, relookup.value);
}
