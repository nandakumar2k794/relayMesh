# Requirements Document

## Introduction

This spec covers Phase 1 of the RelayMesh development strategy (architecture steering §12, items 1 and 2): shared protocol types with node identity, and independent per-node persistent storage. All code lives in `packages/relaymesh-core`.

In scope:
- Protocol schemas validated at runtime with zod.
- Ed25519 node identity using libsodium-wrappers.
- A SQLite storage module (better-sqlite3) with migrations for the nine §6 entities.
- Enabling the better-sqlite3 native build in `pnpm-workspace.yaml`.

Out of scope (per scope-24h and "never implement more than the current spec"): networking, transports, routing, scheduling logic, message signing and verification of bundles, end-to-end encryption, CBOR, WebSocket, conflict-resolution UI, and any frontend or relay-agent code. Storage tables for queues, receipts, forwarding history and neighbors are created and accessible for basic persistence only. The behavior that uses them belongs to later specs.

Serialization is JSON only. Version vectors are stored as metadata and compared to detect concurrency. No merge or resolution behavior is included.

## Glossary

- **Core_Package**: The `@relaymesh/core` package at `packages/relaymesh-core`.
- **Protocol_Schemas**: The zod schemas and inferred TypeScript types for protocol structures, exported from the Core_Package.
- **Validator**: The Core_Package function set that parses unknown input against a Protocol_Schema and returns a typed value or a structured error.
- **Node_Identity**: A node's Ed25519 keypair plus its derived Node_ID.
- **Node_ID**: The unique node identifier, defined as the lowercase hex encoding of the 32-byte Ed25519 public key.
- **Identity_Module**: The Core_Package module that generates, loads, and exports Node_Identity values.
- **Seed**: The 32-byte Ed25519 seed from which a node's Ed25519 keypair is derived.
- **Key_File**: A file outside source control that holds a node's Seed and public key, at a path supplied by configuration.
- **JSON_Value**: A recursively defined value that is `null`, a boolean, a finite number, a string, an array of JSON_Values, or an object whose keys are strings and whose values are JSON_Values.
- **Canonical_JSON**: A JSON text in which object keys are sorted in ascending order at every nesting depth.
- **Bundle**: The protocol message envelope carrying a message identifier, origin Node_ID, destination Node_ID, priority, creation and expiry times, hop limit, and a JSON payload.
- **Message_ID**: A globally unique identifier for a Bundle, a UUID v4 string.
- **Priority**: One of the string literals `CRITICAL`, `HIGH`, `NORMAL`, `LOW`.
- **Version_Vector**: A map from Node_ID to a non-negative integer counter, recording causal history of a record.
- **Version_Comparator**: The Core_Package function that compares two Version_Vectors.
- **Storage_Module**: The Core_Package module that owns all SQLite access for one node.
- **Node_Database**: The single SQLite database file (or in-memory database for tests) owned by one node.
- **Migration**: An ordered, versioned SQL schema change applied by the Storage_Module.
- **Entity_Tables**: The nine tables `nodes`, `neighbors`, `messages`, `outgoing_queue`, `incoming_queue`, `delivery_receipts`, `forwarding_history`, `application_events`, `synchronization_metadata`.
- **Workspace_Config**: The file `pnpm-workspace.yaml` at the repository root.

## Requirements

### Requirement 1: Protocol Schemas

**User Story:** As a protocol developer, I want shared, runtime-validated protocol types, so that every module agrees on message structure.

#### Acceptance Criteria

