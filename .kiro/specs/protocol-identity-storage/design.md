# Design Document

## Overview

This design covers the three modules that make up Phase 1 of `packages/relaymesh-core`:

1. **Protocol module** — zod schemas and inferred types for `Bundle`, `Priority`, `Node_ID`, `Message_ID`, delivery receipts, neighbor records, application events, and `Version_Vector`, plus a `Validator` entry point and a deterministic pretty-printer.
2. **Identity module** — Ed25519 node identity generation, in-memory signing, and save/load of a private key `Key_File` outside source control.
3. **Storage module** — a `better-sqlite3`-backed, per-node `Node_Database` with a migration runner, the nine §6 entity tables, and typed CRUD/append operations.

All three modules are pure TypeScript/Node, synchronous or `async` only where a library forces it (libsodium init, file I/O). Nothing in this phase opens a socket, starts an HTTP server, signs or verifies a `Bundle`, encrypts a payload, or resolves a conflict. Version vectors are stored and compared; no merge logic exists. Serialization is JSON only (`scope-24h`), confirming the existing `product.md` §4 note that CBOR is a later, planned format, not part of this phase.

This design satisfies architecture steering §12 items 1–2 ("Shared protocol types and node identity" and "Independent node storage") and the coding-standards rule to implement only the requested scope.

## Architecture

```mermaid
graph TD
    subgraph "@relaymesh/core (packages/relaymesh-core)"
        P[Protocol Module<br/>schemas, Validator, pretty-printer]
        V[Version Vector Module<br/>compare, increment]
        I[Identity Module<br/>generate, save, load, sign]
        S[Storage Module<br/>open, migrate, CRUD]
    end

    I -- "Node_ID, public key" --> S
    P -- "schemas used to validate rows" --> S
    V -- "Version_Vector type + comparator" --> P
    V -- "Version_Vector used in app_events / sync_metadata rows" --> S

    S -- "better-sqlite3 (sole importer)" --> DB[(Node_Database<br/>SQLite file or :memory:)]
    I -- "libsodium-wrappers" --> SODIUM[(libsodium)]
    I -- "fs" --> KEYFILE[(Key_File, outside VCS)]
```

Module boundaries mirror the Entity_Tables/Protocol_Schemas split required by Requirement 9.5 and the architectural-boundaries steering rule ("storage operations must be separated from routing decisions", "protocol contracts must be shared across modules"). The Storage module depends on the Protocol module (to validate rows before writing) and on the Identity module only for the `Node_ID` string type — it never imports the private key or `better-sqlite3` usage from any other module (Requirement 5.11).

No module in this package imports React, Fastify, or any transport/UI code (Requirement 1.12, architecture §11).

## Components and Interfaces

### 1. Protocol Module (`src/protocol/`)

```ts
// schemas.ts
export const PrioritySchema = z.enum(["CRITICAL", "HIGH", "NORMAL", "LOW"]);
export type Priority = z.infer<typeof PrioritySchema>;

export const NodeIdSchema = z.string().regex(/^[0-9a-f]{64}$/);
export type NodeId = z.infer<typeof NodeIdSchema>;

export const MessageIdSchema = z.string().uuid();
export type MessageId = z.infer<typeof MessageIdSchema>;

export const VersionVectorSchema = z.record(NodeIdSchema, z.number().int().nonnegative());
export type VersionVector = z.infer<typeof VersionVectorSchema>;

export type JsonValue =
  | null
  | boolean
  | number
  | string
  | JsonValue[]
  | { [key: string]: JsonValue };

// Recursive JSON_Value schema (Requirements 1.17, 1.18). Numbers must be finite.
export const JsonValueSchema: z.ZodType<JsonValue> = z.lazy(() =>
  z.union([
    z.null(),
    z.boolean(),
    z.number().finite(),
    z.string(),
    z.array(JsonValueSchema),
    z.record(z.string(), JsonValueSchema),
  ]),
);

export const BundleKindSchema = z.enum(["DATA", "ACK"]);

export const BundleSchema = z.strictObject({
  messageId: MessageIdSchema,
  originNodeId: NodeIdSchema,
  destinationNodeId: NodeIdSchema,
  priority: PrioritySchema,
  createdAt: z.number().int().nonnegative(),
  expiresAt: z.number().int().nonnegative(),
  hopLimit: z.number().int().nonnegative(),
  hopCount: z.number().int().nonnegative(),
  payload: JsonValueSchema, // recursive JSON_Value; non-JSON values (undefined, functions, NaN, Infinity, ...) are rejected
  kind: BundleKindSchema.default("DATA"),
  ackFor: MessageIdSchema.optional(),
  signature: z.string().optional(),
}).superRefine(/* expiresAt > createdAt, hopCount <= hopLimit, kind/ackFor consistency */);
export type Bundle = z.infer<typeof BundleSchema>;

export const DeliveryReceiptSchema = z.strictObject({
  messageId: MessageIdSchema,
  receiptType: z.enum(["hop", "destination"]),
  issuingNodeId: NodeIdSchema,
  receiptTime: z.number().int().nonnegative(),
});

export const NeighborRecordSchema = z.strictObject({
  nodeId: NodeIdSchema,
  lastSeenAt: z.number().int().nonnegative().optional(),
});

export const ApplicationEventSchema = z.strictObject({
  eventId: z.string().uuid(),
  recordId: z.string().min(1),
  originNodeId: NodeIdSchema,
  payload: JsonValueSchema,
  versionVector: VersionVectorSchema,
});
```

