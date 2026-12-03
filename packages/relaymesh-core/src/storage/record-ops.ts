import {
  ForwardingHistoryEntrySchema,
  JsonValueSchema,
  VersionVectorSchema,
  type ApplicationEvent,
  type DeliveryReceipt,
  type ForwardingHistoryEntry,
  type MessageId,
  type NeighborRecord,
  type NodeId,
  type VersionVector,
} from "../protocol/schemas.js";
import {
  validateApplicationEvent,
  validateDeliveryReceipt,
  validateNeighborRecord,
  validateNodeId,
  validateVersionVector,
  type ValidationResult,
} from "../protocol/validator.js";
import type { Db } from "./database.js";
import {
  mapSqliteError,
  storageErr,
  storageOk,
  validationError,
  type StorageError,
  type StorageResult,
} from "./errors.js";

type Validated<T> = { ok: true; value: T } | { ok: false; error: StorageError };

function fromValidation<T>(result: ValidationResult<T>): Validated<T> {
  return result.ok ? result : { ok: false, error: validationError(result.error) };
}

function validateForwardingEntry(input: unknown): Validated<ForwardingHistoryEntry> {
  const parsed = ForwardingHistoryEntrySchema.safeParse(input);
  if (parsed.success) {
    return { ok: true, value: parsed.data };
  }
  return {
    ok: false,
    error: {
      kind: "validation",
      issues: parsed.error.issues.map((i) => ({ path: i.path.join("."), message: i.message })),
    },
  };
}

function validateMessageId(input: unknown): Validated<MessageId> {
  const parsed = ForwardingHistoryEntrySchema.shape.messageId.safeParse(input);
  if (parsed.success) {
    return { ok: true, value: parsed.data };
  }
  return {
    ok: false,
    error: { kind: "validation", issues: parsed.error.issues.map((i) => ({ path: "messageId", message: i.message })) },
  };
}

function validateRecordId(input: unknown): Validated<string> {
  if (typeof input === "string" && input.length > 0) {
    return { ok: true, value: input };
  }
  return { ok: false, error: { kind: "validation", issues: [{ path: "recordId", message: "must be a non-empty string" }] } };
}

function validateEventId(input: unknown): Validated<string> {
  const parsed = ForwardingHistoryEntrySchema.shape.messageId.safeParse(input);
  if (parsed.success) {
    return { ok: true, value: parsed.data };
  }
  return {
    ok: false,
    error: { kind: "validation", issues: parsed.error.issues.map((i) => ({ path: "eventId", message: i.message })) },
  };
}

interface ReceiptRow {
  message_id: string;
  receipt_type: "hop" | "destination";
  issuing_node_id: string;
  receipt_time: number;
}

interface ForwardingRow {
  message_id: string;
  forwarded_to_node_id: string;
  forward_time: number;
}

interface NeighborRow {
  node_id: string;
  last_seen_at: number | null;
}

interface EventRow {
  event_id: string;
  record_id: string;
  origin_node_id: string;
  payload_json: string;
  version_vector_json: string;
}

/** Parse stored JSON and re-validate; a corrupt row is reported as an `io` error. */
function parseStored<T>(
  db: Db,
  json: string,
  parse: (value: unknown) => { success: true; data: T } | { success: false },
): StorageResult<T> {
  try {
    const parsed = parse(JSON.parse(json) as unknown);
    if (parsed.success) {
      return storageOk(parsed.data);
    }
    return storageErr({ kind: "io", path: db.name, cause: "stored JSON failed schema validation" });
  } catch (err) {
    return storageErr(mapSqliteError(err, db.name));
  }
}

/**
 * Receipt, forwarding-history, neighbor, application-event and
 * synchronization-metadata operations. Every record is validated before any
 * SQL runs, statements use bound parameters, and driver errors are mapped to
 * StorageError. Receipts and forwarding history are append-only: no update or
 * delete path is exposed.
 */
