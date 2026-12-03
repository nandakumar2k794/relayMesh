# Implementation Plan: protocol-identity-storage

## Overview

Implements Phase 1 of `packages/relaymesh-core` (TypeScript, strict, no `any`): protocol schemas and validator, version vector comparison, Ed25519 node identity, and per-node SQLite storage with migrations. Work proceeds in dependency order: workspace and dependency setup, protocol, identity, storage, then the public entry point.

Scope limits (scope-24h): JSON only. No networking, transports, routing, scheduling logic, bundle signing or verification, encryption, CBOR, WebSocket, merge or conflict-resolution logic, frontend code, or relay-agent code.

All paths are relative to `packages/relaymesh-core/` unless stated otherwise. Property tests live one per file at `src/<module>/__tests__/pNN-<slug>.property.test.ts`, each tagged with a comment `// Feature: protocol-identity-storage, Property N: <title>`. Pure properties use `numRuns: 100`. Properties that touch the file system or SQLite use `numRuns: 25`.

## Tasks

- [x] 1. Workspace and dependency setup
  - [x] 1.1 Update workspace config, dependencies, and gitignore
    - In `pnpm-workspace.yaml` (repo root), add `better-sqlite3: true` under `allowBuilds` and keep the existing `esbuild: true` entry
    - In `package.json` of `@relaymesh/core`, declare runtime dependencies `zod`, `libsodium-wrappers`, `better-sqlite3`
    - Declare dev dependencies `@types/libsodium-wrappers`, `@types/better-sqlite3`, `fast-check`
    - Run `pnpm install` so the native better-sqlite3 binding builds
    - In the repo `.gitignore`, ensure `keys/` and `*.key.json` are excluded
    - Do not add `react`, `fastify`, or any frontend dependency
    - _Requirements: 9.1, 9.2, 9.3, 4.6, 1.12_

  - [x]* 1.2 Write unit tests for workspace configuration
    - File: `src/config.test.ts`
    - Assert `pnpm-workspace.yaml` contains `better-sqlite3: true` and `esbuild: true`
    - Assert `package.json` declares the required runtime and dev dependencies and no React or Fastify dependency
    - Assert `.gitignore` contains `keys/` and `*.key.json`
    - The better-sqlite3 smoke test lives in `src/storage/__tests__/native-binding.test.ts` (not in `config.test.ts`): `new Database(":memory:")` loads and runs `SELECT 1`, so the task 7.2 boundary scan passes
    - _Requirements: 9.1, 9.2, 9.3, 4.6, 1.12_