```ts
// validator.ts
export type ValidationError = { kind: "validation"; issues: { path: string; message: string }[] };
export type ValidationResult<T> = { ok: true; value: T } | { ok: false; error: ValidationError };

export function validateBundle(input: unknown): ValidationResult<Bundle>;
export function validateNodeId(input: unknown): ValidationResult<NodeId>;
export function validateDeliveryReceipt(input: unknown): ValidationResult<DeliveryReceipt>;
export function validateNeighborRecord(input: unknown): ValidationResult<NeighborRecord>;
export function validateApplicationEvent(input: unknown): ValidationResult<ApplicationEvent>;
export function validateVersionVector(input: unknown): ValidationResult<VersionVector>;
```

`ValidationError.issues` gives each failing field path and message (Requirement 1.5). The `superRefine` on `BundleSchema` implements the cross-field rules (1.6, 1.7, 1.14, 1.15) that a plain zod shape cannot express; `z.strictObject` (zod's `.strict()` mode) implements 1.8 (unknown-field rejection).

```ts
// pretty-print.ts
export function canonicalJson(value: JsonValue): string; // keys sorted ascending at every nesting depth
export function printBundle(bundle: Bundle): string; // canonicalJson of the whole Bundle
export function signableBytes(bundle: Bundle): Uint8Array; // UTF-8 bytes of canonicalJson(bundle minus signature and hopCount)
```

Determinism (1.11) is achieved by a recursive canonicalizer that sorts object keys in ascending order at every depth, including inside `payload` (not `Object.keys` insertion order), independent of how the `Bundle` object was constructed. Arrays keep their element order.

`signableBytes` (Requirements 1.19, 1.20) builds a copy of the Bundle without `signature` and `hopCount`, canonicalizes it, and encodes it as UTF-8. `hopCount` is excluded because each relay increments it while forwarding, so including it would invalidate an origin signature at the first hop. This function only fixes the byte contract for the later security spec; this phase does not sign or verify any Bundle.

### 2. Version Vector Module (`src/protocol/version-vector.ts`)

```ts
export type VectorComparison = "equal" | "before" | "after" | "concurrent";

export function compareVersionVectors(a: VersionVector, b: VersionVector): VectorComparison;
export function incrementVersionVector(vector: VersionVector, nodeId: NodeId): VersionVector;
```

`compareVersionVectors` reads every key present in either vector, defaulting an absent key to `0` (Requirement 2.4), and classifies the pairwise relation (`<=` in both directions and not equal ⇒ `before`/`after`; equal on all keys ⇒ `equal`; otherwise `concurrent`). `incrementVersionVector` returns a new object (`{ ...vector, [nodeId]: (vector[nodeId] ?? 0) + 1 }`) and never mutates its argument. This module stores and compares version vectors only — no merge or manual-resolution UI, per `scope-24h`.

### 3. Identity Module (`src/identity/`)

```ts
export interface NodeIdentity {
  readonly nodeId: NodeId;
  readonly publicKey: Uint8Array;
  sign(bytes: Uint8Array): Uint8Array;
  toJSON(): { nodeId: NodeId; publicKey: string }; // never includes the private key
}

export async function generateIdentity(): Promise<NodeIdentity>;

export type IdentityError =
  | { kind: "not_found"; path: string }
  | { kind: "invalid_key_file"; path: string; reason: string }
  | { kind: "key_mismatch"; path: string };

export async function saveIdentity(
  identity: NodeIdentity,
  keyFilePath: string,
  options?: { overwrite?: boolean },
): Promise<{ ok: true } | { ok: false; error: { kind: "already_exists"; path: string } }>;

export async function loadIdentity(
  keyFilePath: string,
): Promise<{ ok: true; value: NodeIdentity } | { ok: false; error: IdentityError }>;
```

Internals:
- A module-level `sodiumReady: Promise<void>` is awaited at the top of every exported function (Requirement 3.3); libsodium-wrappers' `ready` promise is used directly.
- `generateIdentity` draws a random 32-byte seed with `sodium.randombytes_buf(sodium.crypto_sign_SEEDBYTES)`, builds the keypair with `sodium.crypto_sign_seed_keypair(seed)`, derives `nodeId = Buffer.from(publicKey).toString("hex")` (lowercase by construction), and returns a `NodeIdentity` whose private key lives only in a closure — it is not an enumerable property, so `JSON.stringify(identity)` and `console.log` cannot surface it (3.5, 3.6). `sign` calls `sodium.crypto_sign_detached(bytes, privateKey)` (3.7, 7 in Requirement 3).
- The `Key_File` stores the 32-byte Ed25519 **seed**, not libsodium's 64-byte secret key. Format: `{ "nodeId": "<hex>", "publicKey": "<base64>", "seed": "<base64>" }`, written with mode `0o600` where the platform supports it. The seed is obtained inside the Identity module (a module-private `WeakMap<NodeIdentity, Uint8Array>` or `crypto_sign_ed25519_sk_to_seed`), so it is never exposed on the `NodeIdentity` object.
- `saveIdentity` checks file existence with `fs.stat` before writing; without `overwrite: true` an existing file causes an `already_exists` error and the file is left untouched (4.5). With `overwrite: true`, or when no file exists, it writes atomically (`writeFile` to a temp path then `rename`) so a crash mid-write cannot corrupt the target file in place.
- `loadIdentity` reads and `JSON.parse`s the file; `not_found` is returned for `ENOENT` (4.3) without creating anything; parse failure, missing fields, a seed that is not 32 bytes, or a public key that is not 32 bytes yields `invalid_key_file` (4.4, 4.9, 4.10); after decoding, the module rebuilds the keypair with `crypto_sign_seed_keypair(seed)` and compares the derived public key to the stored public key, returning `key_mismatch` if they differ (4.8). It also returns `key_mismatch` when the stored `nodeId` differs from the `nodeId` derived from the rebuilt public key. File-system failures other than `ENOENT` (for example `EACCES`, or a path that is a directory) return `io` with the `path` and a `cause` containing only the error name and code, such as `Error (EACCES)`; the cause never includes file contents or key material.
- `saveIdentity` returns `io` for file-system failures (stat, write, rename) with the same `path` and name-and-code-only `cause`. It returns `invalid_key_file` (with `reason: "identity was not created by the identity module"`) when given a `NodeIdentity` that was not created by the identity module, because no seed is registered for it and so none can be written. This check runs after the `already_exists` check. The save error union is therefore `already_exists | io | invalid_key_file`, and the load error union is `not_found | invalid_key_file | key_mismatch | io`.
- Dependency pin: `libsodium-wrappers` is pinned to exactly `0.7.15` (no caret). Version 0.7.16 ships a broken ES module build: `dist/modules-esm/libsodium-wrappers.mjs` imports `./libsodium.mjs`, which exists only in the sibling `libsodium` package, so imports fail with `ERR_MODULE_NOT_FOUND` under Node ESM and Vitest. A newer version requires a deliberate bump after confirming that the ESM import works.
- Default key file paths used by tests and local dev (e.g. `nodes/relay-agent/keys/*.key.json`) are covered by a `keys/` entry already present in the repository `.gitignore`; the design adds a `*.key.json` pattern so ad-hoc paths outside a `keys/` directory are still excluded (4.6).

### 4. Storage Module (`src/storage/`)

```ts
export type StorageError =
  | { kind: "validation"; issues: { path: string; message: string }[] }
  | { kind: "duplicate"; messageId: MessageId }
  | { kind: "constraint"; message: string }
  | { kind: "io"; path: string; cause: string }
  | { kind: "migration"; failedVersion: number; cause: string }
  | { kind: "version_too_new"; foundVersion: number; knownVersion: number }
  | { kind: "node_id_mismatch"; expected: NodeId; actual: NodeId };

export type StorageResult<T> = { ok: true; value: T } | { ok: false; error: StorageError };

export interface OpenStorageOptions {
  path: string; // file path or ":memory:"
  localNodeId: NodeId;
}

export interface Storage {
  close(): void;

  storeBundle(bundle: Bundle): StorageResult<{ duplicate: boolean }>;
  getBundle(messageId: MessageId): StorageResult<Bundle | undefined>;

  enqueueOutgoing(bundle: Bundle, nextHopNodeId: NodeId): StorageResult<{ duplicate: boolean }>;
  enqueueIncoming(bundle: Bundle): StorageResult<{ duplicate: boolean }>;
  listPendingOutgoing(): StorageResult<OutgoingQueueRow[]>;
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

export function openStorage(options: OpenStorageOptions): StorageResult<Storage>;
```

Internals:
- `openStorage` opens a `better-sqlite3` `Database` (file path, or `:memory:` verbatim), runs `PRAGMA foreign_keys = ON`, and — for file-backed databases only — `PRAGMA journal_mode = WAL` (5.8, 5.9).
- A fixed, ordered array `MIGRATIONS: { version: number; up: (db) => void }[]` drives the migration runner. A `migrations(version INTEGER PRIMARY KEY, applied_at INTEGER)` bookkeeping table is created first if absent. For each migration whose version is not yet in `migrations`, the runner wraps the DDL plus the `INSERT INTO migrations` row in one `db.transaction(...)` call (5.3, 5.4); if the migration throws, `better-sqlite3`'s transaction wrapper rolls back automatically and `openStorage` returns a `{ kind: "migration", failedVersion, cause }` error, leaving the schema at the prior version (5.5). If the database's maximum recorded version exceeds the highest version in `MIGRATIONS`, `openStorage` refuses to proceed and returns `{ kind: "version_too_new", ... }` before applying anything (5.10). This phase ships exactly one migration (version 1) that creates all nine Entity_Tables (5.7) plus the foreign keys described below, so 5.6 ("already latest, apply nothing") is naturally exercised on every second call to `openStorage` against the same file.
- `storeBundle` validates with `validateBundle`, then runs `INSERT OR IGNORE INTO messages (...)`. A `changes === 0` result (row already existed) is reported back as `{ ok: true, value: { duplicate: true } }` without altering the existing row (6.6); the Protocol_Schema validation happens before any SQL executes, so an invalid bundle never reaches `better-sqlite3` and the database is left untouched (6.2, 6.3).
- `enqueueOutgoing`/`enqueueIncoming` validate the Bundle, then run the `messages` insert-or-ignore and the corresponding queue-table insert inside one `db.transaction(...)` call (6.7, 6.8). If the `messages` insert reports `changes === 0` (the `messageId` already exists), the transaction writes nothing further and the call returns `{ ok: true, value: { duplicate: true } }` rather than a constraint error (6.17 to 6.21). A new `messageId` returns `{ duplicate: false }`. Duplicate detection is by `messageId` alone, whichever queue the earlier copy went to.
- `updateOutgoingState(messageId, patch)` takes `OutgoingStatePatch = { state?: OutgoingState; attemptCount?: number; nextAttemptAt?: number }`. It validates the patch (state in the allowed set, counters non-negative integers), then runs one `UPDATE outgoing_queue SET ...` that assigns only the supplied fields, built from a fixed whitelist of column names with bound values, so omitted fields are unchanged (6.22, 6.23). An empty patch is a successful no-op. If no row matches `messageId`, it returns `{ kind: "constraint", message: "outgoing_queue row not found" }` (see the decision note under Error Handling).
- `recoverInFlight()` runs `UPDATE outgoing_queue SET state = 'pending' WHERE state = 'in_flight'` and returns the number of rows changed. It is intended to be called once after open, for restart recovery (6.24).
- `listPendingIncoming()` returns `incoming_queue` rows with `state = 'pending'` ordered by `received_at` ascending (6.25). `markIncomingDone(messageId)` sets `state = 'done'` on the matching row; an unknown `messageId` returns the same `constraint` error as `updateOutgoingState` (6.26).
- `getDeliveryReceipts(messageId)` and `getForwardingHistory(messageId)` return all rows for that `messageId` in insertion order (`ORDER BY id`), and an empty array when there are none (6.27, 6.28). `listNeighbors()` returns every `neighbors` row ordered by `node_id` (6.29).
- `outgoing_queue`, `incoming_queue`, `delivery_receipts`, and `forwarding_history` all declare `FOREIGN KEY (message_id) REFERENCES messages(message_id)`; with `foreign_keys = ON`, a write referencing a nonexistent `message_id` throws `SqliteError` with code `SQLITE_CONSTRAINT_FOREIGNKEY`, which the Storage module catches and reports as `{ kind: "constraint", ... }` (6.15, 7.5).
- `appendDeliveryReceipt` and `appendForwardingHistory` only expose `INSERT OR IGNORE`; there is no update/delete path in the public interface, implementing the append-only requirement (6.1) at the API level. The UNIQUE constraints on `(message_id, receipt_type, issuing_node_id)` and `(message_id, forwarded_to_node_id)` make a repeated append a silent no-op that still returns `{ ok: true }` (6.30 to 6.33). `INSERT OR IGNORE` also ignores other constraint failures, so a missing parent `messages` row would be swallowed; each append therefore first checks that the `messageId` exists in `messages` and returns the `constraint` error if it does not (6.15).
- `listPendingOutgoing` runs `SELECT ... FROM outgoing_queue JOIN messages USING(message_id) WHERE state = 'pending' ORDER BY priority_rank ASC, next_attempt_at ASC`, where `priority_rank` is a generated/computed column (`CASE priority WHEN 'CRITICAL' THEN 0 WHEN 'HIGH' THEN 1 WHEN 'NORMAL' THEN 2 WHEN 'LOW' THEN 3 END`) populated at insert time from the `messages.priority` column (6.16).
- `nodes` table: migration 1's `up(db)` only creates tables and never inserts the local node, because `up(db)` has no access to `localNodeId`. After all pending migrations have run, `openStorage` runs one further `db.transaction(...)` that, if `nodes` has no `is_local = 1` row, inserts `(node_id, is_local) = (localNodeId, 1)`. If that transaction fails, no local row is written and `openStorage` returns an error. On every open, it reads the row where `is_local = 1`; if its `node_id` differs from `options.localNodeId`, `openStorage` returns `{ kind: "node_id_mismatch", ... }` and does not proceed (8.2, 8.3).
- Every SQL statement that embeds a caller-supplied value uses `better-sqlite3` bound parameters (`?`), never string interpolation (6.4).
- `better-sqlite3` is imported only inside `src/storage/`; no other module or package imports it (5.11), checked by a `grep`-based lint note in Testing Strategy.

## Data Models

### SQLite schema (migration version 1)

```sql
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

CREATE TABLE migrations (
  version INTEGER PRIMARY KEY,
  applied_at INTEGER NOT NULL
);
```

Design notes:
- `messages.bundle_json` holds the full validated `Bundle` (JSON-serialized via `printBundle`), so a read reconstructs an object deep-equal to what was written, while `priority`, `priority_rank`, `created_at`, `expires_at`, and `hop_limit` are denormalized columns for querying/ordering (Requirement 6.5).
- `version_vector_json` columns store `VersionVector` as JSON text rather than a normalized map table; this keeps the detect-only scope simple (no merge logic needed) and matches `scope-24h`'s "store the metadata and detect conflicts" instruction.
- All foreign keys reference `messages(message_id)` and are enforced only when `PRAGMA foreign_keys = ON` is set per-connection (done in `openStorage`).

### TypeScript row types

```ts
export type OutgoingState = "pending" | "in_flight" | "done" | "failed";

export interface OutgoingQueueRow {
  messageId: MessageId;
  nextHopNodeId: NodeId;
  attemptCount: number;
  nextAttemptAt: number;
  state: OutgoingState;
}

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

export interface ForwardingHistoryEntry {
  messageId: MessageId;
  forwardedToNodeId: NodeId;
  forwardTime: number;
}
```

These, along with `DeliveryReceipt`, `NeighborRecord`, and `ApplicationEvent`, are the same types exported by the Protocol module — the Storage module does not define parallel/duplicate shapes.

## Correctness Properties

*A property is a characteristic or behavior that should hold true across all valid executions of a system — essentially, a formal statement about what the system should do. Properties serve as the bridge between human-readable specifications and machine-verifiable correctness guarantees.*

### Property 1: Validator totality

For any JSON-serializable input, `validateBundle` (and the other `validate*` functions) returns either `{ ok: true, value }` where `value` conforms to the schema, or `{ ok: false, error }` where `error.issues` is a non-empty list of field paths — it never throws.

**Validates: Requirements 1.5**

### Property 2: Expired bundles are rejected

For any generated `Bundle`-shaped object where `expiresAt <= createdAt`, `validateBundle` rejects it.

**Validates: Requirements 1.6**

### Property 3: Over-hop bundles are rejected

For any generated `Bundle`-shaped object where `hopCount > hopLimit`, `validateBundle` rejects it.

**Validates: Requirements 1.7**

### Property 4: Unknown fields are rejected

For any valid `Bundle` plus one additional, arbitrarily-named extra key, `validateBundle` rejects the result.

**Validates: Requirements 1.8**

### Property 5: Malformed Node_ID is rejected

For any string that is not exactly 64 lowercase hexadecimal characters, `validateNodeId` rejects it.

**Validates: Requirements 1.9**

### Property 6: Bundle JSON round trip

For any valid `Bundle` (including payloads that are arbitrarily nested JSON values), parsing `JSON.parse(JSON.stringify(bundle))` and re-validating it with `validateBundle` produces a `Bundle` deep-equal to the original.

**Validates: Requirements 1.10**

### Property 7: Pretty-printer is canonical and round-trips

For any valid `Bundle`, calling `printBundle` twice yields identical strings; rebuilding the same `Bundle` with object keys inserted in a different order (at the top level and at every depth inside `payload`) yields the identical string; every object in the parsed output has its keys in ascending order; and `validateBundle(JSON.parse(printBundle(bundle)))` produces a `Bundle` deep-equal to the original.

**Validates: Requirements 1.11**

### Property 8: ACK/DATA and ackFor consistency

For any valid `Bundle` base, setting `kind: "ACK"` and omitting `ackFor` is rejected, and setting `kind: "DATA"` with any `ackFor` present is rejected.

**Validates: Requirements 1.14, 1.15**

### Property 9: Version vector dominance implies before/after

For any two `VersionVector`s A and B where every counter in A is ≤ the matching counter in B and at least one is strictly less, `compareVersionVectors(A, B)` returns `"before"` and `compareVersionVectors(B, A)` returns `"after"`.

**Validates: Requirements 2.2**

### Property 10: Non-dominating vectors are concurrent

For any two `VersionVector`s A and B where neither dominates the other (each has at least one counter strictly greater than the other's), `compareVersionVectors(A, B)` returns `"concurrent"`.

**Validates: Requirements 2.3**

### Property 11: Comparator antisymmetry

For any two `VersionVector`s A and B, `compareVersionVectors(A, B) === "before"` if and only if `compareVersionVectors(B, A) === "after"`.

**Validates: Requirements 2.5**

### Property 12: Comparator reflexivity

For any `VersionVector` A, `compareVersionVectors(A, A) === "equal"`.

**Validates: Requirements 2.6**

### Property 13: Increment is pure and additive

For any `VersionVector` and `NodeId`, `incrementVersionVector(vector, nodeId)` returns a new object whose counter for `nodeId` is exactly one more than in the input (treating absence as 0), whose other keys are unchanged, and the input object itself is not mutated.

**Validates: Requirements 2.7**

### Property 14: Node_ID derivation

For any generated `NodeIdentity`, `nodeId` equals the lowercase hex encoding of `publicKey`, and generating many identities in one run never produces a duplicate `nodeId`.

**Validates: Requirements 3.2, 3.4**

### Property 15: Private key never serializes

For any generated `NodeIdentity`, `JSON.stringify(identity)` and `Object.keys(identity)` never contain the private key bytes or any string equal to their encoding.

**Validates: Requirements 3.5, 3.6**

### Property 16: Sign/verify round trip

For any generated `NodeIdentity` and any byte array, `sodium.crypto_sign_verify_detached(identity.sign(bytes), bytes, identity.publicKey)` is true.

**Validates: Requirements 3.7**

### Property 17: Key file save/load round trip

For any generated `NodeIdentity` and a fresh temporary file path, `saveIdentity` followed by `loadIdentity` returns a `NodeIdentity` with an equal `nodeId` and equal `publicKey` bytes.

**Validates: Requirements 4.7**

### Property 18: Corrupted or tampered key files are rejected

For any key file whose stored seed is not 32 bytes or whose stored public key is not 32 bytes, `loadIdentity` returns `invalid_key_file`; for any key file with a 32-byte seed and a 32-byte public key that does not equal the public key derived from that seed via `crypto_sign_seed_keypair`, `loadIdentity` returns `key_mismatch`. It never returns `ok: true` in either case.

**Validates: Requirements 4.4, 4.8, 4.9, 4.10**

### Property 19: Save refuses to overwrite without the explicit option

For any existing file with arbitrary pre-existing content and any `NodeIdentity`, calling `saveIdentity` without `{ overwrite: true }` fails and leaves the file's bytes unchanged; calling it with `{ overwrite: true }` succeeds and the file then loads back as that identity.

**Validates: Requirements 4.5**

### Property 20: Reopening at a newer-than-known version is refused

For any `Node_Database` whose `migrations` table contains a version strictly greater than the highest version `openStorage` knows about, `openStorage` returns a `version_too_new` error and applies no further migrations.

**Validates: Requirements 5.10**

### Property 21: Reopening an up-to-date database is a no-op

For any sequence of N ≥ 1 additional calls to `openStorage` against the same already-migrated database path, the recorded migration version and all table contents are identical after the first and after the Nth open.

**Validates: Requirements 5.6**

### Property 22: Invalid records are rejected before reaching storage

For any Entity_Table write operation and any input that fails the matching Protocol_Schema, the operation returns a validation error and the database contains no new or modified row as a result of the call.

**Validates: Requirements 6.2, 6.3**

### Property 23: Duplicate bundle storage is idempotent

For any valid `Bundle`, calling `storeBundle` twice with the same `messageId` (the second call carrying an otherwise-different payload) reports the second call as `duplicate: true`, and the stored row still equals the first-written `Bundle`.

**Validates: Requirements 6.6**

### Property 24: Enqueue writes are atomic and consistent

For any valid `Bundle` whose `messageId` is not yet stored and (for outgoing) any next-hop `NodeId`, after `enqueueOutgoing`/`enqueueIncoming` succeeds with `duplicate: false`, both the `messages` row and the corresponding queue row exist and share the same `messageId`.

**Validates: Requirements 6.7, 6.8, 6.17, 6.18**

### Property 25: Read-after-write equality

For any valid record of any Entity_Table type (bundle, delivery receipt, forwarding history entry, neighbor record, application event, sync metadata), writing it and then reading it back by its key yields a value deep-equal to the value written.

**Validates: Requirements 6.14**

### Property 26: Foreign-key enforcement on dependent tables

For any `Message_ID` that does not exist in `messages`, attempting to write an `outgoing_queue`, `incoming_queue`, `delivery_receipts`, or `forwarding_history` row referencing it returns a constraint error and inserts no row.

**Validates: Requirements 6.15**

### Property 27: Pending-queue ordering

For any generated set of `outgoing_queue` rows with varying `priority` and `nextAttemptAt`, `listPendingOutgoing` returns only `pending`-state rows, sorted by priority rank (`CRITICAL` < `HIGH` < `NORMAL` < `LOW`) and then by `nextAttemptAt` ascending within equal priority.

**Validates: Requirements 6.16**

### Property 28: Durability across close/reopen

For any sequence of valid writes committed before `close()`, reopening a file-backed `Storage` at the same path returns all of those records with values deep-equal to what was written.

**Validates: Requirements 7.1**

### Property 29: Interrupted transactions leave no partial rows

For any multi-row write operation where a deliberately injected failure occurs partway through, after the call returns an error, none of that operation's rows (including ones that would have been written before the failure point) are present in the database.

**Validates: Requirements 7.2**

### Property 30: Node database isolation

For any two `Storage` instances opened on two distinct paths, and any record written to one instance, reading the other instance by the same key never returns that record.

**Validates: Requirements 8.1**

### Property 31: Local node identity consistency

For any freshly created database opened with local `NodeId` X, the `nodes` table records exactly one row with `is_local = 1` whose `node_id` is X; for any later reopen attempt with a different `NodeId` Y ≠ X, `openStorage` returns a `node_id_mismatch` error and does not alter the recorded local node.

**Validates: Requirements 8.2, 8.3**

### Property 32: Payload must be a JSON value

For any `Bundle` otherwise valid whose `payload` contains, at any nesting depth, a value that is not a JSON_Value (`undefined`, a function, a symbol, a bigint, `NaN`, `Infinity`, or a non-plain object such as a `Date` or `Map`), `validateBundle` rejects it.

**Validates: Requirements 1.17, 1.18**

### Property 33: signableBytes ignores hopCount and signature only

For any valid `Bundle` and any other values for `hopCount` (still within `hopLimit`) and `signature`, `signableBytes` returns identical bytes for the original and the modified `Bundle`; and for any change to any other field (including a nested payload value), `signableBytes` returns different bytes. The bytes also equal the UTF-8 encoding of the canonical JSON of the Bundle with `signature` and `hopCount` removed.

**Validates: Requirements 1.19, 1.20**

### Property 34: Enqueue of an existing messageId is a no-op duplicate

For any valid `Bundle` already stored (through `storeBundle`, `enqueueOutgoing`, or `enqueueIncoming`) and any second call to `enqueueOutgoing` or `enqueueIncoming` with the same `messageId` and otherwise-different content, the second call returns `{ ok: true, value: { duplicate: true } }`, and the row counts of every Entity_Table and the content of the existing `messages` row are unchanged.

**Validates: Requirements 6.19, 6.20, 6.21**

### Property 35: updateOutgoingState changes only supplied fields

For any `outgoing_queue` row and any `OutgoingStatePatch` (any subset of `state`, `attemptCount`, `nextAttemptAt`), after `updateOutgoingState` succeeds, each supplied field equals the patched value and each omitted field equals its prior value.

**Validates: Requirements 6.22, 6.23**

### Property 36: recoverInFlight resets in-flight rows only

For any set of `outgoing_queue` rows in arbitrary states, after `recoverInFlight()` no row is in state `in_flight`, every row that was `in_flight` is now `pending`, and every row that was not `in_flight` is unchanged in all fields.

**Validates: Requirements 6.24**

### Property 37: Incoming queue pending/done partition

For any set of enqueued incoming bundles and any subset of their `messageId`s passed to `markIncomingDone`, `listPendingIncoming()` returns exactly the bundles not in that subset, and no returned row has state `done`.

**Validates: Requirements 6.25, 6.26**

### Property 38: Receipt and forwarding appends are idempotent and queryable

For any stored `messageId` and any sequence of `DeliveryReceipt`s (or `ForwardingHistoryEntry`s) for it, possibly containing repeated `(receiptType, issuingNodeId)` (or `forwardedToNodeId`) keys, every append returns `ok: true`; `getDeliveryReceipts` (or `getForwardingHistory`) returns exactly one row per distinct key, being the first one appended for that key, and returns no rows belonging to another `messageId`.

**Validates: Requirements 6.27, 6.28, 6.30, 6.31, 6.32, 6.33**

### Property 39: listNeighbors returns every upserted neighbor

For any sequence of `upsertNeighbor` calls, `listNeighbors()` returns exactly one record per distinct `nodeId`, each equal to the last record upserted for that `nodeId`.

**Validates: Requirements 6.29**

## Error Handling

Every public function in this package returns a discriminated result (`{ ok: true, value }` / `{ ok: false, error }`) rather than throwing, except where a function has no useful "invalid input" case (e.g. `compareVersionVectors`, `printBundle` on an already-validated `Bundle`). This keeps error handling explicit at call sites, per coding-standards §8 ("avoid empty catch blocks", "provide actionable error messages").

| Layer | Error kinds | Notes |
|---|---|---|
| Protocol | `validation` (field-path list) | Never throws; zod errors are mapped to `{ path, message }` pairs. |
| Identity | `not_found`, `invalid_key_file`, `key_mismatch`, `already_exists`, `io` | File-system errors (`EACCES`, etc.) return `io` with the path and a `cause` holding only the error name and code, never file contents or key material. `key_mismatch` covers both a seed/public-key mismatch and a stored `nodeId` that differs from the derived one. `saveIdentity` returns `invalid_key_file` for an identity not created by the identity module (no seed available). |
| Storage | `validation`, `duplicate`, `constraint`, `io`, `migration`, `version_too_new`, `node_id_mismatch` | `SqliteError` codes from `better-sqlite3` are mapped to these kinds; raw driver errors never escape the module. |

**Decision for the user (unknown `messageId`):** the requirements do not say what `updateOutgoingState` and `markIncomingDone` do when no row matches. `StorageError` has no `not_found` kind (`not_found` exists only in `IdentityError`), so the design reuses the existing `constraint` kind with message `"<table> row not found"`, rather than adding a new kind or reporting silent success. A dedicated `not_found` kind can be added if preferred.

Duplicate handling: `enqueueOutgoing`, `enqueueIncoming`, and `storeBundle` report an existing `messageId` as a success value (`duplicate: true`), never as an error. The `duplicate` variant of `StorageError` stays in the union for requirement 7.5 but is not returned by these operations.

Rules applied throughout:
- Validation happens before any SQL executes (Requirement 6.2), so a rejected write never touches the database.
- `better-sqlite3`'s synchronous transaction API (`db.transaction(fn)`) is used for every multi-statement write; an exception thrown inside the callback rolls back automatically, satisfying "ensure interrupted operations leave storage in a consistent state" (coding-standards §4) and ACs 5.5, 7.2.
- I/O errors (missing directory, permission denied, path pointing at a directory instead of a file) are caught at the `openStorage` call site and returned as `{ kind: "io", path, cause: String(error) }` rather than propagating a raw Node.js error (Requirement 7.4).
- No secret (private key bytes, raw file contents of a `Key_File`) is ever included in a logged error message; error objects carry only paths and SQLite/zod-level diagnostic text.

## Testing Strategy

**Library choice:** [fast-check](https://github.com/dubzzz/fast-check) is added as a dev dependency of `@relaymesh/core` for property-based tests, run through Vitest (`fc.assert(fc.property(...))`). The package's dev dependencies are `fast-check`, `@types/libsodium-wrappers`, and `@types/better-sqlite3` (Requirement 9.2). Each property test is tagged with a comment referencing its design property, e.g.:

```ts
// Feature: protocol-identity-storage, Property 6: For any valid Bundle, JSON round-trip preserves equality
```

**Unit/example/integration tests** (Vitest, no PBT) cover the structural and configuration-only acceptance criteria that prework classified as not property-testable, including:
- Schema export surface and type inference (1.1, 1.2, 1.3, 9.5) — import each export and check literal validity for the four `Priority` values.
- `:memory:` vs file-path open behavior, WAL and foreign-key PRAGMAs, all nine tables present after migration (5.2, 5.7, 5.8, 5.9).
- Migration rollback on an injected failing migration and the resulting named-version error (5.5).
- `.gitignore` contains `keys/` and `*.key.json` (4.6); `pnpm-workspace.yaml` contains `better-sqlite3: true` alongside `esbuild: true` (9.1); `package.json` declares the required runtime and dev-type dependencies (9.2).
- A smoke test that imports `better-sqlite3` inside a Vitest test to confirm the native binding loads after `pnpm install` (9.3).
- A fixed example for `signableBytes` and `printBundle` with a nested payload, asserting the exact expected canonical string (1.11, 1.19).
- Key-file example tests: the saved file contains a 32-byte `seed` and no 64-byte secret key; a 31-byte or 33-byte seed and a wrong-length public key each return `invalid_key_file` (4.1, 4.9, 4.10).
- Example tests for `updateOutgoingState` and `markIncomingDone` on an unknown `messageId` (expects the `constraint` error), and for an empty patch (no-op success).
- Example test that the local node row is inserted after migrations in its own single transaction, and that migration 1 alone leaves `nodes` empty (8.2).
- Missing/unopenable key file and database paths return the documented typed errors with the path included (4.3, 7.4).

**Run counts:** pure properties (Properties 1 to 16, 32, 33: validators, comparator, canonical printing, `signableBytes`, in-memory identity generation and signing) use `{ numRuns: 100 }`. Properties that touch the file system or SQLite (Properties 17 to 31, 34 to 39: key-file save/load, every `Storage` property including those on `:memory:` databases) use `{ numRuns: 25 }`, because each run creates files or databases.

**Property-based tests** implement the 39 properties above, one `fc.property` per property, using custom fast-check arbitraries for `Bundle`, `VersionVector`, `NodeIdentity`-shaped byte buffers, and Entity_Table rows. Identity and storage properties that need the file system or libsodium init use `fc.asyncProperty` with a fresh temp directory per run (cleaned up in an `afterEach`) and a shared libsodium-ready promise.

**Coverage mapping to Requirement 10:**
- 10.1 → Property 2, 3, 4, 5 plus unit tests for each named invalid case.
- 10.2 → Property 6 (Bundle round trip), Property 11/12 (comparator antisymmetry/reflexivity), Property 17 (identity save/load round trip).
- 10.3 → unit tests for "applies once", "rolls back on failure", Property 20 ("refuses newer version").
- 10.4 → Property 23 and 34 (duplicate detection), Property 24 (transactional queue writes), Property 28 (restart recovery, using a real temp file path, not `:memory:`), Property 36 (`recoverInFlight`).
- 10.5 → Property 30 (two-node isolation).
- 10.6 → Property 18 and unit tests for missing/malformed/mismatched key files.

**Out of scope for this test plan** (per `scope-24h` and the requirements' explicit "out of scope" list): no network/transport tests, no Bundle-signing tests, no CBOR round-trip tests, no conflict-merge tests, no WebSocket tests, no end-to-end-encryption tests.
