import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import fc from "fast-check";
import type {
  ApplicationEvent,
  DeliveryReceipt,
  ForwardingHistoryEntry,
  MessageId,
  NeighborRecord,
  NodeId,
} from "../protocol/schemas.js";
import type { OutgoingState, OutgoingStatePatch } from "../storage/types.js";
import { jsonValueArb, messageIdArb, nodeIdArb, versionVectorArb } from "./arbitraries-protocol.js";

const timestampArb: fc.Arbitrary<number> = fc.integer({ min: 0, max: 2 ** 40 });

/** Delivery receipt for the given message id (the message must be stored first). */
export function deliveryReceiptArbFor(messageId: MessageId): fc.Arbitrary<DeliveryReceipt> {
  return fc.record({
    messageId: fc.constant(messageId),
    receiptType: fc.constantFrom<DeliveryReceipt["receiptType"][]>("hop", "destination"),
    issuingNodeId: nodeIdArb,
    receiptTime: timestampArb,
  });
}

/** Delivery receipt with an arbitrary message id. */
export const deliveryReceiptArb: fc.Arbitrary<DeliveryReceipt> = messageIdArb.chain(deliveryReceiptArbFor);

/** Forwarding history entry for the given message id (the message must be stored first). */
export function forwardingEntryArbFor(messageId: MessageId): fc.Arbitrary<ForwardingHistoryEntry> {
  return fc.record({
    messageId: fc.constant(messageId),
    forwardedToNodeId: nodeIdArb,
    forwardTime: timestampArb,
  });
}

/** Forwarding history entry with an arbitrary message id. */
export const forwardingEntryArb: fc.Arbitrary<ForwardingHistoryEntry> = messageIdArb.chain(forwardingEntryArbFor);

/** Neighbor record; lastSeenAt is present or absent. */
export const neighborArb: fc.Arbitrary<NeighborRecord> = fc
  .record({ nodeId: nodeIdArb, lastSeenAt: fc.option(timestampArb, { nil: undefined }) })
  .map((r): NeighborRecord => (r.lastSeenAt === undefined ? { nodeId: r.nodeId } : { nodeId: r.nodeId, lastSeenAt: r.lastSeenAt }));

/** Neighbors with distinct node ids. */
export const neighborListArb: fc.Arbitrary<NeighborRecord[]> = fc.uniqueArray(neighborArb, {
  selector: (n) => n.nodeId,
  maxLength: 8,
});

/** Application event with a non-empty record id. */
export const applicationEventArb: fc.Arbitrary<ApplicationEvent> = fc.record({
  eventId: fc.uuid(),
  recordId: fc.string({ minLength: 1, maxLength: 16 }),
  originNodeId: nodeIdArb,
  payload: jsonValueArb,
  versionVector: versionVectorArb,
});

export const outgoingStateArb: fc.Arbitrary<OutgoingState> = fc.constantFrom<OutgoingState[]>(
  "pending",
  "in_flight",
  "done",
  "failed",
);

/** Outgoing state patch with any subset of fields (possibly empty). */
export const outgoingPatchArb: fc.Arbitrary<OutgoingStatePatch> = fc
  .record(
    {
      state: outgoingStateArb,
      attemptCount: fc.integer({ min: 0, max: 100 }),
      nextAttemptAt: timestampArb,
    },
    { requiredKeys: [] },
  )
  .map((p): OutgoingStatePatch => p);

/** Next-hop node id for enqueueOutgoing. */
export const nextHopArb: fc.Arbitrary<NodeId> = nodeIdArb;

export interface TempDatabase {
  /** Path of a (not yet created) database file inside a fresh temporary directory. */
  readonly path: string;
  /** Removes the temporary directory and everything in it. Safe to call repeatedly. */
  cleanup(): void;
}

/** Creates a temporary directory via mkdtemp and returns a database path inside it plus a cleanup function. */
export function createTempDatabase(fileName = "node.db"): TempDatabase {
  const dir = mkdtempSync(join(tmpdir(), "relaymesh-db-"));
  return {
    path: join(dir, fileName),
    cleanup(): void {
      rmSync(dir, { recursive: true, force: true });
    },
  };
}
