# Requirements Document

## Introduction

This spec covers steering architecture §12 items 3 and 4: local message creation with persistent queues, and direct node-to-node delivery. The work lives in `nodes/relay-agent` and consumes `@relaymesh/core` only through its public entry point (`packages/relaymesh-core/src/index.ts`).

Each Relay_Agent is a Node.js process with its own identity, its own SQLite database and a Fastify HTTP API. A local client creates a message through `POST /messages`. The Relay_Agent persists the message to its outgoing queue. A Sender_Loop sends it over HTTP to a directly configured Neighbor. The receiving Relay_Agent validates the Bundle, checks that it is the Bundle's destination, persists it to its incoming queue, and answers with a Hop_Receipt.

A Hop_Receipt proves only that the immediate Neighbor durably stored the Bundle. It is not end-to-end delivery. This spec produces no Destination_Receipt, and no message is reported as delivered to its destination.

Scope limits from the workspace rule `scope-24h`: JSON only, HTTP only, no WebSocket, no CBOR.

Single scope exception: this spec is otherwise limited to `nodes/relay-agent`, but it permits exactly one additive change to `packages/relaymesh-core`: the `Storage.listOutgoing()` method defined in Requirement 15. That change adds no table, column or migration, redesigns no S1 storage behavior and alters no existing method. Every other change to `packages/relaymesh-core` is out of scope.

Out of scope: multi-hop forwarding (a Bundle whose destination is another node is rejected, see Requirement 4), scheduling beyond the existing `listPendingOutgoing` ordering, signing and signature verification, encryption, ACK bundle generation, expiry enforcement beyond rejecting already-expired new Bundles on receipt, any consumer of incoming rows, any UI.

Delivery semantics are at-least-once transmission with idempotent receipt. Exactly-once delivery is not claimed.

## Resolved Decisions

These decisions are final. The requirements below implement them and no open question remains for them.

1. The Bundle field names are exactly the S1 names: `messageId`, `originNodeId`, `destinationNodeId`, `createdAt`, `expiresAt`, `priority`, `hopLimit`, `hopCount`, `payload`, `kind`, `ackFor`, `signature`. There are no aliases and no protocol change.
2. `Storage.listOutgoing()` is added to S1 as the single additive change (Requirement 15). `GET /status` derives outgoing counts and rows from it.
3. `POST /bundles` rejects a Bundle whose `destinationNodeId` differs from the Local_Node_Id with status 422 and error code `not_destination`. Nothing is stored and no Hop_Receipt is returned.
4. Backoff_Delay is `min(backoffBaseMs * 2^(n-1), backoffMaxMs)`, where `n` is the incremented `attemptCount`. The first failure waits `backoffBaseMs`.
5. HTTP 408, 429 and 5xx, connection errors and timeouts are temporary failures. All other 4xx and all 3xx are permanent failures.
6. Incoming rows stay `pending`. `markIncomingDone` is not called in this spec.
7. The Outcome_Ledger is in-memory only and tracks the three Settlement_Operations of each send separately. A restart discards it. Restart no longer relies solely on `recoverInFlight`: the Recovery_Module reconstructs Protected_Entries from persistent state (`listOutgoing` and `getDeliveryReceipts`) before any `recoverInFlight` call, and receiver duplicate handling remains the safety net for unprotected rows (Requirement 16).
8. `POST /bundles` validates in the order schema, destination, existing-message lookup (`getBundle`), and only for a new `messageId` then `kind`, expiry and hop limit. A received Bundle that matches the stored Bundle by `printBundle` equality is a duplicate and gets its stored Hop_Receipt even after `expiresAt` has passed or when a new Bundle would now fail the hop-limit check.
9. Bundle equality for this phase is identical `printBundle` output over all fields, including `hopCount` and `signature`. No field is excluded, because this phase forwards nothing and stores every received Bundle unchanged. A future forwarding spec owns any per-hop exception.
10. A received Bundle that reuses a stored `messageId` with different content is answered with status 409 and error code `message_id_conflict`. Nothing is stored and no Hop_Receipt is returned. The 409 is a permanent failure for the sender under decision 5.
11. The `kind` check applies only to a new `messageId`. A stored `messageId` is never an ACK, so an ACK reusing it gets `message_id_conflict`.
12. If `enqueueIncoming` reports `duplicate` after `getBundle` reported a new `messageId` (a concurrent request), the Receiver_API re-reads the stored Bundle and re-runs the equality and receipt-recovery path. It does not re-apply the expiry or hop-limit checks.
13. If a permanent-failure outcome cannot be persisted and Safe_Recovery resets the row to `pending`, the Bundle may be sent again. This is an intentional at-least-once recovery trade-off: durable message preservation takes precedence over preserving an unpersisted failure classification. The receiver's duplicate handling keeps a resend harmless where the first send had in fact succeeded. This trade-off applies only to an unprotected entry (decision 14).
14. A Protected_Entry (a success outcome whose Hop_Receipt is already persisted) is permanently protected from resend, from retirement without Settlement and from `recoverInFlight` until its remaining Settlement_Operations complete. Max_Settlement_Passes never authorizes retiring or resending a Protected_Entry. It only permits recovery attempts for unprotected entries and error-level logging for protected ones.
15. Global `recoverInFlight` resets ALL `in_flight` rows. The Relay_Agent therefore calls it only through the Recovery_Module, only when no Protected_Entry exists and only when no Sender_Operation is active, at startup, in the Sender_Loop and at shutdown.
16. The Sender_Loop starts only after Fastify is listening. A startup or listen failure never leaves a sender running.
17. A shutdown abort is not a send failure. It uses a Shutdown_Signal separate from the generic caller abort signal, counts no attempt and creates no failure outcome. A complete valid response received before the abort took effect is a success and is settled.
18. Redirects (3xx) are permanent failures. The HTTP_Transport never follows or reads `Location`. It may read the response body only to extract an Error_Envelope `code`.

## S1 Compatibility Findings

These findings come from reading `packages/relaymesh-core/src/index.ts`, `protocol/schemas.ts`, `protocol/validator.ts`, `protocol/pretty-print.ts`, `storage/types.ts`, `storage/storage.ts`, `storage/bundle-ops.ts`, `storage/record-ops.ts`, `storage/errors.ts`, `storage/migrations.ts`, `identity/identity.ts`, `identity/key-file.ts` and the S1 spec `.kiro/specs/protocol-identity-storage`.

1. **Bundle field names.** The real `BundleSchema` is a strict object with the fields `messageId` (UUID), `originNodeId`, `destinationNodeId` (64 lowercase hex NodeIds), `priority` (`CRITICAL` | `HIGH` | `NORMAL` | `LOW`), `createdAt`, `expiresAt`, `hopLimit`, `hopCount` (non-negative integers), `payload` (JSON value), `kind` (`DATA` | `ACK`, default `DATA`), optional `ackFor` (UUID) and optional `signature` (string). This spec uses these names exactly. The S1 refinements are `expiresAt > createdAt`, `hopCount <= hopLimit`, `ACK` requires `ackFor`, and `DATA` forbids `ackFor`.
2. **Exported and used.** `validateBundle`, `validateNodeId`, `validateDeliveryReceipt`, `printBundle`, `loadIdentity`, `generateIdentity`, `saveIdentity`, `openStorage`, and the `Storage` methods `getBundle`, `enqueueOutgoing`, `enqueueIncoming`, `listPendingOutgoing`, `updateOutgoingState`, `recoverInFlight`, `listPendingIncoming`, `appendDeliveryReceipt`, `getDeliveryReceipts`, `appendForwardingHistory`, `getForwardingHistory`, `upsertNeighbor`, `listNeighbors` all exist and are reachable from the public entry point. `createNodeIdentity` does not exist; the real function is `generateIdentity()` (async).
3. **Storage is synchronous and has no cross-call transaction.** `openStorage` returns `StorageResult<Storage>`. Every `Storage` method returns `{ ok, value | error }` and does not throw. Only `enqueueOutgoing` and `enqueueIncoming` write several rows atomically. `appendDeliveryReceipt`, `appendForwardingHistory` and `updateOutgoingState` are separate, non-atomic calls.
4. **Idempotency enforced by storage.** `delivery_receipts` has `UNIQUE (message_id, receipt_type, issuing_node_id)` and `forwarding_history` has `UNIQUE (message_id, forwarded_to_node_id)`. Both appends use `INSERT OR IGNORE`: a repeated key returns success, keeps the first row and its first `receiptTime`/`forwardTime`, and does not report whether a row was inserted. Both appends return a `constraint` error when the `messages` row does not exist. `updateOutgoingState` is a plain `UPDATE` by `message_id` and is repeatable with identical values. `enqueueIncoming` and `enqueueOutgoing` return `{ duplicate: true }` for an existing `messageId` and write nothing.
5. **Neighbor URLs are not persisted.** `NeighborRecordSchema` holds only `nodeId` and optional `lastSeenAt`. The Neighbor base URL lives only in Agent_Config.
6. **Outgoing read gap, resolved by `listOutgoing`.** Before this spec, `listPendingOutgoing` returned only `pending` rows, and no read existed for `in_flight`, `done` or `failed` rows. This gap is resolved by the additive `Storage.listOutgoing()` in Requirement 15. The `outgoing_queue` table has exactly the columns `message_id`, `next_hop_node_id`, `attempt_count`, `next_attempt_at` and `state`, so `OutgoingQueueRow` has the fields `messageId`, `nextHopNodeId`, `attemptCount`, `nextAttemptAt` and `state`. The table has no priority, enqueue-time or last-error column. Priority lives in the `messages` table. `listPendingIncoming` still returns only `pending` rows. `listPendingOutgoing` also returns rows whose `nextAttemptAt` is in the future.
7. **`recoverInFlight` is global.** It sets every `in_flight` row to `pending` and leaves `attemptCount` and `nextAttemptAt` unchanged. It is not limited to one message.
8. **Resolution adopted by this spec.** The Relay_Agent works with the existing S1 API plus the single additive `listOutgoing()`. `GET /status` reads queue state from Node_Storage, so the status survives restarts. The Outcome_Ledger is used only for Settlement tracking.
9. **Export style.** `index.ts` uses named re-exports with `.js` module suffixes. `openStorage` is a value export, and `Storage`, `OutgoingQueueRow`, `OutgoingState` and `StorageResult` are type exports. Because `listOutgoing` is a method of the exported `Storage` type, it is public through the existing exports.

