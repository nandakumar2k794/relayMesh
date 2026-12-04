import {
  validateBundle,
  validateDeliveryReceipt,
  type Bundle,
  type DeliveryReceipt,
  type JsonValue,
  type MessageId,
  type NodeId,
} from "@relaymesh/core";
import { DEFAULT_CLOCK_START } from "./manual-clock.js";

/** Deterministic 64-hex NodeId from a small integer. Not a real key; for tests that need no signatures. */
export function fakeNodeId(n: number): NodeId {
  if (!Number.isInteger(n) || n < 0) throw new RangeError("fakeNodeId requires a non-negative integer");
  return n.toString(16).padStart(64, "0");
}

/** Deterministic UUID-shaped MessageId from a small integer (version 4 layout). */
export function fakeMessageId(n: number): MessageId {
  if (!Number.isInteger(n) || n < 0) throw new RangeError("fakeMessageId requires a non-negative integer");
  const hex = n.toString(16).padStart(12, "0");
  return `00000000-0000-4000-8000-${hex}`;
}

export interface BundleOptions {
  messageId?: MessageId;
  originNodeId: NodeId;
  destinationNodeId: NodeId;
  priority?: Bundle["priority"];
  createdAt?: number;
  /** Absolute expiry. Defaults to `createdAt + ttlMs`. */
  expiresAt?: number;
  ttlMs?: number;
  hopLimit?: number;
  hopCount?: number;
  payload?: JsonValue;
  kind?: Bundle["kind"];
  ackFor?: MessageId;
  signature?: string;
}

let sequence = 0;

/**
 * Build a Bundle with the S1 field names and validate it with the public
 * `validateBundle`. Throws if the options describe an invalid Bundle; use
 * `rawBundle` to build deliberately invalid objects.
 * Unspecified messageIds come from a per-process counter, so they are unique and ordered.
 */
export function makeBundle(options: BundleOptions): Bundle {
  const createdAt = options.createdAt ?? DEFAULT_CLOCK_START;
  const candidate = rawBundle({ ...options, createdAt });
  const result = validateBundle(candidate);
  if (!result.ok) {
    throw new Error(`makeBundle produced an invalid Bundle: ${JSON.stringify(result.error.issues)}`);
  }
  return result.value;
}

/** Plain object with S1 field names and no validation, for building invalid variants. */
export function rawBundle(options: BundleOptions): Record<string, unknown> {
  const createdAt = options.createdAt ?? DEFAULT_CLOCK_START;
  sequence += 1;
  const bundle: Record<string, unknown> = {
    messageId: options.messageId ?? fakeMessageId(sequence),
    originNodeId: options.originNodeId,
    destinationNodeId: options.destinationNodeId,
    priority: options.priority ?? "NORMAL",
    createdAt,
    expiresAt: options.expiresAt ?? createdAt + (options.ttlMs ?? 86_400_000),
    hopLimit: options.hopLimit ?? 8,
    hopCount: options.hopCount ?? 0,
    payload: options.payload ?? { text: "test payload" },
    kind: options.kind ?? "DATA",
  };
  if (options.ackFor !== undefined) bundle["ackFor"] = options.ackFor;
  if (options.signature !== undefined) bundle["signature"] = options.signature;
  return bundle;
}

export interface ReceiptOptions {
  messageId: MessageId;
  issuingNodeId: NodeId;
  receiptType?: DeliveryReceipt["receiptType"];
  receiptTime?: number;
}

/** Build a DeliveryReceipt (default `hop`) and validate it with the public `validateDeliveryReceipt`. */
export function makeReceipt(options: ReceiptOptions): DeliveryReceipt {
  const candidate = {
    messageId: options.messageId,
    receiptType: options.receiptType ?? "hop",
    issuingNodeId: options.issuingNodeId,
    receiptTime: options.receiptTime ?? DEFAULT_CLOCK_START,
  };
  const result = validateDeliveryReceipt(candidate);
  if (!result.ok) {
    throw new Error(`makeReceipt produced an invalid receipt: ${JSON.stringify(result.error.issues)}`);
  }
  return result.value;
}