1. THE Core_Package SHALL export Protocol_Schemas for Priority, Node_ID, Message_ID, Bundle, delivery receipt, neighbor record, application event, and Version_Vector.
2. THE Core_Package SHALL derive each exported TypeScript protocol type from its zod schema.
3. THE Protocol_Schemas SHALL define Priority as the string literal union `CRITICAL`, `HIGH`, `NORMAL`, `LOW`.
4. THE Protocol_Schemas SHALL define a Bundle with the fields: message id, origin Node_ID, destination Node_ID, priority, creation time, expiry time, hop limit, hop count, JSON_Value payload, `kind`, optional `ackFor`, and optional `signature`.
5. WHEN unknown input is passed to the Validator, THE Validator SHALL return either a typed value that conforms to the schema or an error that lists each failing field path.
6. IF a Bundle has an expiry time earlier than or equal to its creation time, THEN THE Validator SHALL reject the Bundle.
7. IF a Bundle has a hop count greater than its hop limit, THEN THE Validator SHALL reject the Bundle.
8. IF a Bundle has a field not defined in the schema, THEN THE Validator SHALL reject the Bundle.
9. IF a Node_ID is not 64 lowercase hexadecimal characters, THEN THE Validator SHALL reject the value.
10. FOR ALL valid Bundles, serializing to JSON then parsing then validating SHALL produce a Bundle equal to the original (round-trip property).
11. THE Core_Package SHALL provide a pretty-printer named `printBundle` that serializes a Bundle to Canonical_JSON, sorting object keys at every nesting depth including inside the payload.
12. THE Core_Package SHALL declare no dependency on React, Fastify, or any frontend package.
13. THE Protocol_Schemas SHALL define Bundle `kind` as the string literal union `DATA` or `ACK`, with a default of `DATA`, and `ackFor` as an optional Message_ID.
14. IF a Bundle has `kind` equal to `ACK` and no `ackFor`, THEN THE Validator SHALL reject the Bundle.
15. IF a Bundle has `kind` equal to `DATA` and an `ackFor` field, THEN THE Validator SHALL reject the Bundle.
16. THE Protocol_Schemas SHALL define Bundle `signature` as an optional string that the Validator checks only for string type. Signing and signature verification remain out of scope.
17. THE Protocol_Schemas SHALL define the Bundle payload as a JSON_Value using a recursive schema.
18. IF a Bundle payload contains a value that is not a JSON_Value, THEN THE Validator SHALL reject the Bundle.
19. THE Core_Package SHALL provide a function `signableBytes(bundle)` that returns the UTF-8 bytes of the Canonical_JSON of the Bundle with the `signature` and `hopCount` fields excluded.
20. WHEN only the `hopCount` or `signature` field of a Bundle changes, THE `signableBytes` function SHALL return identical bytes.

### Requirement 2: Version Vector Comparison

**User Story:** As a protocol developer, I want version vectors defined and comparable, so that later sync work can detect concurrent changes.

#### Acceptance Criteria

1. WHEN two Version_Vectors are passed to the Version_Comparator, THE Version_Comparator SHALL return exactly one of `equal`, `before`, `after`, or `concurrent`.
2. WHEN every counter in vector A is less than or equal to the matching counter in vector B and at least one is strictly less, THE Version_Comparator SHALL return `before` for (A, B).
3. WHEN neither vector dominates the other, THE Version_Comparator SHALL return `concurrent`.
4. THE Version_Comparator SHALL treat a Node_ID absent from a vector as a counter of zero.
5. FOR ALL Version_Vectors A and B, comparing (A, B) SHALL return `before` if and only if comparing (B, A) returns `after`.
6. FOR ALL Version_Vectors A, comparing (A, A) SHALL return `equal`.
7. THE Core_Package SHALL provide a function that increments one Node_ID's counter in a Version_Vector and returns a new Version_Vector without mutating the input.

### Requirement 3: Node Identity Generation

**User Story:** As a node operator, I want each node to have a unique cryptographic identity, so that nodes can be distinguished and later authenticated.

#### Acceptance Criteria

1. WHEN identity generation is requested, THE Identity_Module SHALL create an Ed25519 keypair using libsodium-wrappers.
2. WHEN a keypair is created, THE Identity_Module SHALL derive the Node_ID as the lowercase hex encoding of the public key.
3. THE Identity_Module SHALL wait for libsodium initialization before any cryptographic operation.
4. WHEN two identities are generated, THE Identity_Module SHALL produce different Node_IDs.
5. THE Identity_Module SHALL export the public key and Node_ID without exposing the private key.
6. IF a caller serializes or logs a Node_Identity object, THEN THE Identity_Module SHALL omit the private key from the output.
7. THE Node_Identity SHALL expose a `sign(bytes)` operation that returns an Ed25519 signature, so that no code outside the Identity_Module needs the raw private key. Signing of Bundles remains out of scope.