- [x] 2. Protocol module: schemas, validator, canonical printing, version vectors
  - [x] 2.1 Implement protocol schemas and validator
    - Create `src/protocol/schemas.ts` with `PrioritySchema`, `NodeIdSchema`, `MessageIdSchema`, `VersionVectorSchema`, recursive `JsonValueSchema` (finite numbers only), `BundleKindSchema`, `BundleSchema` (`z.strictObject`, `kind` default `DATA`, optional `ackFor` and `signature`), `DeliveryReceiptSchema`, `NeighborRecordSchema`, `ApplicationEventSchema`
    - Add `superRefine` on `BundleSchema` for `expiresAt > createdAt`, `hopCount <= hopLimit`, `ACK` requires `ackFor`, `DATA` forbids `ackFor`
    - Infer every exported TypeScript type from its zod schema
    - Define `ForwardingHistoryEntry` here so storage reuses it
    - Create `src/protocol/validator.ts` with `validateBundle`, `validateNodeId`, `validateDeliveryReceipt`, `validateNeighborRecord`, `validateApplicationEvent`, `validateVersionVector`, returning `ValidationResult<T>` with `{ path, message }` issues and never throwing
    - _Requirements: 1.1, 1.2, 1.3, 1.4, 1.5, 1.6, 1.7, 1.8, 1.9, 1.13, 1.14, 1.15, 1.16, 1.17, 1.18_

  - [x] 2.2 Implement canonical JSON, pretty-printer, and signable bytes
    - Create `src/protocol/pretty-print.ts` with `canonicalJson(value)` (keys sorted ascending at every depth, array order kept), `printBundle(bundle)`, and `signableBytes(bundle)`
    - `signableBytes` returns UTF-8 bytes of the canonical JSON of the Bundle without `signature` and `hopCount`
    - Do not sign or verify anything
    - _Requirements: 1.11, 1.19, 1.20_

  - [x] 2.3 Implement version vector comparison and increment
    - Create `src/protocol/version-vector.ts` with `compareVersionVectors(a, b)` returning `equal | before | after | concurrent` (absent key counts as 0) and `incrementVersionVector(vector, nodeId)` returning a new object without mutating input
    - No merge or resolution logic
    - _Requirements: 2.1, 2.2, 2.3, 2.4, 2.7_

  - [x]* 2.4 Create protocol test arbitraries
    - File: `src/testing/arbitraries-protocol.ts`
    - fast-check arbitraries for `NodeId`, `MessageId`, `VersionVector`, JSON values (nested, finite numbers), and valid `Bundle` (including `ACK` bundles with `ackFor`)
    - _Requirements: 10.1, 10.2_

  - [x]* 2.5 Write unit tests for the validator
    - File: `src/protocol/__tests__/validator.test.ts`
    - Valid bundles for each of the four priorities and both kinds
    - Invalid cases: expired, over-hop, unknown field, malformed Node_ID, `ACK` without `ackFor`, `DATA` with `ackFor`, non-JSON payload
    - Issues list each failing field path
    - _Requirements: 1.3, 1.5, 1.6, 1.7, 1.8, 1.9, 1.14, 1.15, 10.1_

  - [x]* 2.6 Write unit tests for the pretty-printer and signable bytes
    - File: `src/protocol/__tests__/pretty-print.test.ts`
    - Fixed example with a nested payload asserting the exact canonical string
    - Fixed example for `signableBytes` excluding `signature` and `hopCount`
    - _Requirements: 1.11, 1.19, 1.20_

  - [ ]* 2.7 Write property test for validator totality
    - File: `src/protocol/__tests__/p01-validator-totality.property.test.ts`
    - **Property 1: Validator totality**
    - `numRuns: 100`
    - **Validates: Requirements 1.5**

  - [ ]* 2.8 Write property test for expired bundles
    - File: `src/protocol/__tests__/p02-expired-rejected.property.test.ts`
    - **Property 2: Expired bundles are rejected**
    - `numRuns: 100`
    - **Validates: Requirements 1.6**

  - [ ]* 2.9 Write property test for over-hop bundles
    - File: `src/protocol/__tests__/p03-over-hop-rejected.property.test.ts`
    - **Property 3: Over-hop bundles are rejected**
    - `numRuns: 100`
    - **Validates: Requirements 1.7**

  - [ ]* 2.10 Write property test for unknown fields
    - File: `src/protocol/__tests__/p04-unknown-field-rejected.property.test.ts`
    - **Property 4: Unknown fields are rejected**
    - `numRuns: 100`
    - **Validates: Requirements 1.8**

  - [ ]* 2.11 Write property test for malformed Node_ID
    - File: `src/protocol/__tests__/p05-malformed-node-id.property.test.ts`
    - **Property 5: Malformed Node_ID is rejected**
    - `numRuns: 100`
    - **Validates: Requirements 1.9**

  - [x]* 2.12 Write property test for Bundle JSON round trip
    - File: `src/protocol/__tests__/p06-bundle-roundtrip.property.test.ts`
    - **Property 6: Bundle JSON round trip**
    - `numRuns: 100`
    - **Validates: Requirements 1.10**

  - [ ]* 2.13 Write property test for pretty-printer canonical form
    - File: `src/protocol/__tests__/p07-canonical-print.property.test.ts`
    - **Property 7: Pretty-printer is canonical and round-trips**
    - `numRuns: 100`
    - **Validates: Requirements 1.11**

  - [ ]* 2.14 Write property test for ACK/DATA and ackFor consistency
    - File: `src/protocol/__tests__/p08-ack-data-consistency.property.test.ts`
    - **Property 8: ACK/DATA and ackFor consistency**
    - `numRuns: 100`
    - **Validates: Requirements 1.14, 1.15**

  - [ ]* 2.15 Write property test for version vector dominance
    - File: `src/protocol/__tests__/p09-vv-dominance.property.test.ts`
    - **Property 9: Version vector dominance implies before/after**
    - `numRuns: 100`
    - **Validates: Requirements 2.2**

  - [ ]* 2.16 Write property test for concurrent vectors
    - File: `src/protocol/__tests__/p10-vv-concurrent.property.test.ts`
    - **Property 10: Non-dominating vectors are concurrent**
    - `numRuns: 100`
    - **Validates: Requirements 2.3**

  - [x]* 2.17 Write property test for comparator antisymmetry
    - File: `src/protocol/__tests__/p11-vv-antisymmetry.property.test.ts`
    - **Property 11: Comparator antisymmetry**
    - `numRuns: 100`
    - **Validates: Requirements 2.5**

  - [x]* 2.18 Write property test for comparator reflexivity
    - File: `src/protocol/__tests__/p12-vv-reflexivity.property.test.ts`
    - **Property 12: Comparator reflexivity**
    - `numRuns: 100`
    - **Validates: Requirements 2.6**

  - [ ]* 2.19 Write property test for increment purity
    - File: `src/protocol/__tests__/p13-vv-increment.property.test.ts`
    - **Property 13: Increment is pure and additive**
    - `numRuns: 100`
    - **Validates: Requirements 2.7**

  - [ ]* 2.20 Write property test for JSON-only payloads
    - File: `src/protocol/__tests__/p32-payload-json-only.property.test.ts`
    - **Property 32: Payload must be a JSON value**
    - `numRuns: 100`
    - **Validates: Requirements 1.17, 1.18**

  - [ ]* 2.21 Write property test for signableBytes
    - File: `src/protocol/__tests__/p33-signable-bytes.property.test.ts`
    - **Property 33: signableBytes ignores hopCount and signature only**
    - `numRuns: 100`
    - **Validates: Requirements 1.19, 1.20**

