import type {
  ApplicationEvent,
  Bundle,
  DeliveryReceipt,
  ForwardingHistoryEntry,
  MessageId,
  NeighborRecord,
  NodeId,
  VersionVector,
} from "../protocol/schemas.js";
import type { StorageResult } from "./errors.js";

export type OutgoingState = "pending" | "in_flight" | "done" | "failed";

export interface OutgoingQueueRow {
  messageId: MessageId;
  nextHopNodeId: NodeId;
  attemptCount: number;
  nextAttemptAt: number;
  state: OutgoingState;
}

/** Fields omitted from a patch are left unchanged. */
export interface OutgoingStatePatch {
  state?: OutgoingState;
  attemptCount?: number;
  nextAttemptAt?: number;
}

export interface IncomingQueueRow {
  messageId: MessageId;
  receivedAt: number;
  state: "pending" | "done";
}

export interface OpenStorageOptions {
  /** File path or ":memory:". */
  path: string;
  localNodeId: NodeId;
}

export interface Storage {
  close(): void;

  storeBundle(bundle: Bundle): StorageResult<{ duplicate: boolean }>;
  getBundle(messageId: MessageId): StorageResult<Bundle | undefined>;

  enqueueOutgoing(bundle: Bundle, nextHopNodeId: NodeId): StorageResult<{ duplicate: boolean }>;
  enqueueIncoming(bundle: Bundle): StorageResult<{ duplicate: boolean }>;
  listPendingOutgoing(): StorageResult<OutgoingQueueRow[]>;
  listOutgoing(): StorageResult<OutgoingQueueRow[]>;
  updateOutgoingState(messageId: MessageId, patch: OutgoingStatePatch): StorageResult<void>;
  recoverInFlight(): StorageResult<{ recovered: number }>;
  listPendingIncoming(): StorageResult<IncomingQueueRow[]>;
  markIncomingDone(messageId: MessageId): StorageResult<void>;

  appendDeliveryReceipt(receipt: DeliveryReceipt): StorageResult<void>;
  getDeliveryReceipts(messageId: MessageId): StorageResult<DeliveryReceipt[]>;
  appendForwardingHistory(entry: ForwardingHistoryEntry): StorageResult<void>;
  getForwardingHistory(messageId: MessageId): StorageResult<ForwardingHistoryEntry[]>;

  upsertNeighbor(neighbor: NeighborRecord): StorageResult<void>;
  getNeighbor(nodeId: NodeId): StorageResult<NeighborRecord | undefined>;
  listNeighbors(): StorageResult<NeighborRecord[]>;

  recordApplicationEvent(event: ApplicationEvent): StorageResult<void>;
  getApplicationEvent(eventId: string): StorageResult<ApplicationEvent | undefined>;

  setSyncMetadata(recordId: string, versionVector: VersionVector): StorageResult<void>;
  getSyncMetadata(recordId: string): StorageResult<VersionVector | undefined>;
}