## Glossary

- **Relay_Agent**: The Node.js process in `nodes/relay-agent` that hosts the API, Sender_Loop and storage for one node.
- **Core_Library**: The `@relaymesh/core` package, used only through its public exports (`openStorage`, `loadIdentity`, `validateBundle`, `validateNodeId`, `validateDeliveryReceipt`, `printBundle`, `Bundle`, `DeliveryReceipt`, `Storage`, `OutgoingQueueRow`, and related names).
- **Local_Node_Id**: The `nodeId` of the identity loaded by `loadIdentity` from the configured key file.
- **Node_Storage**: The `Storage` instance returned by `openStorage` for the Relay_Agent's SQLite database.
- **Bundle**: The protocol message envelope defined by `BundleSchema` in the Core_Library, with the fields listed in S1 Compatibility Finding 1.
- **Neighbor**: A directly reachable peer, configured as a pair of NodeId and base HTTP URL.
- **Neighbor_Registry**: The Relay_Agent's in-memory map of configured Neighbors. Each Neighbor's NodeId (not its URL) is also persisted with `upsertNeighbor`.
- **Receiver_API**: The Fastify routes served by the Relay_Agent: `POST /bundles`, `POST /messages` and `GET /status`.
- **Error_Envelope**: The JSON body of every non-2xx Receiver_API response, with the shape `{ "error": { "code": string, "message": string, "retryable": boolean, "issues"?: ValidationIssue[] } }`, where `ValidationIssue` is the Core_Library type `{ path: string, message: string }`.
- **Hop_Receipt**: A `DeliveryReceipt` with `receiptType` equal to `"hop"`. It is issued by the receiving Relay_Agent and confirms durable storage of a Bundle by that Relay_Agent only.
- **Destination_Receipt**: A `DeliveryReceipt` with `receiptType` equal to `"destination"`. This spec never creates or accepts one.
- **Receipt_Key**: The tuple (`messageId`, `receiptType`, `issuingNodeId`) that the storage layer enforces as unique in `delivery_receipts`.
- **HTTP_Transport**: The module that sends one Bundle to one Neighbor with `POST /bundles` and returns a typed result.
- **Sender_Loop**: The periodic process that reads the outgoing queue, sends through the HTTP_Transport, and updates queue state.
- **Send_Timeout**: The maximum time in milliseconds the HTTP_Transport waits for a complete Neighbor response, including the body.
- **Poll_Interval**: The time in milliseconds between Sender_Loop passes.
- **Backoff_Delay**: The delay applied to `nextAttemptAt` after a temporary failure. For a failure that raises `attemptCount` to `n`, it equals `min(backoffBaseMs * 2^(n-1), backoffMaxMs)` (see Requirement 5).
- **Max_Attempts**: The `attemptCount` value at which a temporary failure becomes a permanent failure.
- **Settlement_Operation**: One Node_Storage write that records part of the result of one send. The success outcome has three: Receipt_Persistence (`appendDeliveryReceipt`), History_Persistence (`appendForwardingHistory`) and State_Update (`updateOutgoingState` to `"done"`). A failure outcome has one: State_Update (`updateOutgoingState` with the failure patch).
- **Settlement**: The execution of all Settlement_Operations of one send outcome, in the order given by Requirement 12.
- **Outcome_Ledger**: An in-memory record, valid for the lifetime of one Relay_Agent process, that holds one Ledger_Entry for each send outcome whose Settlement is not yet complete or safely recovered. It is not a source for `GET /status`.
- **Ledger_Entry**: One Outcome_Ledger record for one `messageId`. It stores the Hop_Receipt (for success) or the failure patch (for failure), computed once, and a status of `completed` or `pending` for each of its Settlement_Operations.
- **Unsettled_Entry**: A Ledger_Entry with at least one Settlement_Operation in status `pending`. The outgoing row of an Unsettled_Entry stays `"in_flight"` in Node_Storage.
- **Protected_Entry**: An Unsettled_Entry for a success outcome whose Receipt_Persistence is `completed`, so a valid Hop_Receipt is already stored. It is created either by a completed Receipt_Persistence in the running process or by reconstruction at startup (Requirement 16). It never becomes unprotected and leaves the Outcome_Ledger only when all its Settlement_Operations complete, or at process exit.
- **Max_Settlement_Passes**: The constant 3, the number of consecutive Sender_Loop passes in which an Unsettled_Entry may remain unsettled before the Sender_Loop attempts recovery for an unprotected entry. For a Protected_Entry it only triggers error-level logging of each further failed pass. It never authorizes retiring or resending a Protected_Entry.
- **Sender_Operation**: An HTTP_Transport call in progress, or a Settlement in progress, for one row.
- **Recovery_Module**: The relay-agent module that reconstructs Protected_Entries from Node_Storage and is the only code that calls `recoverInFlight`.
- **Guarded_Recovery**: The Recovery_Module operation that scans Node_Storage for Protected_Entries and calls `recoverInFlight` only when no Protected_Entry exists. A failed scan means no call.
- **Receipt_Probe**: A `getDeliveryReceipts(messageId)` call, with a validity check, that decides whether a stored Hop_Receipt from the row's `nextHopNodeId` exists. A Receipt_Probe that returns a storage error is ambiguous.
- **Recovery_Deferred**: A Sender_Loop flag set when startup skipped `recoverInFlight` because Protected_Entries remained. While it is set, `in_flight` rows without a Ledger_Entry may exist. It clears when a Guarded_Recovery call succeeds.
- **Safe_Recovery**: The condition that Guarded_Recovery called `recoverInFlight` successfully (no Protected_Entry existed and no Sender_Operation was active), and `listOutgoing` then shows the Ledger_Entry's row in state `"pending"`, or in the final state that the Ledger_Entry's State_Update was meant to write. Only then may an unprotected Ledger_Entry be retired without Settlement. `recoverInFlight` resets ALL `in_flight` rows, not one message, and leaves `attemptCount` and `nextAttemptAt` unchanged.
- **Shutdown_Signal**: An abort signal owned by the Sender_Loop and fired only when the Shutdown_Coordinator's timeout expires. It is separate from the generic caller abort signal of Requirement 3.10.
- **Shutdown_Coordinator**: The relay-agent component that owns the Shutdown_Timeout and the order of the shutdown steps in Requirement 14.
- **Shutdown_Timeout**: The maximum time in milliseconds the Relay_Agent waits for active work during shutdown before aborting it. The Shutdown_Coordinator owns it, not the Sender_Loop.
- **Agent_Config**: The validated settings: `port`, `dbPath`, `keyFilePath`, `neighbors`, `sendTimeoutMs`, `pollIntervalMs`, `backoffBaseMs`, `backoffMaxMs`, `maxAttempts`, `shutdownTimeoutMs`.

## Requirements

### Requirement 1: Agent configuration and startup

**User Story:** As a developer, I want to start a relay agent with `tsx` using environment variables or CLI arguments, so that I can run several independent nodes on one machine.

#### Acceptance Criteria

1. THE Relay_Agent SHALL read the Agent_Config from CLI arguments `--port`, `--db`, `--key`, `--neighbor` (repeatable, format `<nodeId>=<url>`) and from the environment variables `RELAY_PORT`, `RELAY_DB_PATH`, `RELAY_KEY_FILE`, `RELAY_NEIGHBORS` (comma-separated `<nodeId>=<url>` entries).
2. WHEN both a CLI argument and an environment variable set the same Agent_Config field, THE Relay_Agent SHALL use the CLI argument value.
3. THE Relay_Agent SHALL apply these defaults for optional settings: `sendTimeoutMs` 5000, `pollIntervalMs` 1000, `backoffBaseMs` 1000, `backoffMaxMs` 60000, `maxAttempts` 8, `shutdownTimeoutMs` 5000.
4. IF `port`, `dbPath` or `keyFilePath` is missing, or `port` is not an integer from 1 to 65535, or a Neighbor entry has an invalid NodeId (per `validateNodeId`) or a URL that is not `http:` or `https:`, or a Neighbor NodeId equals the Local_Node_Id, or `sendTimeoutMs`, `pollIntervalMs`, `backoffBaseMs`, `maxAttempts` or `shutdownTimeoutMs` is not a positive integer, or `backoffMaxMs` is less than `backoffBaseMs`, THEN THE Relay_Agent SHALL exit with code 1 and print a message that names the invalid setting.
5. IF `loadIdentity` returns an error for the key file, THEN THE Relay_Agent SHALL exit with code 1 and print the error kind and file path without printing key material.
6. IF `openStorage` returns an error, THEN THE Relay_Agent SHALL exit with code 1 and print the error kind.
7. WHEN configuration, identity and storage are valid, THE Relay_Agent SHALL open Node_Storage with `localNodeId` equal to the Local_Node_Id, call `upsertNeighbor` for each configured Neighbor, run startup recovery under Requirement 16, start listening on the configured port, and start the Sender_Loop only after Fastify is listening.
8. THE Relay_Agent SHALL run with `tsx` from `nodes/relay-agent` through a documented npm script, without a separate build step.
9. IF `upsertNeighbor` returns an error or the HTTP server fails to listen, THEN THE Relay_Agent SHALL unwind in reverse order of startup: ensure that no Sender_Loop is running (the Sender_Loop is never started before listening succeeds), close Fastify when it was built, close Node_Storage only after confirming that no Sender_Operation is active, exit with code 1 and print the error kind or listen error code.

### Requirement 2: Local message creation

**User Story:** As a local application, I want to create a message through the agent API, so that the message is persisted and queued even when no neighbor is reachable.

#### Acceptance Criteria