### Requirement 4: Node Identity Persistence

**User Story:** As a node operator, I want my node's identity to survive restarts without committing secrets, so that the Node_ID stays stable.

#### Acceptance Criteria

1. WHEN a Node_Identity is saved, THE Identity_Module SHALL write the 32-byte Seed and the public key to the Key_File path supplied by the caller.
2. WHEN a Key_File exists and is valid, THE Identity_Module SHALL load it and return a Node_Identity with the same Node_ID as when it was saved.
3. IF the Key_File does not exist, THEN THE Identity_Module SHALL return a typed "not found" error and leave the file system unchanged.
4. IF the Key_File content is malformed or has the wrong key length, THEN THE Identity_Module SHALL return a typed "invalid key file" error.
5. WHEN the Identity_Module saves a Key_File, THE Identity_Module SHALL refuse to overwrite an existing file unless the caller passes an explicit overwrite option.
6. THE repository `.gitignore` SHALL exclude Key_File paths used by the project defaults and tests.
7. FOR ALL generated Node_Identities, saving then loading SHALL produce an identity with an equal Node_ID and equal public key (round-trip property).
8. WHEN loading a Key_File, THE Identity_Module SHALL rebuild the keypair from the stored Seed using `crypto_sign_seed_keypair` and verify that the derived public key equals the stored public key.
9. IF the Seed in a Key_File is not 32 bytes long, THEN THE Identity_Module SHALL return a typed "invalid key file" error.
10. IF the public key in a Key_File is not 32 bytes long, THEN THE Identity_Module SHALL return a typed "invalid key file" error.

### Requirement 5: Storage Initialization and Migrations

**User Story:** As a node operator, I want each node to have its own database with versioned schema, so that nodes operate independently and can upgrade safely.

#### Acceptance Criteria

1. WHEN the Storage_Module opens a database path, THE Storage_Module SHALL create or open exactly one Node_Database at that path.
2. WHERE the caller passes the path `:memory:`, THE Storage_Module SHALL open an in-memory Node_Database.
3. WHEN a Node_Database is opened, THE Storage_Module SHALL apply every Migration not yet recorded, in ascending version order.
4. WHEN a Migration is applied, THE Storage_Module SHALL record its version in a migrations table in the same transaction as the schema change.
5. IF a Migration fails, THEN THE Storage_Module SHALL roll back that Migration, leave the schema at the previous version, and return an error naming the failed version.
6. WHEN a Node_Database that is already at the latest version is opened, THE Storage_Module SHALL apply no Migrations.
7. THE Storage_Module SHALL create all nine Entity_Tables in its initial Migration.
8. THE Storage_Module SHALL enable foreign key enforcement on each connection.
9. THE Storage_Module SHALL enable write-ahead logging for file-backed databases.
10. IF a Node_Database records a Migration version higher than the highest version known to the Storage_Module, THEN THE Storage_Module SHALL refuse to open the database and return an error.
11. THE Storage_Module SHALL be the only Core_Package module that imports better-sqlite3.
12. THE Storage_Module SHALL operate with no reference to another node's Node_Database.

### Requirement 6: Entity Storage Operations

**User Story:** As a protocol developer, I want typed persistence operations for each §6 entity, so that later phases can build queues and routing on durable storage.

#### Acceptance Criteria