- [x] 3. Checkpoint - Protocol module
  - Ensure all tests pass, ask the user if questions arise.

- [x] 4. Identity module
  - [x] 4.1 Implement identity generation and signing
    - Create `src/identity/identity.ts` with `NodeIdentity` and `generateIdentity()`
    - Await libsodium `ready` before every cryptographic operation
    - Generate a random 32-byte seed, build the keypair with `crypto_sign_seed_keypair`, derive `nodeId` as lowercase hex of the public key
    - Keep the private key and seed in a closure or module-private `WeakMap` so they are not enumerable properties
    - Implement `sign(bytes)` with `crypto_sign_detached` and `toJSON()` returning only `nodeId` and base64 `publicKey`
    - _Requirements: 3.1, 3.2, 3.3, 3.4, 3.5, 3.6, 3.7_

  - [x] 4.2 Implement Key_File save and load
    - Create `src/identity/key-file.ts` with `saveIdentity(identity, path, { overwrite? })` and `loadIdentity(path)` and `IdentityError` kinds `not_found`, `invalid_key_file`, `key_mismatch`, plus `already_exists` on save
    - File format `{ nodeId, publicKey (base64), seed (base64) }`, mode `0o600` where supported, atomic write via temp file and rename
    - Refuse to overwrite an existing file unless `overwrite: true`
    - On load: `ENOENT` returns `not_found` without touching the file system; malformed JSON, missing fields, seed not 32 bytes, or public key not 32 bytes returns `invalid_key_file`; rebuild keypair from the seed and return `key_mismatch` if the derived public key differs from the stored one
    - Wrap other file-system errors with path and cause, never including key material
    - _Requirements: 4.1, 4.2, 4.3, 4.4, 4.5, 4.8, 4.9, 4.10_

  - [x]* 4.3 Write unit tests for identity and Key_File
    - File: `src/identity/__tests__/identity.test.ts`
    - Saved file contains a 32-byte seed and no 64-byte secret key
    - Missing file returns `not_found` and creates nothing
    - Malformed JSON, 31-byte and 33-byte seeds, and wrong-length public keys return `invalid_key_file`
    - Mismatched seed and public key return `key_mismatch`
    - Use a temporary directory per test and clean up in `afterEach`
    - _Requirements: 4.1, 4.3, 4.4, 4.8, 4.9, 4.10, 10.6_

  - [ ]* 4.4 Write property test for Node_ID derivation
    - File: `src/identity/__tests__/p14-node-id-derivation.property.test.ts`
    - **Property 14: Node_ID derivation**
    - `numRuns: 100`
    - **Validates: Requirements 3.2, 3.4**

  - [x]* 4.5 Write property test for private key non-disclosure
    - File: `src/identity/__tests__/p15-private-key-hidden.property.test.ts`
    - **Property 15: Private key never serializes**
    - `numRuns: 100`
    - **Validates: Requirements 3.5, 3.6**

  - [x]* 4.6 Write property test for sign/verify
    - File: `src/identity/__tests__/p16-sign-verify.property.test.ts`
    - **Property 16: Sign/verify round trip**
    - `numRuns: 100`
    - **Validates: Requirements 3.7**

  - [x]* 4.7 Write property test for Key_File round trip
    - File: `src/identity/__tests__/p17-keyfile-roundtrip.property.test.ts`
    - **Property 17: Key file save/load round trip**
    - `numRuns: 25`, fresh temporary path per run
    - **Validates: Requirements 4.7**

  - [ ]* 4.8 Write property test for corrupted key files
    - File: `src/identity/__tests__/p18-corrupted-keyfile.property.test.ts`
    - **Property 18: Corrupted or tampered key files are rejected**
    - `numRuns: 25`
    - **Validates: Requirements 4.4, 4.8, 4.9, 4.10**

  - [ ]* 4.9 Write property test for overwrite refusal
    - File: `src/identity/__tests__/p19-no-overwrite.property.test.ts`
    - **Property 19: Save refuses to overwrite without the explicit option**
    - `numRuns: 25`
    - **Validates: Requirements 4.5**

  - [x] 4.10 Add key generation script
    - Create `scripts/make-key.ts` in `packages/relaymesh-core` (run with `tsx`): generates an identity with `generateIdentity()`, saves it with `saveIdentity` to `keys/test-node.key.json` relative to the repo root, and prints the file path and the nodeId
    - Imports from `src/identity/*` directly; refuses to overwrite an existing key file (no `overwrite` option); never prints the seed
    - Add `tsx` as a dev dependency of `@relaymesh/core`; do not commit the key file (`keys/` and `*.key.json` are already gitignored)
    - _Requirements: 3.1, 4.1, 4.5, 4.6_