1. WHEN a client sends `POST /messages` with a JSON body containing `destinationNodeId`, `payload`, and optionally `priority` (default `"NORMAL"`), `ttlMs` (default 86400000) and `hopLimit` (default 8), THE Receiver_API SHALL construct a Bundle with `kind` equal to `"DATA"`, a new UUID `messageId`, `originNodeId` equal to the Local_Node_Id, `destinationNodeId` and `payload` from the body, `createdAt` equal to the current time in milliseconds, `expiresAt` equal to `createdAt + ttlMs`, and `hopCount` equal to 0.
2. WHEN the Bundle is constructed, THE Receiver_API SHALL select the next hop as the Neighbor whose NodeId equals `destinationNodeId` and call `enqueueOutgoing(bundle, nextHopNodeId)` before responding.
3. WHEN `enqueueOutgoing` succeeds with `duplicate` equal to `false`, THE Receiver_API SHALL respond with status 201 and a JSON body containing `messageId`, `state` equal to `"queued"`, and `nextHopNodeId`.
4. IF the request body fails `validateBundle` on the constructed Bundle, or `priority` is not one of the four Core_Library priorities, or `ttlMs` is not a positive integer, or `hopLimit` is not an integer of at least 1, or the body contains a field other than `destinationNodeId`, `payload`, `priority`, `ttlMs` and `hopLimit`, THEN THE Receiver_API SHALL respond with status 400, error code `invalid_request` and the validation issues in the Error_Envelope, and SHALL NOT write to Node_Storage.
5. IF `destinationNodeId` does not equal the NodeId of any Neighbor in the Neighbor_Registry, THEN THE Receiver_API SHALL respond with status 422 and error code `no_direct_neighbor`, and SHALL NOT write to Node_Storage.
6. IF `enqueueOutgoing` returns an error, THEN THE Receiver_API SHALL respond with status 500, error code `storage_error` and `retryable` equal to `true`, and SHALL include the storage error kind in the `message`.
7. THE Receiver_API SHALL respond to `POST /messages` with status 201 whether or not the destination Neighbor is currently reachable, because the response confirms local persistence only.
8. IF `enqueueOutgoing` returns `duplicate` equal to `true` for a newly generated `messageId`, THEN THE Receiver_API SHALL respond with status 500 and error code `internal_error`.

### Requirement 3: HTTP transport adapter

**User Story:** As a relay operator, I want a transport that sends one bundle to one neighbor with a bounded wait, so that a dead peer cannot block the node.

#### Acceptance Criteria

1. WHEN the HTTP_Transport is asked to send a Bundle to a Neighbor, THE HTTP_Transport SHALL issue `POST <neighbor base URL>/bundles` with `Content-Type: application/json`, the fetch option `redirect: "manual"` so that redirects are never followed, and the output of `printBundle` as the body.
2. WHEN the Neighbor responds with status 200 and a body of the form `{ "receipt": <object>, "duplicate": <boolean> }` where `receipt` passes `validateDeliveryReceipt` with `receiptType` equal to `"hop"`, `messageId` equal to the sent Bundle's `messageId` and `issuingNodeId` equal to the Neighbor's NodeId, THE HTTP_Transport SHALL return `{ ok: true, receipt, duplicate }`.
3. IF the Neighbor does not complete its response, including the body, within the Send_Timeout, THEN THE HTTP_Transport SHALL abort the request and return a `temporary` failure with reason `timeout`.
4. IF the connection fails (refused, reset, DNS failure, TLS failure), THEN THE HTTP_Transport SHALL return a `temporary` failure with reason `connection_error`.
5. WHEN the Neighbor responds with a 5xx status, or with status 408 or 429, THE HTTP_Transport SHALL return a `temporary` failure with reason `http_<status>` and the Error_Envelope `code` when present. The HTTP_Transport SHALL classify by status code alone and SHALL NOT let the `retryable` field of the body change the classification.
6. WHEN the Neighbor responds with any other 4xx status or with a 3xx status, THE HTTP_Transport SHALL return a `permanent` failure with reason `http_<status>` and the Error_Envelope `code` when present. For a 3xx status, THE HTTP_Transport SHALL NOT read the `Location` header, SHALL NOT contact the redirect target, and MAY read the response body, within the Send_Timeout, only to extract an Error_Envelope `code` from a parseable Error_Envelope.
7. IF the Neighbor responds with a 2xx status other than 200, or with status 200 and a body that is not valid JSON, is not of the form in criterion 2, fails `validateDeliveryReceipt`, has a `receiptType` other than `"hop"`, has a different `messageId`, or has an `issuingNodeId` other than the Neighbor's NodeId, THEN THE HTTP_Transport SHALL return a `temporary` failure with reason `invalid_receipt`.
8. IF a non-2xx response body is not valid JSON or is not an Error_Envelope, THEN THE HTTP_Transport SHALL classify the response by status code alone and SHALL omit the error code.
9. THE HTTP_Transport SHALL return failures as values and SHALL NOT throw for network or protocol errors.
10. WHEN the caller supplies the generic abort signal `signal` and the signal fires first, THE HTTP_Transport SHALL abort the request and return a `temporary` failure with reason `aborted`. This classification applies to ordinary callers and is unchanged.
11. THE HTTP_Transport SHALL contain no queue, storage or routing logic.
12. WHEN the caller supplies the Shutdown_Signal, separate from the generic abort signal, and the Shutdown_Signal fires first, THE HTTP_Transport SHALL abort the request and, if no complete response had been received, return the outcome `aborted_by_shutdown`, which is not a `temporary` or `permanent` failure. THE HTTP_Transport SHALL record the cause of the first abort source (timeout, caller or shutdown) and ignore later sources, so that a timeout that fired before the Shutdown_Signal stays a `timeout` failure.
13. IF a complete response (status line, headers and body) was received before an abort took effect, THEN THE HTTP_Transport SHALL evaluate the response under criteria 2 to 8 and SHALL NOT replace it with an abort outcome, so that a valid Hop_Receipt is returned as success. An abort that interrupts the body read before a complete response exists SHALL yield the abort outcome of the first recorded cause. A throw from the request with no recorded abort cause SHALL yield a `temporary` failure with reason `connection_error`.
14. WHEN a parseable Error_Envelope from the Neighbor carries a `code`, THE HTTP_Transport SHALL accept the `code` only if it is a string of 1 to 64 characters, each one of `A-Z`, `a-z`, `0-9`, underscore, hyphen or period. IF the `code` is longer than 64 characters, is empty, contains any other character, or is not a string, THEN THE HTTP_Transport SHALL use `http_<status>` as the `code` instead. The retry classification SHALL remain based exclusively on the HTTP status, and the `retryable` field of the body SHALL continue to be ignored.
15. WHEN the send starts while the Shutdown_Signal, the generic abort signal `signal` or both are already aborted, THE HTTP_Transport SHALL give precedence in the order Shutdown_Signal, then generic abort signal, then Send_Timeout, so that the outcome is `aborted_by_shutdown` when the Shutdown_Signal is aborted, otherwise `aborted` when `signal` is aborted. IF any signal is already aborted when the send starts, THEN THE HTTP_Transport SHALL NOT start the Send_Timeout timer, so that a `timeoutMs` of 0 or less cannot override a pre-aborted signal. WHILE the request is running, the first abort cause observed SHALL win, as defined in criterion 12.

### Requirement 4: Receiving bundles from a peer

**User Story:** As a relay operator, I want the agent to validate, persist and acknowledge bundles from peers, so that a sender can safely stop retrying once storage is durable.

#### Acceptance Criteria

1. WHEN a peer sends `POST /bundles`, THE Receiver_API SHALL apply these steps in exactly this order, and SHALL perform all of them before any write to Node_Storage: (1) schema validation, (2) destination check, (3) existing-message lookup with `getBundle`, and then, only for a Bundle whose `messageId` is not yet stored, (4) `kind` check, (5) expiry check, (6) hop-limit check. The first failing step determines the response.
2. IF `validateBundle` fails on the body, THEN THE Receiver_API SHALL respond with status 400, error code `invalid_bundle` and the validation issues in the Error_Envelope, and SHALL NOT write to Node_Storage.
3. IF the Bundle's `destinationNodeId` does not equal the Local_Node_Id, THEN THE Receiver_API SHALL respond with status 422 and error code `not_destination` in the Error_Envelope, SHALL NOT write to Node_Storage, and SHALL NOT return a Hop_Receipt.
4. WHEN a Bundle has passed the schema and destination checks, THE Receiver_API SHALL call `getBundle(messageId)`. IF `getBundle` returns an error, THEN THE Receiver_API SHALL respond with status 500, error code `storage_error` and `retryable` equal to `true`, SHALL NOT write to Node_Storage and SHALL NOT issue a Hop_Receipt.
5. WHEN `getBundle` returns a stored Bundle and `printBundle` of the received Bundle (as validated by `validateBundle`) is identical to `printBundle` of the stored Bundle, THE Receiver_API SHALL treat the received Bundle as the previously accepted Bundle, SHALL skip the `kind`, expiry and hop-limit checks, SHALL NOT write to Node_Storage, and SHALL recover its Hop_Receipt as defined in Requirement 13 and respond with status 200 and a JSON body `{ "receipt": <Hop_Receipt>, "duplicate": true }`. This applies even when the Bundle's `expiresAt` has since passed, because only a new Bundle is subject to the expiry check.
6. THE Receiver_API SHALL define Bundle equality as identical `printBundle` output (canonical JSON with sorted keys, covering all fields including `hopCount`, `payload` and `signature`). No field is excluded from the comparison in this phase, because the Relay_Agent stores a received Bundle with every field unchanged (criterion 16) and the sender resends the Bundle exactly as it loaded it with `getBundle`. A future spec that forwards Bundles and changes `hopCount` per hop SHALL redefine this comparison.
7. IF `getBundle` returns a stored Bundle whose `printBundle` output differs from that of the received Bundle, THEN THE Receiver_API SHALL respond with status 409 and error code `message_id_conflict` in the Error_Envelope with `retryable` equal to `false`, SHALL NOT write to Node_Storage, SHALL NOT return a Hop_Receipt and SHALL NOT alter any stored message, incoming row or receipt. This applies to every difference, including a received `kind` of `"ACK"`, so the `kind` check of criterion 8 never applies to a stored `messageId`.
8. IF `getBundle` returns no Bundle (the `messageId` is new) and the Bundle's `kind` is `"ACK"`, THEN THE Receiver_API SHALL respond with status 422 and error code `unsupported_kind`, and SHALL NOT write to Node_Storage. Because an ACK Bundle is never accepted, no stored Bundle has `kind` `"ACK"`, and an ACK Bundle that reuses a stored `messageId` is answered by criterion 7.
9. IF the `messageId` is new and the Bundle's `expiresAt` is not greater than the current time in milliseconds, THEN THE Receiver_API SHALL respond with status 410 and error code `expired`, and SHALL NOT write to Node_Storage.
10. IF the `messageId` is new and the Bundle's `hopCount` is greater than or equal to its `hopLimit`, THEN THE Receiver_API SHALL respond with status 422 and error code `hop_limit_exceeded`, and SHALL NOT write to Node_Storage.
11. WHEN a Bundle with a new `messageId` has passed the checks in criteria 8 to 10, THE Receiver_API SHALL call `enqueueIncoming(bundle)` and wait for it to succeed before responding.
12. WHEN `enqueueIncoming` returns `{ duplicate: false }`, THE Receiver_API SHALL issue a Hop_Receipt as defined in Requirement 13 and respond with status 200 and a JSON body `{ "receipt": <Hop_Receipt>, "duplicate": false }`.
13. WHEN `enqueueIncoming` returns `{ duplicate: true }` after `getBundle` reported a new `messageId` (a concurrent request stored the Bundle between the two calls), THE Receiver_API SHALL call `getBundle(messageId)` again and re-run criteria 5 to 7 on the result: an identical stored Bundle yields the recovered Hop_Receipt with `duplicate` equal to `true`, a different stored Bundle yields `message_id_conflict`, and a `getBundle` error or an absent Bundle yields status 500 (`storage_error` or `internal_error`). The Receiver_API SHALL NOT re-apply the expiry or hop-limit checks on this path. In every case the Receiver_API SHALL NOT create a second message row, a second incoming queue row or a second stored receipt.
14. IF `enqueueIncoming` returns an error, THEN THE Receiver_API SHALL respond with status 500, error code `storage_error` and `retryable` equal to `true`, and SHALL NOT issue a Hop_Receipt.
15. THE Receiver_API SHALL NOT issue a Destination_Receipt in response to `POST /bundles`, even though an accepted Bundle always has a `destinationNodeId` equal to the Local_Node_Id.
16. THE Receiver_API SHALL store the received Bundle with every field unchanged, including `hopCount`.
17. THE Relay_Agent SHALL NOT forward a received Bundle to any Neighbor, because multi-hop forwarding is out of scope.