1. THE Storage_Module SHALL provide create and read operations for each of the nine Entity_Tables, except that `forwarding_history` and `delivery_receipts` SHALL be append-only.
2. WHEN a record is written, THE Storage_Module SHALL validate it against the matching Protocol_Schema before executing SQL.
3. IF a record fails validation, THEN THE Storage_Module SHALL return a validation error and leave the database unchanged.
4. THE Storage_Module SHALL use parameterized statements for every SQL operation that includes caller-supplied values.
5. WHEN a Bundle is stored, THE Storage_Module SHALL store the Bundle in `messages` keyed by Message_ID, with priority, created_at, expires_at and hop_limit as columns alongside the full Bundle JSON.
6. WHEN a Bundle whose Message_ID already exists in `messages` is stored again, THE Storage_Module SHALL report that the Bundle is a duplicate and leave the existing row unchanged.
7. WHEN `enqueueOutgoing` receives a Bundle whose Message_ID is not yet in `messages`, THE Storage_Module SHALL write the `messages` row and the `outgoing_queue` row in one transaction.
8. WHEN `enqueueIncoming` receives a Bundle whose Message_ID is not yet in `messages`, THE Storage_Module SHALL write the `messages` row and the `incoming_queue` row in one transaction.
9. THE Storage_Module SHALL store for each `outgoing_queue` row: Message_ID, next-hop Node_ID, attempt count, next attempt time, and state.
10. THE Storage_Module SHALL store for each `delivery_receipts` row: Message_ID, a receipt type of `hop` or `destination`, the issuing Node_ID, and the receipt time.
11. THE Storage_Module SHALL store for each `forwarding_history` row: Message_ID, the Node_ID forwarded to, and the forward time.
12. THE Storage_Module SHALL store for each `application_events` row: event identifier, record identifier, origin Node_ID, JSON payload, and Version_Vector.
13. THE Storage_Module SHALL store `synchronization_metadata` as key-value rows scoped to a record identifier, including the Version_Vector for that record.
14. WHEN a record is read after being written, THE Storage_Module SHALL return a value equal to the value written (round-trip property).
15. IF a write references a Message_ID that does not exist in `messages`, THEN THE Storage_Module SHALL reject the write for `outgoing_queue`, `incoming_queue`, `delivery_receipts`, and `forwarding_history`.
16. THE Storage_Module SHALL expose a function that lists `outgoing_queue` rows in a state of pending, ordered by priority rank then next attempt time, so that restart recovery can reload them.
17. THE `enqueueOutgoing` operation SHALL return `StorageResult<{ duplicate: boolean }>`.
18. THE `enqueueIncoming` operation SHALL return `StorageResult<{ duplicate: boolean }>`.
19. WHEN `enqueueOutgoing` receives a Bundle whose Message_ID already exists in `messages`, THE Storage_Module SHALL return `duplicate` equal to true and write no new rows.
20. WHEN `enqueueIncoming` receives a Bundle whose Message_ID already exists in `messages`, THE Storage_Module SHALL return `duplicate` equal to true and write no new rows.
21. WHEN `enqueueOutgoing` or `enqueueIncoming` receives a duplicate Message_ID, THE Storage_Module SHALL return a successful result rather than a constraint error.
22. WHEN `updateOutgoingState(messageId, {state?, attemptCount?, nextAttemptAt?})` is called, THE Storage_Module SHALL update each supplied field of the matching `outgoing_queue` row.
23. WHEN `updateOutgoingState` is called with a field omitted, THE Storage_Module SHALL leave that field of the `outgoing_queue` row unchanged.
24. WHEN `recoverInFlight()` is called, THE Storage_Module SHALL change every `outgoing_queue` row in state `in_flight` to state `pending`.
25. WHEN `listPendingIncoming()` is called, THE Storage_Module SHALL return the `incoming_queue` rows in state `pending`.
26. WHEN `markIncomingDone(messageId)` is called, THE Storage_Module SHALL set the matching `incoming_queue` row to state `done`.
27. WHEN `getDeliveryReceipts(messageId)` is called, THE Storage_Module SHALL return every `delivery_receipts` row for that Message_ID.
28. WHEN `getForwardingHistory(messageId)` is called, THE Storage_Module SHALL return every `forwarding_history` row for that Message_ID.
29. WHEN `listNeighbors()` is called, THE Storage_Module SHALL return every `neighbors` row.
30. THE Storage_Module SHALL enforce uniqueness of (Message_ID, receipt type, issuing Node_ID) in `delivery_receipts`.
31. THE Storage_Module SHALL enforce uniqueness of (Message_ID, forwarded-to Node_ID) in `forwarding_history`.
32. WHEN a delivery receipt is appended that duplicates an existing (Message_ID, receipt type, issuing Node_ID), THE Storage_Module SHALL leave the table unchanged and return a successful result.
33. WHEN a forwarding history entry is appended that duplicates an existing (Message_ID, forwarded-to Node_ID), THE Storage_Module SHALL leave the table unchanged and return a successful result.