- [~] 5. Checkpoint - Identity module
  - Ensure all tests pass, ask the user if questions arise.

- [ ] 6. Storage module
  - [~] 6.1 Implement storage errors, row types, migrations, and database opening
    - Create `src/storage/errors.ts` with `StorageError` kinds `validation`, `duplicate`, `constraint`, `io`, `migration`, `version_too_new`, `node_id_mismatch`, `StorageResult<T>`, and a mapper from `better-sqlite3` errors (including `SQLITE_CONSTRAINT_FOREIGNKEY`) to these kinds so raw driver errors never escape
    - Create `src/storage/types.ts` with `OutgoingState`, `OutgoingQueueRow`, `OutgoingStatePatch`, `IncomingQueueRow`, and the `Storage` interface, reusing protocol types
    - Create `src/storage/migrations.ts` with ordered `MIGRATIONS` containing version 1, which creates all nine Entity_Tables plus the `migrations` table with the foreign keys and unique constraints from the design (migration 1 does not insert the local node)
    - Create `src/storage/database.ts` (the only module importing `better-sqlite3`) with `openDatabase(path, localNodeId)`: open file or `:memory:`, set `foreign_keys = ON`, set WAL for file-backed databases, refuse a database whose recorded version is higher than the highest known (`version_too_new`), apply each unapplied migration and its `migrations` row in one transaction (`migration` error naming the failed version on failure), then in a separate single transaction insert the local node row if none exists, and return `node_id_mismatch` if the existing local row differs
    - Return `io` errors with the path and cause when the file cannot be opened
    - _Requirements: 5.1, 5.2, 5.3, 5.4, 5.5, 5.6, 5.7, 5.8, 5.9, 5.10, 5.11, 5.12, 7.4, 7.5, 8.2, 8.3_

  - [~] 6.2 Implement bundle and queue operations
    - Create `src/storage/bundle-ops.ts` exporting a factory taking the database handle
    - `storeBundle`, `getBundle`: validate with `validateBundle` before any SQL; `INSERT OR IGNORE` into `messages` with `priority`, `priority_rank`, `created_at`, `expires_at`, `hop_limit`, and `bundle_json` (via `printBundle`); duplicate reports `{ duplicate: true }` and leaves the row unchanged
    - `enqueueOutgoing`, `enqueueIncoming`: write the `messages` row and queue row in one transaction; an existing `messageId` returns `{ ok: true, value: { duplicate: true } }` and writes nothing
    - `listPendingOutgoing` ordered by `priority_rank` then `next_attempt_at`; `updateOutgoingState` updates only supplied fields from a column whitelist with bound values, empty patch is a successful no-op, unknown `messageId` returns a `constraint` error with message `"outgoing_queue row not found"`
    - `recoverInFlight` sets `in_flight` rows to `pending` and returns the count
    - `listPendingIncoming` ordered by `received_at`; `markIncomingDone` sets state `done`, unknown `messageId` returns a `constraint` error
    - Use bound parameters for every statement
    - _Requirements: 6.2, 6.3, 6.4, 6.5, 6.6, 6.7, 6.8, 6.9, 6.14, 6.15, 6.16, 6.17, 6.18, 6.19, 6.20, 6.21, 6.22, 6.23, 6.24, 6.25, 6.26, 7.2, 7.3_

  - [~] 6.3 Implement receipt, forwarding, neighbor, event, and sync metadata operations
    - Create `src/storage/record-ops.ts` exporting a factory taking the database handle
    - `appendDeliveryReceipt`, `getDeliveryReceipts`, `appendForwardingHistory`, `getForwardingHistory`: validate first, check the `messageId` exists in `messages` before `INSERT OR IGNORE` and return a `constraint` error otherwise, expose no update or delete path, repeated keys succeed without changing the table, reads ordered by `id`
    - `upsertNeighbor`, `getNeighbor`, `listNeighbors` (ordered by `node_id`)
    - `recordApplicationEvent`, `getApplicationEvent` storing payload and Version_Vector as JSON
    - `setSyncMetadata`, `getSyncMetadata` storing the Version_Vector for a record identifier
    - Validate every record against its Protocol_Schema before SQL and use bound parameters
    - _Requirements: 6.1, 6.2, 6.3, 6.4, 6.10, 6.11, 6.12, 6.13, 6.14, 6.15, 6.27, 6.28, 6.29, 6.30, 6.31, 6.32, 6.33_

  - [~] 6.4 Assemble `openStorage`
    - Create `src/storage/storage.ts` with `openStorage({ path, localNodeId })` that calls `openDatabase`, composes the bundle-ops and record-ops factories into the `Storage` interface, and implements `close()`
    - Return typed `StorageResult` errors from every failure path with no raw driver errors
    - _Requirements: 5.1, 5.11, 5.12, 7.3, 7.5, 8.1_

  - [ ]* 6.5 Create storage test arbitraries and helpers
    - File: `src/testing/arbitraries-storage.ts`
    - Arbitraries for delivery receipts, forwarding entries, neighbors, application events, outgoing patches, and a helper creating a temporary database path and cleaning it up
    - _Requirements: 10.4, 10.5_

  - [ ]* 6.6 Write unit tests for opening and migrations
    - File: `src/storage/__tests__/open-migrations.test.ts`
    - `:memory:` and file-backed open, `foreign_keys` and WAL pragmas, all nine tables present
    - Migrations apply once, roll back on an injected failing migration with an error naming the version, and a newer database version is refused
    - Migration 1 alone leaves `nodes` empty and the local row is inserted afterward; wrong local Node_ID is refused
    - Unopenable path returns an `io` error with the path
    - _Requirements: 5.2, 5.3, 5.5, 5.6, 5.7, 5.8, 5.9, 5.10, 7.4, 8.2, 8.3, 10.3_

  - [ ]* 6.7 Write unit tests for queue edge cases
    - File: `src/storage/__tests__/queue-edge-cases.test.ts`
    - `updateOutgoingState` and `markIncomingDone` on an unknown `messageId` return the `constraint` error
    - Empty patch is a successful no-op
    - Duplicate enqueue returns success with `duplicate: true`
    - Invalid Bundle returns a `validation` error and writes nothing
    - Example-based rollback test: a transaction whose second statement violates a foreign key leaves none of the first statement's rows (use a real FK violation through the better-sqlite3 handle; no fault-injection code in production modules)
    - _Requirements: 6.3, 6.19, 6.20, 6.21, 6.22, 6.23, 6.26, 7.5_

  - [ ]* 6.8 Write property test for newer-version refusal
    - File: `src/storage/__tests__/p20-newer-version-refused.property.test.ts`
    - **Property 20: Reopening at a newer-than-known version is refused**
    - `numRuns: 25`
    - **Validates: Requirements 5.10**

  - [ ]* 6.9 Write property test for reopen no-op
    - File: `src/storage/__tests__/p21-reopen-noop.property.test.ts`
    - **Property 21: Reopening an up-to-date database is a no-op**
    - `numRuns: 25`
    - **Validates: Requirements 5.6**

  - [ ]* 6.10 Write property test for pre-storage validation
    - File: `src/storage/__tests__/p22-invalid-rejected.property.test.ts`
    - **Property 22: Invalid records are rejected before reaching storage**
    - `numRuns: 25`
    - **Validates: Requirements 6.2, 6.3**

  - [ ]* 6.11 Write property test for duplicate bundle storage
    - File: `src/storage/__tests__/p23-duplicate-store.property.test.ts`
    - **Property 23: Duplicate bundle storage is idempotent**
    - `numRuns: 25`
    - **Validates: Requirements 6.6**

  - [ ]* 6.12 Write property test for atomic enqueue
    - File: `src/storage/__tests__/p24-atomic-enqueue.property.test.ts`
    - **Property 24: Enqueue writes are atomic and consistent**
    - `numRuns: 25`
    - **Validates: Requirements 6.7, 6.8, 6.17, 6.18**

  - [ ]* 6.13 Write property test for read-after-write
    - File: `src/storage/__tests__/p25-read-after-write.property.test.ts`
    - **Property 25: Read-after-write equality**
    - `numRuns: 25`
    - **Validates: Requirements 6.14**

  - [ ]* 6.14 Write property test for foreign-key enforcement
    - File: `src/storage/__tests__/p26-foreign-keys.property.test.ts`
    - **Property 26: Foreign-key enforcement on dependent tables**
    - `numRuns: 25`
    - **Validates: Requirements 6.15**

  - [ ]* 6.15 Write property test for pending-queue ordering
    - File: `src/storage/__tests__/p27-pending-ordering.property.test.ts`
    - **Property 27: Pending-queue ordering**
    - `numRuns: 25`
    - **Validates: Requirements 6.16**

  - [ ]* 6.16 Write property test for durability across reopen
    - File: `src/storage/__tests__/p28-durability.property.test.ts`
    - **Property 28: Durability across close/reopen**
    - `numRuns: 25`, real temporary file path, not `:memory:`
    - **Validates: Requirements 7.1**

  - [ ]* 6.17 Write property test for transaction rollback
    - File: `src/storage/__tests__/p29-no-partial-rows.property.test.ts`
    - **Property 29: Interrupted transactions leave no partial rows**
    - `numRuns: 25`; trigger a real constraint failure mid-transaction (e.g. a foreign-key or unique violation after the first write) and assert rollback; add no fault-injection code to production modules
    - **Validates: Requirements 7.2**

  - [ ]* 6.18 Write property test for node isolation
    - File: `src/storage/__tests__/p30-node-isolation.property.test.ts`
    - **Property 30: Node database isolation**
    - `numRuns: 25`
    - **Validates: Requirements 8.1**

  - [ ]* 6.19 Write property test for local node consistency
    - File: `src/storage/__tests__/p31-local-node.property.test.ts`
    - **Property 31: Local node identity consistency**
    - `numRuns: 25`
    - **Validates: Requirements 8.2, 8.3**

  - [ ]* 6.20 Write property test for duplicate enqueue
    - File: `src/storage/__tests__/p34-duplicate-enqueue.property.test.ts`
    - **Property 34: Enqueue of an existing messageId is a no-op duplicate**
    - `numRuns: 25`
    - **Validates: Requirements 6.19, 6.20, 6.21**

  - [ ]* 6.21 Write property test for partial state updates
    - File: `src/storage/__tests__/p35-update-outgoing-state.property.test.ts`
    - **Property 35: updateOutgoingState changes only supplied fields**
    - `numRuns: 25`
    - **Validates: Requirements 6.22, 6.23**

  - [ ]* 6.22 Write property test for in-flight recovery
    - File: `src/storage/__tests__/p36-recover-in-flight.property.test.ts`
    - **Property 36: recoverInFlight resets in-flight rows only**
    - `numRuns: 25`
    - **Validates: Requirements 6.24**

  - [ ]* 6.23 Write property test for incoming queue partition
    - File: `src/storage/__tests__/p37-incoming-partition.property.test.ts`
    - **Property 37: Incoming queue pending/done partition**
    - `numRuns: 25`
    - **Validates: Requirements 6.25, 6.26**

  - [ ]* 6.24 Write property test for idempotent appends
    - File: `src/storage/__tests__/p38-idempotent-appends.property.test.ts`
    - **Property 38: Receipt and forwarding appends are idempotent and queryable**
    - `numRuns: 25`
    - **Validates: Requirements 6.27, 6.28, 6.30, 6.31, 6.32, 6.33**

  - [ ]* 6.25 Write property test for neighbor listing
    - File: `src/storage/__tests__/p39-list-neighbors.property.test.ts`
    - **Property 39: listNeighbors returns every upserted neighbor**
    - `numRuns: 25`
    - **Validates: Requirements 6.29**

