import type { Bundle, MessageId, NodeId, Priority } from "../protocol/schemas.js";
import { printBundle } from "../protocol/pretty-print.js";
import { validateBundle, validateNodeId } from "../protocol/validator.js";
import type { Db } from "./database.js";
import {
  mapSqliteError,
  storageErr,
  storageOk,
  validationError,
  type StorageResult,
} from "./errors.js";
import type {
  IncomingQueueRow,
  OutgoingQueueRow,
  OutgoingState,
  OutgoingStatePatch,
} from "./types.js";

export interface BundleOps {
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
}

const PRIORITY_RANK: Record<Priority, number> = { CRITICAL: 0, HIGH: 1, NORMAL: 2, LOW: 3 };

const OUTGOING_STATES: readonly OutgoingState[] = ["pending", "in_flight", "done", "failed"];

/** Whitelist mapping patch fields to outgoing_queue column names. */
const PATCH_COLUMNS = {
  state: "state",
  attemptCount: "attempt_count",
  nextAttemptAt: "next_attempt_at",
} as const;

const ROW_NOT_FOUND = "outgoing_queue row not found";

interface OutgoingRowRecord {
  message_id: string;
  next_hop_node_id: string;
  attempt_count: number;
  next_attempt_at: number;
  state: string;
}

function toOutgoingQueueRow(r: OutgoingRowRecord): OutgoingQueueRow {
  return {
    messageId: r.message_id,
    nextHopNodeId: r.next_hop_node_id,
    attemptCount: r.attempt_count,
    nextAttemptAt: r.next_attempt_at,
    state: r.state as OutgoingState,
  };
}

interface IncomingRowRecord {
  message_id: string;
  received_at: number;
  state: string;
}

function isNonNegativeInt(value: unknown): value is number {
  return typeof value === "number" && Number.isInteger(value) && value >= 0;
}

/**
 * Bundle and queue operations over an open Node_Database.
 * Every statement uses bound parameters; driver errors are mapped to StorageError.
 */