### Requirement 5: Sender loop

**User Story:** As a relay operator, I want queued bundles sent automatically with retries, so that messages leave the node whenever a neighbor becomes reachable.

#### Acceptance Criteria

1. WHEN the Sender_Loop runs a pass, THE Sender_Loop SHALL first retry the Settlement of every Unsettled_Entry and perform any recovery allowed by Requirement 12, then call `listPendingOutgoing`, and process only rows whose `nextAttemptAt` is less than or equal to the current time, in the order returned.
2. WHEN the Sender_Loop selects a row, THE Sender_Loop SHALL call `updateOutgoingState(messageId, { state: "in_flight" })` before the HTTP_Transport call, and SHALL skip the row when that call returns an error.
3. WHEN the Sender_Loop selects a row, THE Sender_Loop SHALL load the Bundle with `getBundle` and the Neighbor URL from the Neighbor_Registry using the row's `nextHopNodeId`.
4. WHEN the HTTP_Transport returns `{ ok: true }`, THE Sender_Loop SHALL perform the success Settlement in the order `appendDeliveryReceipt(receipt)`, `appendForwardingHistory({ messageId, forwardedToNodeId: nextHopNodeId, forwardTime: now })`, `updateOutgoingState(messageId, { state: "done" })`.
5. WHEN a send fails temporarily, THE Sender_Loop SHALL increment `attemptCount` at the time the failure is recorded, exactly once per failed send, and SHALL call `updateOutgoingState` with `state` `"pending"`, the incremented `attemptCount`, and `nextAttemptAt` equal to the current time at recording plus the Backoff_Delay computed from the incremented `attemptCount`.
6. WHEN a send fails permanently, THE Sender_Loop SHALL call `updateOutgoingState` with `state` `"failed"` and `attemptCount` incremented by 1.
7. IF a temporary failure raises `attemptCount` to Max_Attempts or more, THEN THE Sender_Loop SHALL call `updateOutgoingState` with `state` `"failed"` and the incremented `attemptCount` instead of `"pending"`, and SHALL NOT change `nextAttemptAt`.
8. IF the Bundle's `expiresAt` is not greater than the current time when the row is selected, THEN THE Sender_Loop SHALL call `updateOutgoingState` with `state` `"failed"`, SHALL leave `attemptCount` unchanged because no send was made, and SHALL NOT call the HTTP_Transport.
9. IF the row's `nextHopNodeId` is not in the Neighbor_Registry, THEN THE Sender_Loop SHALL call `updateOutgoingState` with `state` `"failed"`, SHALL leave `attemptCount` unchanged, and SHALL log the `messageId`.
10. IF `getBundle` returns no Bundle or a storage error for a selected row, THEN THE Sender_Loop SHALL record the event as a temporary failure under criteria 5 and 7 and log the `messageId` and error kind.
11. IF a Node_Storage call in a pass returns an error, THEN THE Sender_Loop SHALL log the error kind and continue with the next row, and a Settlement_Operation that returns an error SHALL remain `pending` in its Ledger_Entry under Requirement 12.
12. THE Sender_Loop SHALL run at most one pass at a time, SHALL process rows within a pass one at a time, and SHALL schedule the next pass Poll_Interval milliseconds after the previous pass finishes.
13. THE Sender_Loop SHALL mark a row `"done"` only after a valid Hop_Receipt is received and SHALL NOT mark a row `"done"` on connection establishment, on a 2xx status alone, or on any failure.
14. WHEN a row reaches state `"failed"`, THE Sender_Loop SHALL log the `messageId`, the Neighbor NodeId, the attempt count and the failure reason.
15. IF an unexpected exception occurs while processing a row after it was set to `"in_flight"`, THEN THE Sender_Loop SHALL record the event as a temporary failure with reason `internal_error` under criteria 5 and 7.
16. WHEN the HTTP_Transport returns `aborted_by_shutdown` for a row, THE Sender_Loop SHALL NOT increment `attemptCount`, SHALL NOT compute a Backoff_Delay, SHALL NOT create a Ledger_Entry, SHALL NOT count a failure and SHALL log only the `messageId`, then SHALL start no further row in that pass.
17. WHEN the HTTP_Transport returns `aborted_by_shutdown` for a row, THE Sender_Loop SHALL make one best-effort targeted restore with `updateOutgoingState(messageId, { state: "pending" })`, leaving `attemptCount` and `nextAttemptAt` unchanged. IF that call fails or is skipped, THEN THE Sender_Loop SHALL leave the row `"in_flight"`, and the row SHALL be restored by the shutdown recovery step of Requirement 14 when no Protected_Entry exists, or otherwise by the next startup under Requirement 16.
18. WHEN the HTTP_Transport returns `{ ok: true }` with a valid Hop_Receipt, THE Sender_Loop SHALL settle it as a success under criterion 4 even if a Shutdown_Signal fired after the complete response arrived.
19. THE Sender_Loop SHALL start its first pass only after Fastify is listening, SHALL accept a `markRecoveryDeferred` call from startup recovery, and WHILE Recovery_Deferred is set and the Outcome_Ledger holds no Unsettled_Entry, SHALL call Guarded_Recovery after the Settlement retry and before processing new rows. WHEN that call succeeds, THE Sender_Loop SHALL clear Recovery_Deferred and MAY send the rows that became `"pending"` in the same pass. WHEN that call does not run or fails, THE Sender_Loop SHALL keep Recovery_Deferred, log the reason and send no `in_flight` row.

#### Backoff worked example

With `backoffBaseMs` 1000, a factor of 2, `backoffMaxMs` 60000 and `maxAttempts` 8, and `t1`, `t2` the times at which the first and second failures are recorded:

| Failure number | `attemptCount` before | `attemptCount` after | Backoff_Delay | Resulting row |
|---|---|---|---|---|
| 1 | 0 | 1 | 1000 ms | `pending`, `nextAttemptAt` = `t1 + 1000` |
| 2 | 1 | 2 | 2000 ms | `pending`, `nextAttemptAt` = `t2 + 2000` |
| 3 | 2 | 3 | 4000 ms | `pending` |
| 4 to 6 | 3 to 5 | 4 to 6 | 8000, 16000, 32000 ms | `pending` |
| 7 | 6 | 7 | 60000 ms (64000 limited to `backoffMaxMs`) | `pending` |
| 8 | 7 | 8 | none | `failed` (8 ≥ Max_Attempts), `nextAttemptAt` unchanged |

A row therefore makes at most 8 send attempts. A row that fails permanently at any attempt goes to `failed` with the incremented `attemptCount` and no further attempts.

### Requirement 6: Restart recovery

**User Story:** As a relay operator, I want queued and interrupted sends to survive a restart, so that no message is lost when the process stops.

#### Acceptance Criteria

1. WHEN the Relay_Agent starts, THE Relay_Agent SHALL run startup recovery under Requirement 16 before the first Sender_Loop pass, which calls `recoverInFlight` only when no Protected_Entry remains, and log the number of recovered rows. No Sender_Operation exists at that time because the Sender_Loop has not started.
2. WHEN the Relay_Agent restarts with the same database path, THE Relay_Agent SHALL send every row that was `"pending"`, and every `"in_flight"` row that has no valid matching Hop_Receipt (an unprotected row), before the stop, subject to expiry and Max_Attempts. THE Relay_Agent SHALL NOT send an `"in_flight"` row that has a valid matching Hop_Receipt (a Protected_Entry).
3. WHEN a Bundle was sent and the Neighbor stored it but the process stopped before the Hop_Receipt was persisted on the sender, THE Sender_Loop SHALL resend the Bundle after restart, and THE receiving Relay_Agent SHALL report `duplicate` equal to `true` with a Hop_Receipt and keep a single stored copy. WHEN the process stopped after the Hop_Receipt was persisted but before the remaining Settlement_Operations completed, THE Relay_Agent SHALL complete the Settlement after restart under Requirement 16 and SHALL NOT resend the Bundle.
4. IF `recoverInFlight` returns an error at startup, THEN THE Relay_Agent SHALL close Node_Storage, exit with code 1 and print the error kind.