- [ ] 7. Public entry point and boundary checks
  - [~] 7.1 Wire the public entry point
    - Update `src/index.ts` to export Protocol_Schemas and types, validators, `printBundle`, `canonicalJson`, `signableBytes`, version vector functions, identity functions and types, and `openStorage` with storage types
    - Replace any placeholder export that conflicts, keeping `src/index.test.ts` passing or updating it to match
    - Confirm the package compiles under the repository strict TypeScript config with no `any`
    - _Requirements: 9.4, 9.5, 1.1, 1.12_

  - [ ]* 7.2 Write unit tests for exports and module boundaries
    - File: `src/__tests__/public-api.test.ts`
    - Public entry point exposes the schemas, validators, comparator, identity functions, and storage functions
    - Scan `src/` to assert `better-sqlite3` is imported only under `src/storage/` and no file imports `react` or `fastify`
    - _Requirements: 5.11, 9.5, 1.12_

- [~] 8. Final checkpoint - Ensure all tests pass
  - Ensure all tests pass, ask the user if questions arise.

## Notes

- Tasks marked with `*` are optional and can be skipped for a faster MVP
- Each task references specific requirements for traceability
- Property tests run through Vitest with fast-check. Pure properties (1 to 16, 32, 33) use `numRuns: 100`. File-system and SQLite properties (17 to 31, 34 to 39) use `numRuns: 25`
- File-system and SQLite tests use a fresh temporary directory per run, cleaned up afterward, and await libsodium `ready` where identities are generated
- Out of scope per scope-24h: networking, transports, routing, scheduling logic, bundle signing and verification, encryption, CBOR, WebSocket, merge or conflict-resolution logic, frontend and relay-agent code
- Unknown `messageId` in `updateOutgoingState` and `markIncomingDone` returns the `constraint` error kind, and the local node row is inserted after migrations in one transaction, both as written in design.md