### Requirement 7: Durability and Restart Recovery

**User Story:** As a node operator, I want stored data to survive process restarts and interruptions, so that no pending message is lost.

#### Acceptance Criteria

1. WHEN a Node_Database is closed and reopened at the same file path, THE Storage_Module SHALL return all previously committed records unchanged.
2. IF a transaction is interrupted by an error before commit, THEN THE Storage_Module SHALL leave no partial rows from that transaction.
3. WHEN a write operation returns success, THE Storage_Module SHALL have committed the data to the Node_Database.
4. IF the Node_Database file cannot be opened, THEN THE Storage_Module SHALL return a typed storage error that includes the file path and the underlying cause.
5. THE Storage_Module SHALL return typed errors that distinguish validation errors, duplicate errors, constraint errors, and I/O errors.

### Requirement 8: Node Independence

**User Story:** As a node operator, I want two nodes to be fully isolated from each other, so that no node depends on another node's storage.

#### Acceptance Criteria

1. WHEN two Storage_Module instances are opened on different database paths, THE Storage_Module SHALL keep writes to one instance invisible to the other.
2. WHEN a Node_Database is first created, THE Storage_Module SHALL record the local Node_ID in the `nodes` table as the local node, after applying the initial Migration and within the same transaction as that Migration.
3. IF a Node_Database is opened with a Node_ID different from the local Node_ID already recorded, THEN THE Storage_Module SHALL refuse to open the database and return an error.

### Requirement 9: Build and Workspace Configuration

**User Story:** As a developer, I want the native SQLite dependency to build under pnpm, so that storage tests run on a clean checkout.

#### Acceptance Criteria

1. THE Workspace_Config SHALL contain `better-sqlite3: true` under `allowBuilds`, while keeping the existing `esbuild: true` entry.
2. THE Core_Package SHALL declare runtime dependencies on `zod`, `libsodium-wrappers`, and `better-sqlite3`, and development dependencies on `@types/libsodium-wrappers`, `@types/better-sqlite3`, and `fast-check`.
3. WHEN `pnpm install` completes on a clean checkout, THE better-sqlite3 native binding SHALL load in a Vitest test within the Core_Package.
4. THE Core_Package SHALL compile under the repository strict TypeScript configuration without use of `any`.
5. THE Core_Package SHALL export Protocol_Schemas, Identity_Module functions, Version_Comparator, and Storage_Module functions from its public entry point.

### Requirement 10: Test Coverage

**User Story:** As a maintainer, I want observable-behavior tests for this phase, so that regressions in the foundation are caught early.

#### Acceptance Criteria

1. THE Core_Package SHALL include Vitest tests for schema validation of valid and invalid Bundles, including expired, over-hop, unknown-field, and malformed Node_ID cases.
2. THE Core_Package SHALL include property-based tests for the Bundle JSON round-trip, Version_Comparator antisymmetry and reflexivity, and Node_Identity save/load round-trip.
3. THE Core_Package SHALL include Vitest tests that verify migrations apply once, roll back on failure, and refuse a newer database version.
4. THE Core_Package SHALL include Vitest tests that verify duplicate Message_ID detection, transactional queue writes, and restart recovery using a temporary file-backed database.
5. THE Core_Package SHALL include a Vitest test that verifies two node databases remain isolated.
6. THE Core_Package SHALL include Vitest tests that verify Key_File loading errors for missing, malformed, and mismatched keys.