### Requirement 7: Status endpoint

**User Story:** As an operator, I want to inspect an agent's queues and neighbors, so that I can confirm what has been stored, sent or failed, including after a restart.

#### Acceptance Criteria

1. WHEN a client sends `GET /status`, THE Receiver_API SHALL respond with status 200 and a JSON body containing `nodeId` equal to the Local_Node_Id, the configured Neighbors (NodeId and URL), and `queues`.
2. THE Receiver_API SHALL derive the outgoing queue data in `GET /status` from one call to `listOutgoing()` (Requirement 15), and SHALL report in `queues.outgoing` the counts `pending`, `in_flight`, `done` and `failed`, each equal to the number of returned rows in that state.
3. THE Receiver_API SHALL report in `queues.incoming.pending` the number of rows returned by `listPendingIncoming`.
4. THE Receiver_API SHALL include in `GET /status`, under `queues.outgoing.rows`, every row returned by `listOutgoing()` with the fields `messageId`, `nextHopNodeId`, `state`, `attemptCount` and `nextAttemptAt`, and for each included `messageId` the receipts returned by `getDeliveryReceipts`.
5. WHEN the Relay_Agent restarts with the same database path, THE Receiver_API SHALL report the same outgoing counts and rows in `GET /status` as before the stop, apart from rows changed by recovery or sending, because the status derives from Node_Storage and not from process memory.
6. THE Receiver_API SHALL NOT use the Outcome_Ledger as a source for `GET /status`.
7. THE Receiver_API SHALL label every receipt in the `GET /status` response with its `receiptType`, and SHALL NOT use the words "delivered" or "delivery" for a Hop_Receipt in any field name.
8. IF a Node_Storage read for `GET /status` fails, THEN THE Receiver_API SHALL respond with status 500, error code `storage_error` and `retryable` equal to `true`.
9. THE Receiver_API SHALL NOT include private key material in any response.
10. THE Relay_Agent SHALL leave every incoming row in state `pending` and SHALL NOT call `markIncomingDone` in this spec, because no component in this spec consumes incoming Bundles. A future spec that adds a local consumer will own the transition of incoming rows to `done`.

### Requirement 8: Hop receipt versus end-to-end delivery

**User Story:** As a developer, I want the distinction between hop receipt and final delivery kept explicit, so that no code or report claims a message reached its destination when it only reached a neighbor.

#### Acceptance Criteria

1. THE Relay_Agent SHALL set `receiptType` to `"hop"` on every receipt it issues.
2. THE Relay_Agent SHALL treat a sender row in state `"done"` as meaning "stored by the next hop" and no more.
3. IF a response to `POST /bundles` carries a `receiptType` of `"destination"`, THEN THE HTTP_Transport SHALL return `invalid_receipt` per Requirement 3.7.
4. THE Relay_Agent documentation SHALL state that `done` means hop-level receipt, that no Destination_Receipt is produced in this phase, and that multi-hop forwarding is not implemented.

### Requirement 9: Request handling and error contract

**User Story:** As a relay operator, I want malformed or oversized requests rejected safely and every error returned in one JSON shape, so that a sender can classify failures without guessing.

#### Acceptance Criteria

1. THE Receiver_API SHALL return every non-2xx response from `POST /bundles`, `POST /messages` and `GET /status` as an Error_Envelope with `Content-Type: application/json`, including errors generated by Fastify itself.
2. THE Receiver_API SHALL install a Fastify error handler and a not-found handler that produce the Error_Envelope, with these mappings: invalid JSON body to status 400 and `invalid_json`; unsupported content type to status 415 and `unsupported_media_type`; body over 1048576 bytes to status 413 and `payload_too_large`; unknown route or method to status 404 and `not_found`; any other Fastify validation error to status 400 and `invalid_request`; any other unhandled error to status 500 and `internal_error`.
3. THE Receiver_API SHALL set `retryable` to `true` for status 500 responses with code `storage_error` or `internal_error` and to `false` for every 4xx response.
4. THE Receiver_API SHALL set `message` to a short text that contains no Bundle `payload` content, no stack trace and no key material.
5. IF an unhandled error occurs in a route handler, THEN THE Receiver_API SHALL log the error without logging the Bundle payload.
6. THE Relay_Agent SHALL NOT log Bundle `payload` contents at any log level.

### Requirement 10: Two-node direct delivery test

**User Story:** As a developer, I want automated tests that run real agents against real SQLite files, so that direct delivery behavior is verified end to end between two nodes.

#### Acceptance Criteria

