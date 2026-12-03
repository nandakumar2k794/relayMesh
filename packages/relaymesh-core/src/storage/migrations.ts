/** Minimal database surface a migration may use (keeps this file driver-free). */
export interface MigrationDb {
  exec(sql: string): unknown;
}

export interface Migration {
  /** Positive integer; migrations are applied in ascending order. */
  version: number;
  up(db: MigrationDb): void;
}

const MIGRATION_1_SQL = `
CREATE TABLE IF NOT EXISTS migrations (
  version INTEGER PRIMARY KEY,
  applied_at INTEGER NOT NULL
);

CREATE TABLE nodes (
  node_id TEXT PRIMARY KEY,
  is_local INTEGER NOT NULL DEFAULT 0,
  created_at INTEGER NOT NULL
);

CREATE TABLE neighbors (
  node_id TEXT PRIMARY KEY,
  last_seen_at INTEGER,
  updated_at INTEGER NOT NULL
);

CREATE TABLE messages (
  message_id TEXT PRIMARY KEY,
  origin_node_id TEXT NOT NULL,
  destination_node_id TEXT NOT NULL,
  priority TEXT NOT NULL,
  priority_rank INTEGER NOT NULL,
  created_at INTEGER NOT NULL,
  expires_at INTEGER NOT NULL,
  hop_limit INTEGER NOT NULL,
  bundle_json TEXT NOT NULL
);

CREATE TABLE outgoing_queue (
  message_id TEXT PRIMARY KEY REFERENCES messages(message_id),
  next_hop_node_id TEXT NOT NULL,
  attempt_count INTEGER NOT NULL DEFAULT 0,
  next_attempt_at INTEGER NOT NULL,
  state TEXT NOT NULL DEFAULT 'pending'
);

CREATE TABLE incoming_queue (
  message_id TEXT PRIMARY KEY REFERENCES messages(message_id),
  received_at INTEGER NOT NULL,
  state TEXT NOT NULL DEFAULT 'pending'
);

CREATE TABLE delivery_receipts (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  message_id TEXT NOT NULL REFERENCES messages(message_id),
  receipt_type TEXT NOT NULL,
  issuing_node_id TEXT NOT NULL,
  receipt_time INTEGER NOT NULL,
  UNIQUE (message_id, receipt_type, issuing_node_id)
);

CREATE TABLE forwarding_history (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  message_id TEXT NOT NULL REFERENCES messages(message_id),
  forwarded_to_node_id TEXT NOT NULL,
  forward_time INTEGER NOT NULL,
  UNIQUE (message_id, forwarded_to_node_id)
);

CREATE TABLE application_events (
  event_id TEXT PRIMARY KEY,
  record_id TEXT NOT NULL,
  origin_node_id TEXT NOT NULL,
  payload_json TEXT NOT NULL,
  version_vector_json TEXT NOT NULL
);

CREATE TABLE synchronization_metadata (
  record_id TEXT PRIMARY KEY,
  version_vector_json TEXT NOT NULL,
  updated_at INTEGER NOT NULL
);
`;

/**
 * Ordered migrations. Migration 1 creates the schema only; it never inserts
 * the local node (that happens after migrations, in `openDatabase`).
 */
export const MIGRATIONS: readonly Migration[] = [
  {
    version: 1,
    up(db) {
      db.exec(MIGRATION_1_SQL);
    },
  },
];