## Task Dependency Graph

```json
{
  "waves": [
    { "id": 0, "tasks": ["1.1"] },
    { "id": 1, "tasks": ["1.2", "2.1"] },
    { "id": 2, "tasks": ["2.2", "2.3", "2.4"] },
    {
      "id": 3,
      "tasks": [
        "2.5", "2.6", "2.7", "2.8", "2.9", "2.10", "2.11", "2.12", "2.13", "2.14",
        "2.15", "2.16", "2.17", "2.18", "2.19", "2.20", "2.21"
      ]
    },
    { "id": 4, "tasks": ["3"] },
    { "id": 5, "tasks": ["4.1"] },
    { "id": 6, "tasks": ["4.2"] },
    { "id": 7, "tasks": ["4.3", "4.4", "4.5", "4.6", "4.7", "4.8", "4.9"] },
    { "id": 8, "tasks": ["5"] },
    { "id": 9, "tasks": ["6.1"] },
    { "id": 10, "tasks": ["6.2", "6.3"] },
    { "id": 11, "tasks": ["6.4", "6.5"] },
    {
      "id": 12,
      "tasks": [
        "6.6", "6.7", "6.8", "6.9", "6.10", "6.11", "6.12", "6.13", "6.14", "6.15",
        "6.16", "6.17", "6.18", "6.19", "6.20", "6.21", "6.22", "6.23", "6.24", "6.25"
      ]
    },
    { "id": 13, "tasks": ["7.1"] },
    { "id": 14, "tasks": ["7.2"] },
    { "id": 15, "tasks": ["8"] }
  ]
}
```