export function createRecordOps(db: Db) {
  const messageExists = db.prepare("SELECT 1 AS found FROM messages WHERE message_id = ?");
  const insertReceipt = db.prepare(
    `INSERT OR IGNORE INTO delivery_receipts (message_id, receipt_type, issuing_node_id, receipt_time)
     VALUES (?, ?, ?, ?)`,
  );
  const selectReceipts = db.prepare(
    "SELECT message_id, receipt_type, issuing_node_id, receipt_time FROM delivery_receipts WHERE message_id = ? ORDER BY id",
  );
  const insertForwarding = db.prepare(
    `INSERT OR IGNORE INTO forwarding_history (message_id, forwarded_to_node_id, forward_time)
     VALUES (?, ?, ?)`,
  );
  const selectForwarding = db.prepare(
    "SELECT message_id, forwarded_to_node_id, forward_time FROM forwarding_history WHERE message_id = ? ORDER BY id",
  );
  const upsertNeighborStmt = db.prepare(
    `INSERT INTO neighbors (node_id, last_seen_at, updated_at) VALUES (?, ?, ?)
     ON CONFLICT(node_id) DO UPDATE SET last_seen_at = excluded.last_seen_at, updated_at = excluded.updated_at`,
  );
  const selectNeighbor = db.prepare("SELECT node_id, last_seen_at FROM neighbors WHERE node_id = ?");
  const selectNeighbors = db.prepare("SELECT node_id, last_seen_at FROM neighbors ORDER BY node_id");
  const insertEvent = db.prepare(
    `INSERT OR IGNORE INTO application_events (event_id, record_id, origin_node_id, payload_json, version_vector_json)
     VALUES (?, ?, ?, ?, ?)`,
  );
  const selectEvent = db.prepare(
    "SELECT event_id, record_id, origin_node_id, payload_json, version_vector_json FROM application_events WHERE event_id = ?",
  );
  const upsertSync = db.prepare(
    `INSERT INTO synchronization_metadata (record_id, version_vector_json, updated_at) VALUES (?, ?, ?)
     ON CONFLICT(record_id) DO UPDATE SET version_vector_json = excluded.version_vector_json, updated_at = excluded.updated_at`,
  );
  const selectSync = db.prepare("SELECT version_vector_json FROM synchronization_metadata WHERE record_id = ?");

  /** Returns an error result when the message is unknown, otherwise undefined. */
  function requireMessage(messageId: MessageId): StorageError | undefined {
    if (messageExists.get(messageId) === undefined) {
      return { kind: "constraint", message: `messages row not found for ${messageId}` };
    }
    return undefined;
  }

  function guard<T>(fn: () => StorageResult<T>): StorageResult<T> {
    try {
      return fn();
    } catch (err) {
      return storageErr(mapSqliteError(err, db.name));
    }
  }

  function toNeighbor(row: NeighborRow): NeighborRecord {
    return row.last_seen_at === null
      ? { nodeId: row.node_id }
      : { nodeId: row.node_id, lastSeenAt: row.last_seen_at };
  }

  return {
    appendDeliveryReceipt(receipt: DeliveryReceipt): StorageResult<void> {
      const v = fromValidation(validateDeliveryReceipt(receipt));
      if (!v.ok) return storageErr(v.error);
      const r = v.value;
      return guard(() => {
        const missing = requireMessage(r.messageId);
        if (missing) return storageErr(missing);
        insertReceipt.run(r.messageId, r.receiptType, r.issuingNodeId, r.receiptTime);
        return storageOk(undefined);
      });
    },

    getDeliveryReceipts(messageId: MessageId): StorageResult<DeliveryReceipt[]> {
      const v = validateMessageId(messageId);
      if (!v.ok) return storageErr(v.error);
      return guard(() => {
        const rows = selectReceipts.all(v.value) as ReceiptRow[];
        return storageOk(
          rows.map((row) => ({
            messageId: row.message_id,
            receiptType: row.receipt_type,
            issuingNodeId: row.issuing_node_id,
            receiptTime: row.receipt_time,
          })),
        );
      });
    },

    appendForwardingHistory(entry: ForwardingHistoryEntry): StorageResult<void> {
      const v = validateForwardingEntry(entry);
      if (!v.ok) return storageErr(v.error);
      const e = v.value;
      return guard(() => {
        const missing = requireMessage(e.messageId);
        if (missing) return storageErr(missing);
        insertForwarding.run(e.messageId, e.forwardedToNodeId, e.forwardTime);
        return storageOk(undefined);
      });
    },

    getForwardingHistory(messageId: MessageId): StorageResult<ForwardingHistoryEntry[]> {
      const v = validateMessageId(messageId);
      if (!v.ok) return storageErr(v.error);
      return guard(() => {
        const rows = selectForwarding.all(v.value) as ForwardingRow[];
        return storageOk(
          rows.map((row) => ({
            messageId: row.message_id,
            forwardedToNodeId: row.forwarded_to_node_id,
            forwardTime: row.forward_time,
          })),
        );
      });
    },

    upsertNeighbor(neighbor: NeighborRecord): StorageResult<void> {
      const v = fromValidation(validateNeighborRecord(neighbor));
      if (!v.ok) return storageErr(v.error);
      const n = v.value;
      return guard(() => {
        // updated_at is bookkeeping only; it is never used to order or resolve data.
        upsertNeighborStmt.run(n.nodeId, n.lastSeenAt ?? null, Date.now());
        return storageOk(undefined);
      });
    },

    getNeighbor(nodeId: NodeId): StorageResult<NeighborRecord | undefined> {
      const v = fromValidation(validateNodeId(nodeId));
      if (!v.ok) return storageErr(v.error);
      return guard(() => {
        const row = selectNeighbor.get(v.value) as NeighborRow | undefined;
        return storageOk(row === undefined ? undefined : toNeighbor(row));
      });
    },

    listNeighbors(): StorageResult<NeighborRecord[]> {
      return guard(() => storageOk((selectNeighbors.all() as NeighborRow[]).map(toNeighbor)));
    },

    recordApplicationEvent(event: ApplicationEvent): StorageResult<void> {
      const v = fromValidation(validateApplicationEvent(event));
      if (!v.ok) return storageErr(v.error);
      const e = v.value;
      return guard(() => {
        insertEvent.run(
          e.eventId,
          e.recordId,
          e.originNodeId,
          JSON.stringify(e.payload),
          JSON.stringify(e.versionVector),
        );
        return storageOk(undefined);
      });
    },

    getApplicationEvent(eventId: string): StorageResult<ApplicationEvent | undefined> {
      const v = validateEventId(eventId);
      if (!v.ok) return storageErr(v.error);
      return guard(() => {
        const row = selectEvent.get(v.value) as EventRow | undefined;
        if (row === undefined) return storageOk(undefined);
        const payload = parseStored(db, row.payload_json, (x) => JsonValueSchema.safeParse(x));
        if (!payload.ok) return payload;
        const vv = parseStored(db, row.version_vector_json, (x) => VersionVectorSchema.safeParse(x));
        if (!vv.ok) return vv;
        return storageOk({
          eventId: row.event_id,
          recordId: row.record_id,
          originNodeId: row.origin_node_id,
          payload: payload.value,
          versionVector: vv.value,
        });
      });
    },

    setSyncMetadata(recordId: string, versionVector: VersionVector): StorageResult<void> {
      const id = validateRecordId(recordId);
      if (!id.ok) return storageErr(id.error);
      const vv = fromValidation(validateVersionVector(versionVector));
      if (!vv.ok) return storageErr(vv.error);
      return guard(() => {
        upsertSync.run(id.value, JSON.stringify(vv.value), Date.now());
        return storageOk(undefined);
      });
    },

    getSyncMetadata(recordId: string): StorageResult<VersionVector | undefined> {
      const id = validateRecordId(recordId);
      if (!id.ok) return storageErr(id.error);
      return guard(() => {
        const row = selectSync.get(id.value) as { version_vector_json: string } | undefined;
        if (row === undefined) return storageOk(undefined);
        return parseStored(db, row.version_vector_json, (x) => VersionVectorSchema.safeParse(x));
      });
    },
  };
}

export type RecordOps = ReturnType<typeof createRecordOps>;