export function createBundleOps(db: Db): BundleOps {
  const path = db.name;

  const insertMessageSql =
    "INSERT OR IGNORE INTO messages (message_id, origin_node_id, destination_node_id, priority, priority_rank, created_at, expires_at, hop_limit, bundle_json) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)";

  /** Returns true when a new messages row was inserted. */
  function insertMessage(bundle: Bundle): boolean {
    const info = db
      .prepare(insertMessageSql)
      .run(
        bundle.messageId,
        bundle.originNodeId,
        bundle.destinationNodeId,
        bundle.priority,
        PRIORITY_RANK[bundle.priority],
        bundle.createdAt,
        bundle.expiresAt,
        bundle.hopLimit,
        printBundle(bundle),
      );
    return info.changes > 0;
  }

  function storeBundle(input: Bundle): StorageResult<{ duplicate: boolean }> {
    const v = validateBundle(input);
    if (!v.ok) return storageErr(validationError(v.error));
    try {
      return storageOk({ duplicate: !insertMessage(v.value) });
    } catch (err) {
      return storageErr(mapSqliteError(err, path));
    }
  }

  function getBundle(messageId: MessageId): StorageResult<Bundle | undefined> {
    try {
      const row = db.prepare("SELECT bundle_json FROM messages WHERE message_id = ?").get(messageId) as
        | { bundle_json: string }
        | undefined;
      if (row === undefined) return storageOk(undefined);
      const v = validateBundle(JSON.parse(row.bundle_json));
      if (!v.ok) return storageErr(validationError(v.error));
      return storageOk(v.value);
    } catch (err) {
      return storageErr(mapSqliteError(err, path));
    }
  }

  function enqueueOutgoing(
    input: Bundle,
    nextHopNodeId: NodeId,
  ): StorageResult<{ duplicate: boolean }> {
    const v = validateBundle(input);
    if (!v.ok) return storageErr(validationError(v.error));
    const hop = validateNodeId(nextHopNodeId);
    if (!hop.ok) return storageErr(validationError(hop.error));
    const bundle = v.value;
    try {
      const duplicate = db.transaction((): boolean => {
        if (!insertMessage(bundle)) return true;
        db.prepare(
          "INSERT INTO outgoing_queue (message_id, next_hop_node_id, attempt_count, next_attempt_at, state) VALUES (?, ?, 0, ?, 'pending')",
        ).run(bundle.messageId, hop.value, Date.now());
        return false;
      })();
      return storageOk({ duplicate });
    } catch (err) {
      return storageErr(mapSqliteError(err, path));
    }
  }

  function enqueueIncoming(input: Bundle): StorageResult<{ duplicate: boolean }> {
    const v = validateBundle(input);
    if (!v.ok) return storageErr(validationError(v.error));
    const bundle = v.value;
    try {
      const duplicate = db.transaction((): boolean => {
        if (!insertMessage(bundle)) return true;
        db.prepare(
          "INSERT INTO incoming_queue (message_id, received_at, state) VALUES (?, ?, 'pending')",
        ).run(bundle.messageId, Date.now());
        return false;
      })();
      return storageOk({ duplicate });
    } catch (err) {
      return storageErr(mapSqliteError(err, path));
    }
  }

  function listPendingOutgoing(): StorageResult<OutgoingQueueRow[]> {
    try {
      const rows = db
        .prepare(
          "SELECT q.message_id, q.next_hop_node_id, q.attempt_count, q.next_attempt_at, q.state FROM outgoing_queue q JOIN messages m ON m.message_id = q.message_id WHERE q.state = ? ORDER BY m.priority_rank ASC, q.next_attempt_at ASC, q.rowid ASC",
        )
        .all("pending") as OutgoingRowRecord[];
      return storageOk(rows.map(toOutgoingQueueRow));
    } catch (err) {
      return storageErr(mapSqliteError(err, path));
    }
  }

  function listOutgoing(): StorageResult<OutgoingQueueRow[]> {
    try {
      const rows = db
        .prepare(
          "SELECT q.message_id, q.next_hop_node_id, q.attempt_count, q.next_attempt_at, q.state FROM outgoing_queue q JOIN messages m ON m.message_id = q.message_id ORDER BY m.priority_rank ASC, q.next_attempt_at ASC, q.rowid ASC",
        )
        .all() as OutgoingRowRecord[];
      return storageOk(rows.map(toOutgoingQueueRow));
    } catch (err) {
      return storageErr(mapSqliteError(err, path));
    }
  }

  function updateOutgoingState(
    messageId: MessageId,
    patch: OutgoingStatePatch,
  ): StorageResult<void> {
    const issues: { path: string; message: string }[] = [];
    if (patch.state !== undefined && !OUTGOING_STATES.includes(patch.state)) {
      issues.push({ path: "state", message: "invalid outgoing state" });
    }
    if (patch.attemptCount !== undefined && !isNonNegativeInt(patch.attemptCount)) {
      issues.push({ path: "attemptCount", message: "must be a non-negative integer" });
    }
    if (patch.nextAttemptAt !== undefined && !isNonNegativeInt(patch.nextAttemptAt)) {
      issues.push({ path: "nextAttemptAt", message: "must be a non-negative integer" });
    }
    if (issues.length > 0) return storageErr({ kind: "validation", issues });

    const assignments: string[] = [];
    const values: (string | number)[] = [];
    for (const field of Object.keys(PATCH_COLUMNS) as (keyof typeof PATCH_COLUMNS)[]) {
      const value = patch[field];
      if (value !== undefined) {
        assignments.push(`${PATCH_COLUMNS[field]} = ?`);
        values.push(value);
      }
    }
    if (assignments.length === 0) return storageOk(undefined);

    try {
      const info = db
        .prepare(`UPDATE outgoing_queue SET ${assignments.join(", ")} WHERE message_id = ?`)
        .run(...values, messageId);
      if (info.changes === 0) return storageErr({ kind: "constraint", message: ROW_NOT_FOUND });
      return storageOk(undefined);
    } catch (err) {
      return storageErr(mapSqliteError(err, path));
    }
  }

  function recoverInFlight(): StorageResult<{ recovered: number }> {
    try {
      const info = db
        .prepare("UPDATE outgoing_queue SET state = 'pending' WHERE state = ?")
        .run("in_flight");
      return storageOk({ recovered: info.changes });
    } catch (err) {
      return storageErr(mapSqliteError(err, path));
    }
  }

  function listPendingIncoming(): StorageResult<IncomingQueueRow[]> {
    try {
      const rows = db
        .prepare(
          "SELECT message_id, received_at, state FROM incoming_queue WHERE state = ? ORDER BY received_at ASC, rowid ASC",
        )
        .all("pending") as IncomingRowRecord[];
      return storageOk(
        rows.map(
          (r): IncomingQueueRow => ({
            messageId: r.message_id,
            receivedAt: r.received_at,
            state: r.state as IncomingQueueRow["state"],
          }),
        ),
      );
    } catch (err) {
      return storageErr(mapSqliteError(err, path));
    }
  }

  function markIncomingDone(messageId: MessageId): StorageResult<void> {
    try {
      const info = db
        .prepare("UPDATE incoming_queue SET state = 'done' WHERE message_id = ?")
        .run(messageId);
      if (info.changes === 0) {
        return storageErr({ kind: "constraint", message: "incoming_queue row not found" });
      }
      return storageOk(undefined);
    } catch (err) {
      return storageErr(mapSqliteError(err, path));
    }
  }

  return {
    storeBundle,
    getBundle,
    enqueueOutgoing,
    enqueueIncoming,
    listPendingOutgoing,
    listOutgoing,
    updateOutgoingState,
    recoverInFlight,
    listPendingIncoming,
    markIncomingDone,
  };
}