1. THE test suite SHALL start two Relay_Agent instances in one Vitest process, each with its own generated key file (`generateIdentity` and `saveIdentity`), its own temporary SQLite file and an ephemeral port, and each configured with the other as a Neighbor.
2. WHEN a message is created on node A for node B and node B is running, THE test suite SHALL verify through the public `Storage` API that A has a hop receipt issued by B (`getDeliveryReceipts`), that A's `GET /status` reports the row as `done` and `queues.outgoing.done` equal to 1, that B's `listPendingIncoming` returns exactly one row, and that B's `getBundle` result equals the Bundle created on A.
3. WHEN node B is stopped while a message is created on A, THE test suite SHALL verify that A's row stays `pending` with an increasing `attemptCount`, and WHEN B is started again THE test suite SHALL verify that the row reaches `done`.
4. WHEN the same Bundle is posted twice to `POST /bundles` on B, THE test suite SHALL verify that both responses are 200, the second reports `duplicate` equal to `true`, both carry the same Hop_Receipt, and B holds one incoming row and one stored receipt.
5. WHEN A is stopped and reopened on the same database file while its row is `in_flight` and no valid matching Hop_Receipt is stored for it, THE test suite SHALL verify that the row is sent after restart.
6. WHEN B responds with an HTTP 4xx status other than 408 and 429, THE test suite SHALL verify that A's row becomes `failed` without further attempts, and WHEN B responds with 408, 429 or 503 THE test suite SHALL verify that A's row returns to `pending`.
7. WHEN B does not respond within the Send_Timeout, THE test suite SHALL verify that the HTTP_Transport returns a `temporary` failure with reason `timeout` and A's row returns to `pending`.
8. THE test suite SHALL cover each `POST /bundles` rejection in Requirement 4 (invalid body, wrong destination, `ACK` kind with a new `messageId`, expired, hop limit exceeded, `message_id_conflict`) and each `POST /messages` rejection in Requirement 2 (invalid body, non-neighbor destination), and SHALL verify that each non-2xx response is a valid Error_Envelope, including a malformed JSON body (400), an oversized body (413) and an unknown route (404).
9. WHEN a stub Neighbor answers a send with a receipt that has a wrong `messageId`, a wrong `issuingNodeId`, or `receiptType` equal to `"destination"`, THE test suite SHALL verify that the HTTP_Transport returns `invalid_receipt` and the row is never marked `done`.
10. WHEN a Storage test double makes `appendForwardingHistory` or the final `updateOutgoingState` return an error once after a valid Hop_Receipt, THE test suite SHALL verify that the row reaches `done` within Max_Settlement_Passes passes without a second HTTP send, that each Settlement_Operation status in the Ledger_Entry changes independently, and that already completed operations are not repeated as new rows.
11. WHEN the receiver stored a Bundle but `appendDeliveryReceipt` failed once, THE test suite SHALL verify that the first response is a 500 `storage_error`, and that the retried `POST /bundles` returns 200 with `duplicate` equal to `true` and a valid Hop_Receipt.
12. THE test suite SHALL verify that the Sender_Loop computes the Backoff_Delay values in the worked example of Requirement 5 using an injected clock.
13. THE test suite SHALL verify with recording fakes that SIGINT-equivalent shutdown (calling the agent's stop function) performs the calls in the order stop scheduling, close Fastify, drain, final settlement and Guarded_Recovery, `Storage.close()`; that `Storage.close()` is never called while a Sender_Operation is active; that the timeout passed to the drain derives from the Shutdown_Coordinator's `shutdownTimeoutMs` budget; that the exit code is 0 for a clean stop and 2 for a forced abort or an unsettled entry; and that a row left `in_flight` is either an unprotected row that the next start's Guarded_Recovery resets or a Protected_Entry that the next start reconstructs.
14. FOR ALL valid Bundles with `destinationNodeId` equal to the receiver's NodeId and a non-expired `expiresAt`, posted to `POST /bundles` any number of times from 1 to 5, with the clock optionally advanced past `expiresAt` after the first post, THE Relay_Agent SHALL keep exactly one `messages` row and one `incoming_queue` row for that `messageId`, exactly one Hop_Receipt per Receipt_Key, and SHALL answer every post with status 200 and the same Hop_Receipt (idempotence property, observed through `listPendingIncoming` and `getDeliveryReceipts`).
15. FOR ALL valid `POST /messages` bodies, the Bundle stored by `getBundle` SHALL pass `validateBundle` and SHALL equal the Bundle sent by the HTTP_Transport to the Neighbor (round-trip property).
16. THE test suite SHALL include exactly one smoke run of the two-node scenario and no browser-based tests, per the workspace rule `scope-24h`.
17. WHEN a valid Bundle whose `destinationNodeId` differs from the receiver's NodeId is posted to `POST /bundles`, THE test suite SHALL verify status 422, error code `not_destination`, no `messages` row, no incoming row and no receipt on the receiver.
18. WHEN a Settlement fails until Max_Settlement_Passes is reached for an unprotected entry (Receipt_Persistence still `pending` and a clean Receipt_Probe), THE test suite SHALL verify that no HTTP send occurs for that `messageId` while its Ledger_Entry is an Unsettled_Entry, that `recoverInFlight` is called only when no Sender_Operation is active and no Protected_Entry exists, that the Ledger_Entry is retired only after Safe_Recovery, and that the Bundle is then resent and the receiver reports `duplicate` equal to `true`.
19. WHEN A is stopped and restarted on the same database file, THE test suite SHALL verify that `GET /status` on A reports the same `done` and `failed` counts as before the stop.
20. THE test suite SHALL verify that each Settlement retry runs before the first new outgoing row of the same pass is processed.
21. WHEN a Bundle was accepted by the receiver and its `expiresAt` then passes (injected clock) and the same Bundle is posted again, THE test suite SHALL verify status 200, `duplicate` equal to `true`, the originally stored Hop_Receipt, and no new message row, incoming row or receipt.
22. WHEN a Bundle with a `messageId` already stored on the receiver but with different content (different `payload`, and separately a different `hopCount`, `priority` or `kind` `"ACK"`) is posted, THE test suite SHALL verify status 409, error code `message_id_conflict`, a valid Error_Envelope, no Hop_Receipt in the response, and an unchanged stored Bundle, incoming row count and receipt set on the receiver.
23. WHEN a valid Bundle with `hopCount` equal to `hopLimit` (which a new Bundle would fail with `hop_limit_exceeded`) is already stored on the receiver through `enqueueIncoming` called directly on Node_Storage, with its Hop_Receipt stored or absent, and the same Bundle is posted to `POST /bundles`, THE test suite SHALL verify status 200, `duplicate` equal to `true` and a stored Hop_Receipt, and SHALL verify that the same Bundle with a new `messageId` is rejected with `hop_limit_exceeded`.
24. WHEN a Storage test double makes `enqueueIncoming` return `{ duplicate: true }` after `getBundle` returned no Bundle, THE test suite SHALL verify that the Receiver_API re-reads the stored Bundle and answers 200 with `duplicate` equal to `true` for an identical Bundle and 409 `message_id_conflict` for a different Bundle.
25. WHEN the Outcome_Ledger holds a permanent-failure entry whose State_Update keeps failing until Safe_Recovery resets the row to `"pending"`, THE test suite SHALL verify that the Bundle is sent again, and that a receiver which had stored it answers `duplicate` equal to `true` with the stored Hop_Receipt and keeps one message row.
26. WHEN a success entry's Receipt_Persistence completed and a Storage test double keeps failing History_Persistence or State_Update for more than Max_Settlement_Passes passes, THE test suite SHALL verify that `recoverInFlight` is never called, that the entry is never retired, that the HTTP_Transport receives no request for that `messageId`, that each further failed pass is logged at error level, and that the row reaches `done` on the first pass in which the writes succeed.
27. WHEN one Protected_Entry and one unprotected entry are stuck, THE test suite SHALL verify that `recoverInFlight` is not called until the Protected_Entry settles.
28. WHEN the process restarts with a stored Hop_Receipt from the row's `nextHopNodeId` while the forwarding history and the `done` state were not written (real temp-file SQLite, `stop()` and `createApp()` cycle or a killed child process, with a Storage wrapper that fails chosen writes), THE test suite SHALL verify that startup reconstructs a Protected_Entry from `listOutgoing` and `getDeliveryReceipts`, that `recoverInFlight` is not called while Settlement fails, that the stub Neighbor receives zero requests for that `messageId`, and that the row ends `done` with exactly one forwarding history row and the stored receipt unchanged. THE test suite SHALL cover the crash points after Receipt_Persistence and after History_Persistence.
29. WHEN an `in_flight` row has no receipt, a receipt issued by a node other than its `nextHopNodeId`, a receipt with `receiptType` `"destination"`, or a receipt that fails `validateDeliveryReceipt`, THE test suite SHALL verify that startup treats the row as unprotected, resets it with `recoverInFlight` once no Protected_Entry remains, and resends it.
30. WHEN startup finds one Protected_Entry and one unprotected `in_flight` row and State_Update keeps failing, THE test suite SHALL verify that `recoverInFlight` is skipped, both rows stay `in_flight`, startup succeeds with Recovery_Deferred set, the first pass retries Settlement and sends nothing, and after Settlement succeeds the same pass recovers the unprotected row and sends it once.
31. WHEN `listOutgoing` fails at startup, or `getDeliveryReceipts` fails for one row, THE test suite SHALL verify exit code 1, a `recoverInFlight` call count of 0, a closed Node_Storage and no HTTP request. THE test suite SHALL also verify the startup call order `listOutgoing`, `getDeliveryReceipts`, reconstruction, Settlement retry, `recoverInFlight` (only when no Protected_Entry remains), `listen`, Sender_Loop start.
32. WHEN `listen` fails (port in use), THE test suite SHALL verify that no Sender_Loop pass ran, no HTTP request was sent, Fastify was closed before Node_Storage, and the exit code is 1, and SHALL verify that the Sender_Loop starts only after `listen` resolved.
33. WHEN shutdown occurs while a Protected_Entry cannot settle, THE test suite SHALL verify a `recoverInFlight` call count of 0, exit code 2, the row left `in_flight`, and that the following restart reconstructs and settles it without a transport call.
34. WHEN a stub Neighbor answers with 301, 302, 303, 307 and 308 and a `Location` header that points at a second stub server, THE test suite SHALL verify a `permanent` failure `http_<status>`, a `failed` row and zero requests at the second stub, and SHALL cover every 3xx status in a table-driven `classify` test, including the extraction of an Error_Envelope `code` from a parseable body.
35. WHEN the Shutdown_Signal fires while a stub Neighbor holds the response, THE test suite SHALL verify that the row ends `pending` with unchanged `attemptCount` and `nextAttemptAt`, no Ledger_Entry exists and no failure is logged. WHEN the targeted restore fails, THE test suite SHALL verify that the row stays `in_flight` and is restored by the final step or by the next start. WHEN a complete valid receipt arrives before the abort takes effect, THE test suite SHALL verify that the row reaches `done`. THE test suite SHALL verify that a normal timeout and a connection refusal still yield `timeout` and `connection_error`, and that the generic caller signal still yields `aborted`.
36. FOR ALL combinations of first-recorded abort cause (none, timeout, caller, shutdown) and response state (not received, complete, interrupted mid-body), THE pure transport outcome resolver SHALL return the settled complete response when one exists, `aborted_by_shutdown` only when the first cause was the shutdown, and `timeout`, `aborted` or `connection_error` otherwise (property test).
37. FOR ALL sets of `in_flight` rows, crash points in the success Settlement sequence and sets of stored receipts (valid, wrong issuer, wrong type, wrong `messageId`, failing validation), a restart with an empty Outcome_Ledger SHALL reconstruct a Protected_Entry for exactly the rows that have a valid receipt from their `nextHopNodeId`, make no HTTP_Transport call for them, never reset them to `pending` and drive each to `done` with exactly one forwarding history row once the writes succeed. A failing `listOutgoing` or `getDeliveryReceipts` SHALL prevent every `recoverInFlight` call and fail startup with exit code 1 (crash-restart property, with failure injection on `appendForwardingHistory`, `updateOutgoingState`, `listOutgoing`, `getDeliveryReceipts` and `recoverInFlight`).
38. FOR ALL schedules of failures injected into History_Persistence, State_Update, `listOutgoing`, `recoverInFlight` and `getDeliveryReceipts` over any number of passes, a Protected_Entry SHALL be retained until all its operations complete, SHALL cause no `recoverInFlight` call and no HTTP_Transport call for its `messageId`, and its row SHALL be written `"done"` on the first pass in which the remaining operations succeed (property test).

### Requirement 11: Dependencies and documentation

**User Story:** As a maintainer, I want new dependencies and run instructions recorded, so that the setup is reproducible and reviewable.

#### Acceptance Criteria

1. THE Relay_Agent package SHALL add `fastify` as a dependency and `tsx` as a dev dependency, and the design document SHALL state why each is needed.
2. THE Relay_Agent SHALL use the Node.js built-in `fetch` and `AbortController` for the HTTP_Transport, with no additional HTTP client dependency.
3. THE Relay_Agent SHALL import from `@relaymesh/core` only and SHALL NOT import from `packages/relaymesh-core/src` paths or from any frontend module.
4. THE Relay_Agent SHALL keep storage calls, transport code, route handlers and configuration parsing in separate modules.
5. THE Relay_Agent documentation SHALL describe the configuration options, the API routes with example JSON, the Error_Envelope, how to start two agents locally, and the at-least-once delivery semantics.
6. THE spec implementation SHALL change `packages/relaymesh-core` only by the additive `Storage.listOutgoing()` method, its tests and its public-API check defined in Requirement 15, and SHALL leave every other file and behavior of `packages/relaymesh-core` unchanged.

### Requirement 12: Sender outcome persistence and recovery

**User Story:** As a relay operator, I want a send result to be recorded reliably even when a storage write fails, so that no outgoing row stays `in_flight` indefinitely and a retry is harmless.

#### Acceptance Criteria

1. THE Relay_Agent SHALL treat the Settlement_Operations as separate, non-atomic calls, because the Core_Library offers no transaction spanning `appendDeliveryReceipt`, `appendForwardingHistory` and `updateOutgoingState`.
2. WHEN a send produces an outcome, THE Sender_Loop SHALL create a Ledger_Entry before the first Settlement_Operation call, store in it the Hop_Receipt (success) or the failure patch (failure) computed once, and set each of its Settlement_Operations to `pending`. A success entry has Receipt_Persistence, History_Persistence and State_Update. A failure entry has State_Update only.
3. THE Sender_Loop SHALL track the status (`completed` or `pending`) of each Settlement_Operation of a Ledger_Entry independently, SHALL set an operation to `completed` only when its Node_Storage call returns success, and SHALL retire the Ledger_Entry when all its operations are `completed`.
4. THE Sender_Loop SHALL execute the Settlement_Operations of a success entry in the order Receipt_Persistence, History_Persistence, State_Update, SHALL NOT start an operation while an earlier operation of the same entry is `pending`, and SHALL resume at the first `pending` operation on each retry, so that a row is never `"done"` without a stored Hop_Receipt.
5. THE Relay_Agent SHALL keep every Settlement_Operation idempotent: Receipt_Persistence and History_Persistence are repeatable because `INSERT OR IGNORE` on the unique keys keeps the first row and reports success on a repeated key, and State_Update is repeatable because `updateOutgoingState` overwrites the row with the values stored in the Ledger_Entry. The Sender_Loop SHALL compute the failure patch (including the incremented `attemptCount` and `nextAttemptAt`) once at entry creation and SHALL reuse the stored values on every retry, so that a retry never increments `attemptCount` again.
6. WHEN a Sender_Loop pass starts, THE Sender_Loop SHALL retry the pending Settlement_Operations of every Unsettled_Entry before it calls `listPendingOutgoing` and before it processes any new outgoing row.
7. WHILE a Ledger_Entry exists for a `messageId` and has at least one Settlement_Operation in status `pending`, THE Sender_Loop SHALL NOT call the HTTP_Transport for that `messageId`, so that a Bundle is never resent while a valid Hop_Receipt awaits local Settlement.
8. IF an unprotected Unsettled_Entry has remained unsettled for Max_Settlement_Passes consecutive passes, THEN THE Sender_Loop SHALL attempt recovery in the same pass after the retry in criterion 6, subject to criterion 11 and to the Receipt_Probe of criterion 17.
9. WHEN Guarded_Recovery called `recoverInFlight` successfully, THE Sender_Loop SHALL call `listOutgoing` and SHALL retire each unprotected Ledger_Entry that meets the Safe_Recovery condition, logging its `messageId`. THE Sender_Loop SHALL NOT discard a Ledger_Entry by any other means while it is an Unsettled_Entry, except by Settlement completing, by `listOutgoing` showing the entry's intended final state, or by process exit. THE Sender_Loop SHALL NOT retire a Protected_Entry by Safe_Recovery under any circumstance.
10. WHEN an unprotected Ledger_Entry holding a Hop_Receipt that was not persisted is retired by Safe_Recovery, THE Sender_Loop SHALL treat the row, now `"pending"`, as an ordinary row and MAY resend the Bundle, and THE receiving Relay_Agent SHALL answer with `duplicate` equal to `true` and a Hop_Receipt, so that the resend changes no stored receiver data. THE Sender_Loop SHALL NOT resend the Bundle of a Protected_Entry while the entry exists.
11. THE Relay_Agent SHALL call `recoverInFlight` only through Guarded_Recovery, and Guarded_Recovery SHALL call it only WHEN no Protected_Entry exists (after a scan of Node_Storage under Requirement 16 criterion 3) and no Sender_Operation is active. Because `recoverInFlight` resets ALL `in_flight` rows, including the rows of every Unsettled_Entry, a single Protected_Entry SHALL block every call, whether at startup, in a Sender_Loop pass or at shutdown.
12. THE Outcome_Ledger SHALL remain in memory only. WHEN the Relay_Agent process stops, THE Relay_Agent SHALL discard the Outcome_Ledger, and at the next start the Recovery_Module SHALL reconstruct Protected_Entries from Node_Storage under Requirement 16, so that a persisted Hop_Receipt survives the loss of the ledger. Receiver duplicate handling SHALL keep a resend of an unprotected row harmless.
13. WHILE Node_Storage rejects writes, THE Relay_Agent SHALL keep retrying under criteria 6 to 11 on every pass and SHALL log each failed pass at error level, and a Protected_Entry SHALL stay retained with its row `"in_flight"`, because no in-process action can write the row state in that condition. WHEN a Protected_Entry has been unsettled for Max_Settlement_Passes or more passes, THE Sender_Loop SHALL only log each further failed pass at error level and SHALL NOT call `recoverInFlight`, retire the entry or resend the Bundle.
14. WHILE Recovery_Deferred is not set, THE Sender_Loop SHALL NOT leave a row in `"in_flight"` that has neither a Ledger_Entry nor an active HTTP_Transport call, so that every `in_flight` row belongs to an Unsettled_Entry or to an active Sender_Operation. WHILE Recovery_Deferred is set, `in_flight` rows without a Ledger_Entry MAY exist, and they SHALL be neither sent nor reset until Guarded_Recovery succeeds.
15. IF a Ledger_Entry for a permanent failure (including a temporary failure that reached Max_Attempts) remains an Unsettled_Entry because its State_Update cannot be persisted, and Safe_Recovery then resets the row to `"pending"`, THEN THE Sender_Loop SHALL treat the row as an ordinary pending row and MAY send the Bundle again. This is an intentional at-least-once recovery trade-off: durable message preservation takes precedence over preserving an unpersisted failure classification, and the failure classification is lost with the retired Ledger_Entry.
16. WHEN a Bundle is sent again under criterion 15 and the receiver had stored it during the first send, THE receiving Relay_Agent SHALL answer with `duplicate` equal to `true` and the stored Hop_Receipt under Requirement 4 and Requirement 13, and SHALL create no second message row, incoming row or receipt.
17. WHEN the Receipt_Persistence of a success Ledger_Entry completes, THE Sender_Loop SHALL treat the entry as a Protected_Entry. THE Sender_Loop SHALL keep it permanently protected until its remaining Settlement_Operations complete: retry them on every pass without an upper bound, SHALL NOT call the HTTP_Transport for its `messageId`, and SHALL write the row `"done"` on the first pass in which the remaining operations succeed.
18. IF `recoverInFlight`, `listOutgoing` or the scan of Node_Storage returns an error during recovery, THEN THE Sender_Loop SHALL keep all Ledger_Entries, log the error kind, send nothing for the affected rows and repeat criteria 6 to 11 on the next pass.
19. WHEN a success Ledger_Entry has Receipt_Persistence `pending` and its row is `"in_flight"`, THE Sender_Loop SHALL run a Receipt_Probe before retiring the entry or calling `recoverInFlight` for it. IF the Receipt_Probe returns a storage error or finds a valid Hop_Receipt issued by the row's `nextHopNodeId`, THEN THE Sender_Loop SHALL treat the entry as protected for that pass: retain it, not call `recoverInFlight`, not resend and retry Settlement on the next pass. A Receipt_Persistence call that returned an error although the write took effect SHALL become `completed` on the next retry, because the storage layer ignores a repeated Receipt_Key.

### Requirement 13: Hop receipt issuance and idempotency

**User Story:** As a sender, I want a repeated send of a stored bundle to still get a valid hop receipt, so that a receiver-side failure between storing the bundle and persisting the receipt cannot block delivery.

#### Acceptance Criteria

1. THE Relay_Agent SHALL identify a receipt by its Receipt_Key, and the Relay_Agent SHALL issue at most one Hop_Receipt per `messageId`, with `issuingNodeId` equal to the Local_Node_Id.
2. THE Relay_Agent SHALL rely on the `UNIQUE (message_id, receipt_type, issuing_node_id)` constraint and `INSERT OR IGNORE` in the Core_Library for the guarantee that a repeated `appendDeliveryReceipt` creates no second row and keeps the first `receiptTime`.
3. THE Relay_Agent SHALL NOT use the result of `appendDeliveryReceipt` to decide whether a row was inserted, because the Core_Library does not report it.
4. WHEN `enqueueIncoming` returns `duplicate` equal to `false`, or the Receiver_API has matched the received Bundle to an identical stored Bundle under Requirement 4, THE Receiver_API SHALL call `getDeliveryReceipts(messageId)` and, if a receipt with `receiptType` `"hop"` and `issuingNodeId` equal to the Local_Node_Id exists, use that stored receipt in the response.
5. WHEN `enqueueIncoming` succeeds and no stored Hop_Receipt from the Local_Node_Id exists for the `messageId`, THE Receiver_API SHALL build a Hop_Receipt with `receiptTime` equal to the current time in milliseconds, call `appendDeliveryReceipt`, re-read it with `getDeliveryReceipts`, and respond with the re-read receipt.
6. IF `appendDeliveryReceipt` or `getDeliveryReceipts` returns an error, THEN THE Receiver_API SHALL respond with status 500, error code `storage_error` and `retryable` equal to `true`, and SHALL NOT respond with a receipt that is not stored.
7. WHEN a sender repeats a Bundle that the receiver stored without persisting its receipt, THE Receiver_API SHALL respond with status 200, `duplicate` equal to `true` and a stored Hop_Receipt, and the first response in that situation SHALL have been a retryable 500.
8. THE Sender_Loop SHALL accept a Hop_Receipt only when its `issuingNodeId` equals the row's `nextHopNodeId`, so that the Receipt_Key stored on the sender cannot be set by a third party.
9. WHEN the sender persists a Hop_Receipt for a `messageId` that already has a receipt with the same Receipt_Key, THE Sender_Loop SHALL treat the call as a success and SHALL NOT take any further action to remove or rewrite the stored receipt.
10. THE Relay_Agent SHALL treat the `duplicate` flag in a response as informational only, and SHALL use the validated Hop_Receipt, not `duplicate`, to decide that a send succeeded.
11. WHEN a received Bundle is identical (Requirement 4, criteria 5 and 6) to a stored Bundle whose `expiresAt` has passed or whose `hopCount` would now fail the hop-limit check, THE Receiver_API SHALL still recover or issue the Hop_Receipt under criteria 4 and 5 and respond with status 200 and `duplicate` equal to `true`, because the expiry and hop-limit checks apply only to a new `messageId`.
12. IF a received Bundle reuses the `messageId` of a stored Bundle with different content, THEN THE Receiver_API SHALL respond with `message_id_conflict` under Requirement 4, criterion 7, and SHALL NOT call `appendDeliveryReceipt` or return any Hop_Receipt, so that a Hop_Receipt always refers to the Bundle the receiver actually stored.
13. THE Receiver_API SHALL NOT create a second message row, a second incoming queue row or a second stored receipt on any path of Requirement 4, including the concurrent path of criterion 13.

### Requirement 14: Graceful shutdown

**User Story:** As a relay operator, I want the agent to stop in a defined order, so that no queue row is left in a state the next start cannot recover and storage is never closed under active work.

#### Acceptance Criteria

1. WHEN the Relay_Agent receives SIGINT or SIGTERM, THE Shutdown_Coordinator SHALL set a shutting-down flag and stop the Sender_Loop scheduling, so that the Sender_Loop schedules no further passes and starts no further rows.
2. WHEN the scheduling is stopped, THE Shutdown_Coordinator SHALL close Fastify to stop accepting new connections and wait for active Fastify requests, and SHALL then wait for the active Sender_Loop row, including its Settlement in progress, for at most Shutdown_Timeout milliseconds in total. The Shutdown_Coordinator SHALL own the Shutdown_Timeout and SHALL pass only the remaining time to the Sender_Loop, which owns no shutdown timer.
3. IF the active Sender_Loop row has not finished when the Shutdown_Timeout elapses, THEN THE Sender_Loop SHALL fire the Shutdown_Signal to abort the active HTTP_Transport call, and the aborted send SHALL follow Requirement 5 criteria 16 and 17: it SHALL NOT increment `attemptCount`, record a failure or create a Ledger_Entry. A Settlement already in progress consists of synchronous Node_Storage calls and SHALL NOT be interrupted. WHEN a complete valid response arrived before the abort took effect, THE Sender_Loop SHALL settle it as a success.
4. WHEN all Sender_Operations have ended, THE Shutdown_Coordinator SHALL run the final step: retry the pending Settlement_Operations of every Unsettled_Entry once, then call Guarded_Recovery without waiting for Max_Settlement_Passes (a successful `recoverInFlight` returns every remaining `in_flight` row to `pending` with `attemptCount` and `nextAttemptAt` unchanged), then confirm with `listOutgoing` and retire each unprotected Ledger_Entry that meets the Safe_Recovery condition. WHILE a Protected_Entry remains unsettled after the final retry, THE Shutdown_Coordinator SHALL NOT call `recoverInFlight` and SHALL NOT recover any Protected_Entry into `pending`, and THE Relay_Agent MAY leave its row, and any unprotected `in_flight` row, `"in_flight"` when Node_Storage closes, because the next startup reconstructs the Protected_Entry from the persisted Hop_Receipt under Requirement 16. Because Guarded_Recovery runs only after all Sender_Operations have ended, it satisfies Requirement 12.11.
5. THE Shutdown_Coordinator SHALL execute these steps in exactly this order: (1) stop the Sender_Loop scheduling, (2) close Fastify, (3) drain or abort active sender work, (4) final Settlement retry and Guarded_Recovery, (5) call `close()` on Node_Storage.
6. THE Relay_Agent SHALL NOT call `close()` on Node_Storage while a Fastify request handler or a Sender_Operation is still running.
7. WHEN shutdown completes with no recorded cause, THE Relay_Agent SHALL exit with code 0.
8. IF the Shutdown_Timeout forces an abort, or the final step returns a storage error (including a failed `listOutgoing` or Receipt_Probe scan, in which case Guarded_Recovery SHALL NOT call `recoverInFlight`), or a Ledger_Entry, including any Protected_Entry, is still an Unsettled_Entry after the final step, THEN THE Relay_Agent SHALL still call `close()` on Node_Storage, log the cause, and exit with code 2.
9. IF a second SIGINT or SIGTERM arrives during shutdown, THEN THE Relay_Agent SHALL exit immediately with code 2 without further cleanup, and the next start SHALL recover the state under Requirement 16.
10. THE Relay_Agent SHALL expose a stop function that performs the same sequence so that tests can shut an agent down without sending a signal.

### Requirement 15: Additive S1 storage API `listOutgoing`

**User Story:** As a relay operator, I want the storage layer to list outgoing queue rows in every state, so that `GET /status` is derived from persistent data and stays correct after a restart.

This is the single permitted change to `packages/relaymesh-core` in this spec. It is an exception to the rule that the spec is limited to `nodes/relay-agent`. The change is additive only.

#### Acceptance Criteria

1. THE Core_Library SHALL add the method `listOutgoing(): StorageResult<OutgoingQueueRow[]>` to the `Storage` interface in `storage/types.ts` and implement it in `storage/bundle-ops.ts` next to `listPendingOutgoing`, following the existing `StorageResult` convention: success as `{ ok: true, value }`, failure as `{ ok: false, error }` with a `StorageError` mapped by `mapSqliteError`, and no thrown exception.
2. THE `listOutgoing` method SHALL return every row of the `outgoing_queue` table of the open Node_Database, in all four states: `pending`, `in_flight`, `done` and `failed`.
3. THE `listOutgoing` method SHALL return each row as the existing `OutgoingQueueRow` with the fields `messageId`, `nextHopNodeId`, `attemptCount`, `nextAttemptAt` and `state`, because the `outgoing_queue` table has no priority, enqueue-time or last-error column, and adding one would be a schema change.
4. THE `listOutgoing` method SHALL order the rows by the `messages.priority_rank` of the row's message ascending, then `next_attempt_at` ascending, then `rowid` ascending, the same order that `listPendingOutgoing` uses, independent of state.
5. WHEN the outgoing queue is empty, THE `listOutgoing` method SHALL return `{ ok: true, value: [] }`.
6. THE `listOutgoing` method SHALL return only rows of the Node_Database that was opened, so that two Node_Databases never expose each other's rows (node isolation).
7. WHEN a Node_Database is closed and reopened at the same path, THE `listOutgoing` method SHALL return the same rows with the same field values as before the close (restart persistence).
8. THE Core_Library SHALL make no database schema change, add no migration, change no existing method signature or behavior, including `listPendingOutgoing`, and redesign no part of S1 storage.
9. THE `listOutgoing` method SHALL be publicly reachable from `@relaymesh/core` through the existing `Storage` and `OutgoingQueueRow` type exports in `index.ts`, and the Core_Library SHALL add no other export. IF a new exported name becomes necessary, THEN THE Core_Library SHALL export it from `index.ts` in the existing named-re-export style with the `.js` suffix.
10. THE Core_Library tests SHALL include unit or integration tests in `packages/relaymesh-core`, run with Vitest, that verify: all four states are returned; the ordering in criterion 4; an empty queue; node isolation between two databases; and restart persistence. The tests SHALL also verify that `listPendingOutgoing` still returns only `pending` rows, and the existing `public-api` test SHALL check that `listOutgoing` is present on the object returned by `openStorage`.
11. THE Relay_Agent SHALL call `listOutgoing` only for `GET /status`, for the Safe_Recovery check and for the Recovery_Module scan of Requirement 16, and SHALL continue to use `listPendingOutgoing` for selecting rows to send.

### Requirement 16: Startup recovery and receipt protection

**User Story:** As a relay operator, I want a restart to settle sends whose Hop_Receipt is already stored instead of resending them, so that a crash between Receipt_Persistence and the remaining Settlement never causes a resend or a lost recovery record.

#### Acceptance Criteria

1. WHEN the Relay_Agent starts, THE Recovery_Module SHALL perform startup recovery after `upsertNeighbor` and before the Relay_Agent starts listening, so that no Fastify handler and no Sender_Operation exists during it.
2. WHEN startup recovery begins, THE Recovery_Module SHALL call `listOutgoing()` and, for each row in state `"in_flight"`, call `getDeliveryReceipts(messageId)`, before it calls `recoverInFlight`.
3. WHEN a row's receipts contain a receipt for which `validateDeliveryReceipt` succeeds, `receiptType` equals `"hop"`, `messageId` equals the row's `messageId` and `issuingNodeId` equals the row's `nextHopNodeId`, THE Recovery_Module SHALL create a Protected_Entry for the row: a success Ledger_Entry with that Hop_Receipt, Receipt_Persistence `completed`, and History_Persistence and State_Update `pending`. THE Recovery_Module SHALL skip a row that already has a Ledger_Entry.
4. WHEN the Protected_Entries are created, THE Sender_Loop SHALL retry their Settlement once, synchronously and without calling the HTTP_Transport, and the storage layer SHALL keep the first forwarding history row if one was written before the crash.
5. WHEN no Protected_Entry remains after criterion 4, THE Recovery_Module SHALL call `recoverInFlight`, so that every `in_flight` row without a valid matching Hop_Receipt (an unprotected row) returns to `pending`, and SHALL log the number of recovered rows.
6. IF a Protected_Entry remains unsettled after criterion 4, THEN THE Recovery_Module SHALL NOT call `recoverInFlight`, SHALL retain the Protected_Entry, SHALL leave every `in_flight` row unchanged, SHALL set Recovery_Deferred, and the Relay_Agent SHALL continue startup (listen, then start the Sender_Loop) without exiting. THE Recovery_Module SHALL NOT reset a Protected_Entry's row to `pending`, resend its Bundle or discard its recovery information.
7. WHEN the Sender_Loop runs its first pass while Recovery_Deferred is set, THE Sender_Loop SHALL retry the Protected_Entries before any other step, and WHEN none remains THE Sender_Loop SHALL recover the unprotected rows under Requirement 5 criterion 19.
8. IF `listOutgoing` or any `getDeliveryReceipts` call returns an error during startup recovery, THEN THE Relay_Agent SHALL NOT call `recoverInFlight`, SHALL close Fastify if it was built and Node_Storage, SHALL exit with code 1 and SHALL print the error kind, because the protection of the affected rows is unknown. The Relay_Agent SHALL NOT use a partial scan result to justify a `recoverInFlight` call.
9. IF `recoverInFlight` returns an error during startup recovery, THEN THE Relay_Agent SHALL close Node_Storage, exit with code 1 and print the error kind.
10. WHEN a stored receipt is unusable (wrong `receiptType`, issuer other than the row's `nextHopNodeId`, a different `messageId`, or a failure of `validateDeliveryReceipt`), THE Recovery_Module SHALL treat the row as unprotected and log the `messageId` at warn level.
11. THE Recovery_Module SHALL be the only code in the Relay_Agent that calls `recoverInFlight`, and THE Recovery_Module SHALL perform the scan of criteria 2 and 3 before every call, at startup, in a Sender_Loop pass and at shutdown, so that the protection check reads Node_Storage and not only the Outcome_Ledger.
12. THE Recovery_Module SHALL perform no write to Node_Storage during the scan.

## Open Questions

1. Design section "Safe_Recovery" (pseudocode `safeRecoveryStep`) returns early when the Outcome_Ledger holds no Unsettled_Entry, while the shutdown text expects `finalizeSettlement` to restore a row left `in_flight` by a failed targeted restore (Requirement 5.17, Requirement 14.4). Requirement 14.4 requires Guarded_Recovery in that case. The design pseudocode needs a one-line clarification, which this spec does not edit.
