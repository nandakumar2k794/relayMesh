# Implementation Plan: relay-agent-direct-delivery

## Overview

Implements `nodes/relay-agent` (TypeScript, strict, no `any`): a Fastify HTTP relay process with local message creation, a persistent outgoing queue, direct node-to-node delivery over HTTP, Hop_Receipts, startup recovery of receipt-protected sends, and ordered graceful shutdown. Work proceeds in small phases, each verified before the next starts:

1. The single additive S1 change `Storage.listOutgoing()` in `packages/relaymesh-core`, tested and built first.
2. Relay-agent foundation: dependencies, config, error envelope, neighbor registry, test support.
3. HTTP_Transport and its pure classification and abort-resolution functions.
4. Receiver side: message builder, receive pipeline, status reader, routes.
5. Outcome_Ledger, Recovery_Module, Sender_Loop (settlement, safe recovery, shutdown abort).
6. Shutdown Coordinator, startup sequence, CLI entry.
7. Two-agent integration tests, process-restart recovery tests, one smoke run.
8. Documentation and final checkpoint.

Scope limits (scope-24h): JSON only, HTTP only, no WebSocket, no CBOR, no signing or encryption, no forwarding, no ACK generation, no consumer of incoming rows, no UI, no Playwright. Version vectors are untouched.

All paths are relative to `nodes/relay-agent/` unless stated otherwise. Relay-agent code imports only from `@relaymesh/core` (never `packages/relaymesh-core/src/...`).

Markers used in task descriptions:

- **[S1 CHANGE]** marks a task that edits `packages/relaymesh-core`. Tasks 1.1 to 1.4 are the only such tasks. Every other task leaves `packages/relaymesh-core` unchanged.
- **[USES listOutgoing]** marks a task whose code or tests call `Storage.listOutgoing()` (the new public core API). These tasks depend on task 2 (core checkpoint) being complete.

Test files live in `src/__tests__/` as `<module>.test.ts`. Property test files are `src/__tests__/pNN-<slug>.property.test.ts`, each tagged with a comment `// Feature: relay-agent-direct-delivery, Property N: <title>`.

Package commands used by checkpoints (real script names from the repository):

- Core: `pnpm --filter @relaymesh/core typecheck`, `pnpm --filter @relaymesh/core test`, `pnpm --filter @relaymesh/core build`
- Relay agent: `pnpm --filter @relaymesh/relay-agent typecheck`, `pnpm --filter @relaymesh/relay-agent test`, `pnpm --filter @relaymesh/relay-agent build`
- Whole repository: `pnpm typecheck` (runs `pnpm -r typecheck`), `pnpm test` (root `vitest run` over the `packages/*`, `nodes/*`, `apps/*` projects), `pnpm build` (runs `pnpm -r build`)

## Tasks

- [x] 1. S1 change: additive `Storage.listOutgoing()` (the only change to `packages/relaymesh-core`)
  - [x] 1.1 **[S1 CHANGE]** Implement `listOutgoing` in core storage
    - Add `listOutgoing(): StorageResult<OutgoingQueueRow[]>` to the `Storage` interface in `packages/relaymesh-core/src/storage/types.ts` and to the matching operations interface in `storage/bundle-ops.ts`
    - Implement it in `storage/bundle-ops.ts` next to `listPendingOutgoing`: the same `JOIN messages` query with the `state` filter removed, ordered by `m.priority_rank ASC, q.next_attempt_at ASC, q.rowid ASC`; failures return `{ ok: false, error }` through `mapSqliteError`, never throw
    - Factor the existing inline row mapper into one shared `toOutgoingQueueRow` function used by both methods (pure refactor, no behavior change)
    - Add `listOutgoing` to the returned operations object (and to `storage/storage.ts` only if that file lists methods explicitly)
    - Add no table, column or migration, change no existing signature or behavior, and add no new export name to `src/index.ts`
    - Depends on: none
    - Design: "Additive core change: `Storage.listOutgoing()`"
    - Acceptance: `pnpm --filter @relaymesh/core typecheck` passes; `listPendingOutgoing` still returns only `pending` rows; `git diff` for `packages/relaymesh-core` shows only the additive method, the shared mapper and tests
    - _Requirements: 15.1, 15.2, 15.3, 15.4, 15.5, 15.8, 15.9, 11.6_

  - [x] 1.2 **[S1 CHANGE]** Write core unit and integration tests for `listOutgoing`
    - File: `packages/relaymesh-core/src/storage/__tests__/list-outgoing.test.ts`
    - Returns rows in all four states (`pending`, `in_flight`, `done`, `failed`)
    - Ordering: `priority_rank`, then `next_attempt_at`, then insertion order, independent of state
    - Empty queue returns `{ ok: true, value: [] }`
    - Node isolation: two databases never expose each other's rows
    - Restart persistence: close and reopen the same path returns identical rows and values
    - `listPendingOutgoing` still returns only `pending` rows when other states exist
    - Depends on: 1.1
    - Tests: real temp-file SQLite, fresh temp directory per test, cleaned up afterward
    - _Requirements: 15.10, 15.2, 15.4, 15.5, 15.6, 15.7_

  - [x] 1.3 **[S1 CHANGE]** Extend the public-API test for `listOutgoing`
    - File: `packages/relaymesh-core/src/__tests__/public-api.test.ts`
    - Assert `listOutgoing` is a function on the object returned by `openStorage`
    - Assert `src/index.ts` gained no new export name (the existing `Storage` and `OutgoingQueueRow` type exports already expose the method)
    - Existing module-boundary assertions in that file stay unchanged
    - Depends on: 1.1
    - _Requirements: 15.9, 15.10_

  - [ ]* 1.4 **[S1 CHANGE]** Write property test for `listOutgoing`
    - File: `packages/relaymesh-core/src/storage/__tests__/p40-list-outgoing.property.test.ts`
    - **Property 8: `listOutgoing` reflects every row of its own database, in the documented order, across restarts**
    - Generate sequences of `enqueueOutgoing` and `updateOutgoingState` calls; compare against a model tally; reopen the database and compare again; check isolation against a second database
    - Tag: `// Feature: relay-agent-direct-delivery, Property 8: ...`
    - `numRuns: 25` (SQLite and file system)
    - Depends on: 1.1
    - **Validates: Requirements 15.2, 15.4, 15.5, 15.6, 15.7**

- [x] 2. Checkpoint - Core `listOutgoing` is tested and built before the relay agent consumes it
  - Run `pnpm --filter @relaymesh/core typecheck`, `pnpm --filter @relaymesh/core test` and `pnpm --filter @relaymesh/core build`
  - Confirm `git status` shows changes in `packages/relaymesh-core` only to the files listed in tasks 1.1 to 1.4
  - Ensure all tests pass, ask the user if questions arise.

- [x] 3. Relay-agent foundation: dependencies, config, errors, registry, test support
  - [x] 3.1 Add dependencies and scripts to `nodes/relay-agent/package.json`
    - Add `fastify` as a dependency and `tsx` as a devDependency (only these two, justified in design.md "Dependency Justification"); run `pnpm install`
    - Add scripts `dev` and `start` that run `tsx src/index.ts` (no build step); keep the existing `build`, `typecheck`, `test` scripts
    - Replace the placeholder `src/index.ts` with an entry that is completed in task 13.3; until then keep it compiling and honest (no claim of working functionality)
    - Do not add an HTTP client, test library or any other dependency (see Notes on `fast-check`)
    - Depends on: 2
    - Design: "Dependency Justification"
    - Acceptance: `pnpm --filter @relaymesh/relay-agent typecheck` passes; `package.json` diff shows only `fastify`, `tsx` and scripts
    - _Requirements: 11.1, 11.2, 1.8_

  - [x] 3.2 Implement `errors.ts`, `neighbor-registry.ts` and `config.ts`
    - `errors.ts`: `ErrorEnvelope`, `AgentError`, `toEnvelope(code, message, retryable, issues?)`
    - `neighbor-registry.ts`: `createNeighborRegistry(neighbors)` with `get` and `all`
    - `config.ts`: `AgentConfig`, `parseConfig(argv, env)` as a pure function; CLI `--port --db --key --neighbor` (repeatable) and env `RELAY_PORT RELAY_DB_PATH RELAY_KEY_FILE RELAY_NEIGHBORS`; CLI wins over env; defaults `sendTimeoutMs` 5000, `pollIntervalMs` 1000, `backoffBaseMs` 1000, `backoffMaxMs` 60000, `maxAttempts` 8, `shutdownTimeoutMs` 5000; every invalid condition of Requirement 1.4 returns a `ConfigError` naming the field (use `validateNodeId` from `@relaymesh/core`); the "neighbor equals local node id" check is left to `app.ts`
    - Depends on: 3.1
    - Design: sections 1, 2, 9
    - Acceptance: `parseConfig` never reads identity, storage or the file system; messages never contain key material
    - _Requirements: 1.1, 1.2, 1.3, 1.4, 9.4, 11.4_

  - [x] 3.3 Create shared test support helpers
    - Directory: `src/__tests__/helpers/`
    - `temp.ts`: fresh temp directory per test with cleanup; identity creation with `generateIdentity` and `saveIdentity` (await libsodium readiness)
    - `manual-clock.ts`: injectable clock with `advance`
    - `recording-logger.ts`: logger capturing level, message and fields; used to assert that no `payload` content is ever logged
    - `failing-storage.ts`: wrapper around a real `Storage` that counts calls per method and fails chosen calls on a schedule (`appendDeliveryReceipt`, `appendForwardingHistory`, `updateOutgoingState`, `listOutgoing`, `getDeliveryReceipts`, `recoverInFlight`, `enqueueIncoming`, `getBundle`, `close`), with an ordered call log for ordering assertions
    - `stub-neighbor.ts`: a plain `node:http` stub server with scripted responses (status, body, delay, hold-open, `Location` header) and a request counter; ephemeral port
    - `bundles.ts`: builders for valid Bundles and Hop_Receipts using only public `@relaymesh/core` exports
    - Helpers import only from `@relaymesh/core`; they add no dependency
    - Depends on: 3.1
    - _Requirements: 10.1, 10.10, 10.13, 11.3_

  - [x] 3.4 Write unit tests for config, errors and registry
    - File: `src/__tests__/config.test.ts`
    - One test per invalid condition of Requirement 1.4 (missing `port`/`dbPath`/`keyFilePath`, bad port, bad NodeId, non-http(s) URL, non-positive integers, `backoffMaxMs < backoffBaseMs`)
    - CLI-over-env precedence per field, repeatable `--neighbor`, comma-separated `RELAY_NEIGHBORS`, all defaults
    - `toEnvelope` output shape; envelope `message` carries no payload
    - Depends on: 3.2
    - _Requirements: 1.1, 1.2, 1.3, 1.4, 9.4_

- [x] 4. HTTP_Transport: classification, abort resolution and send
  - [x] 4.1 Implement `transport.ts`
    - Export pure `classify(status, parsedBody)`, pure `resolveTransportOutcome({ responseCompleted, abortCause })` returning `{ evaluate: true }` or `{ evaluate: false, result }` (a throw with no recorded abort cause is a `connection_error`), and `sendBundle(bundle, neighborUrl, neighborNodeId, { timeoutMs, signal?, shutdownSignal? })`
    - Built-in `fetch` and `AbortController` only; body is `printBundle(bundle)`, `Content-Type: application/json`, `redirect: "manual"`; 3xx is `permanent` `http_<status>`, `Location` never read; 408, 429, 5xx `temporary`; other 4xx `permanent`; status alone decides classification (body `retryable` ignored); Error_Envelope `code` extracted only from a parseable envelope
    - Peer-supplied `code` validation: a string of 1 to 64 characters from `A-Z a-z 0-9 _ - .`; too long, empty, other characters or non-string fall back to `http_<status>`; retry classification stays on the HTTP status alone and the body's `retryable` is still ignored
    - 200 with valid hop receipt (`validateDeliveryReceipt`, `receiptType` `hop`, matching `messageId`, `issuingNodeId` equal to the neighbor) is success; any other 2xx or invalid body or receipt is `temporary` `invalid_receipt`
    - One internal `AbortController`; during execution the first abort cause observed (timeout, caller, shutdown) wins and later causes never overwrite it; signals already aborted at the start resolve with precedence shutdown > caller > timeout, and the timeout timer is not started when a signal is already aborted; `aborted_by_shutdown` is a distinct outcome; a completely received response is never replaced by an abort outcome; the function never throws
    - No queue, storage or routing logic in this module
    - Depends on: 3.1
    - Design: section 5
    - Acceptance: typecheck passes; module imports nothing from storage, routes or sender
    - _Requirements: 3.1, 3.2, 3.3, 3.4, 3.5, 3.6, 3.7, 3.8, 3.9, 3.10, 3.11, 3.12, 3.13, 3.14, 3.15, 8.3_

  - [x] 4.2 Write unit tests for `classify` and `resolveTransportOutcome`
    - File: `src/__tests__/transport.test.ts` (coverage lives in the `HTTP status classification`, `peer-supplied error codes` and `resolveTransportOutcome` describe blocks; no separate `transport-classify.test.ts` file exists or is planned)
    - Table-driven `classify`: every 3xx (301, 302, 303, 307, 308), 408, 429, 500, 503, other 4xx, non-200 2xx, the status 0 guard, parseable and unparseable bodies, and bodies whose `retryable` contradicts the status
    - Peer-supplied Error_Envelope `code` hardening: accepted only as a 1 to 64 character string of `[A-Za-z0-9_.-]`; any other code falls back to `http_<status>`; status-based classification is unchanged
    - `resolveTransportOutcome({ responseCompleted, abortCause })` returning `{ evaluate: true }` or `{ evaluate: false, result }`, with no recorded cause giving `connection_error`, over abort cause (none, timeout, caller, shutdown) and response state (not received or interrupted, complete)
    - Added in the refinement pass: the `classify` table (including 303 and the status 0 guard), the code-hardening tests, and the abort-precedence tests (shutdown > caller > timeout at start)
    - Depends on: 4.1
    - _Requirements: 3.5, 3.6, 3.7, 3.8, 3.12, 3.13, 3.14, 3.15, 10.34, 10.36_

  - [x] 4.3 Write transport tests against stub servers
    - File: `src/__tests__/transport.test.ts` (shared with task 4.2; transport tests were written together with 4.1 and extended in the refinement pass)
    - Abort precedence when signals are already aborted at the start: shutdown > caller > timeout; `timeoutMs` of 0 or less cannot beat a pre-aborted signal; during execution the first observed cause wins; `sendBundle` never throws
    - Valid receipt returns success with `duplicate` flag informational only
    - Receipt with wrong `messageId`, wrong `issuingNodeId`, or `receiptType` `destination` returns `invalid_receipt` (temporary)
    - Timeout returns `temporary` `timeout`; refused connection returns `connection_error`; generic caller signal returns `aborted`, each while a Shutdown_Signal exists but has not fired
    - 301, 302, 303, 307, 308 with a `Location` pointing at a second stub: `permanent` `http_<status>` and zero requests at the second stub
    - Shutdown_Signal fired while the stub holds the response returns `aborted_by_shutdown`; a complete valid response received before the abort is returned as success
    - Depends on: 4.1, 3.3
    - _Requirements: 3.2, 3.3, 3.4, 3.6, 3.7, 3.10, 3.12, 3.13, 3.15, 10.7, 10.9, 10.34, 10.35_

  - [ ]* 4.4 Write property test for transport classification
    - File: `src/__tests__/p05-transport-classification.property.test.ts`
    - **Property 5: Transport failure classification depends only on status code**
    - `numRuns: 100`; pure function, no I/O
    - Depends on: 4.1
    - **Validates: Requirements 3.1, 3.5, 3.6, 3.7, 3.8, 3.9, 3.14, 10.6, 10.34**

  - [ ]* 4.5 Write property test for abort-outcome resolution
    - File: `src/__tests__/p10-abort-resolution.property.test.ts`
    - **Property 10: A shutdown abort never becomes a failure, and a completed response is never discarded**
    - `numRuns: 100`; generated cause orderings and response states
    - Depends on: 4.1
    - **Validates: Requirements 3.12, 3.13, 10.36**

- [x] 5. Receiver side: message builder, receive pipeline, status reader
  - [x] 5.1 Implement `message-builder.ts`
    - `buildBundle(localNodeId, neighbors, now, body)`: field allow-list (`destinationNodeId`, `payload`, `priority`, `ttlMs`, `hopLimit`), defaults (`NORMAL`, 86400000, 8), `kind` `DATA`, new UUID `messageId`, `hopCount` 0, `validateBundle` on the result, shape errors (400 `invalid_request`) before the neighbor check (422 `no_direct_neighbor`)
    - Depends on: 3.2
    - Design: section 3
    - _Requirements: 2.1, 2.2, 2.4, 2.5_

  - [x] 5.2 Implement `receive-pipeline.ts`
    - `handleIncomingBundle(storage, localNodeId, now, body)` with the fixed order: schema, destination, `getBundle`, then for a new `messageId` only `kind`, expiry, hop limit; no write before all checks pass
    - Equality is `printBundle` string equality; identical stored Bundle takes the duplicate path (skips kind, expiry, hop limit); different content is 409 `message_id_conflict` with no write and no receipt; ACK reusing a stored id is a conflict
    - `enqueueIncoming` `{ duplicate: true }` after a new-id lookup: re-read with `getBundle` and re-run only the equality and conflict branch; absent Bundle or error is a 500
    - One shared `issueOrRecoverHopReceipt` helper: reuse a stored hop receipt issued by the local node; otherwise `appendDeliveryReceipt`, then re-read with `getDeliveryReceipts` and answer with the re-read row; never use the `appendDeliveryReceipt` result to decide insertion; storage errors yield 500 `storage_error`, `retryable: true`, no unstored receipt returned
    - Stored-receipt validation: a stored receipt is reused only if it passes `validateDeliveryReceipt` AND has `receiptType === "hop"`, `messageId` equal to the received Bundle's `messageId`, and `issuingNodeId === localNodeId`. The same check applies to the re-read row before it is returned. An invalid stored receipt is never returned as an acknowledgement
    - Behavior for a stored receipt that fails the check (Requirement 13.4 to 13.6): it is treated as absent. The helper builds a fresh valid Hop_Receipt, calls `appendDeliveryReceipt`, and re-reads with `getDeliveryReceipts`. If the re-read yields a receipt passing the full check, it is returned (200). If no receipt passing the check exists after the re-read (for example an invalid row occupies the same Receipt_Key and `INSERT OR IGNORE` cannot replace it), the helper returns 500 `storage_error` with `retryable: true` and no receipt. It never deletes or rewrites stored rows
    - Acceptance: no code path returns a receipt that failed the check; `appendDeliveryReceipt` is called at most once per request and only when no valid stored receipt exists; no payload content in logs or messages
    - Test expectations (written in the receive-pipeline test file of task 5.5, using the failing-storage double to inject stored receipts): a stored receipt with wrong `receiptType` (`destination`), wrong `issuingNodeId`, or wrong `messageId` is not reused, and a fresh valid hop receipt issued by the local node is appended, re-read and returned with 200; a stored receipt with the correct key fields but an invalid shape (fails `validateDeliveryReceipt`) is not returned, and the response is 500 `storage_error` with `retryable: true` and no receipt; in every case the stored invalid row is unchanged and no second message row or incoming row exists
    - No forwarding, no Destination_Receipt, no `markIncomingDone`, no payload in logs or messages
    - Depends on: 3.2
    - Design: section 4
    - _Requirements: 4.1, 4.2, 4.3, 4.4, 4.5, 4.6, 4.7, 4.8, 4.9, 4.10, 4.11, 4.12, 4.13, 4.14, 4.15, 4.16, 4.17, 7.10, 8.1, 13.1, 13.2, 13.3, 13.4, 13.5, 13.6, 13.7, 13.11, 13.12, 13.13_

  - [x] 5.3 **[USES listOutgoing]** Implement `status.ts`
    - `buildStatus(storage, neighbors, localNodeId)`: exactly one `listOutgoing()` call, counts tallied by `state`, `queues.incoming.pending` from `listPendingIncoming`, receipts per outgoing row from `getDeliveryReceipts` labelled by `receiptType`; never reads the Outcome_Ledger; no "delivered" wording for hop receipts; no key material; any storage error returns `{ ok: false, code: "storage_error" }`
    - Depends on: 2, 3.2
    - Design: section 8
    - _Requirements: 7.1, 7.2, 7.3, 7.4, 7.6, 7.7, 7.8, 7.9, 8.2, 15.11_

  - [x] 5.4 Write unit tests for the message builder
    - File: `src/__tests__/message-builder.test.ts`
    - Defaults applied, allow-list rejection, invalid `priority`, `ttlMs`, `hopLimit`, invalid payload, non-neighbor destination (422), error precedence (400 before 422)
    - Depends on: 5.1
    - _Requirements: 2.1, 2.4, 2.5_

  - [x] 5.5 Write receive-pipeline tests (real temp-file SQLite)
    - File: `src/__tests__/receive-pipeline.test.ts`
    - Each rejection: `invalid_bundle` (400), `not_destination` (422, no `messages` row, no incoming row, no receipt), new-id `ACK` (`unsupported_kind`), `expired` (410), `hop_limit_exceeded` (422), `message_id_conflict` (409) for different `payload`, `hopCount`, `priority` and `kind` `ACK`, with stored Bundle, incoming rows and receipts unchanged
    - Duplicate: identical resend returns 200, `duplicate: true`, the same stored receipt; after `expiresAt` passes (manual clock) still 200; a Bundle with `hopCount == hopLimit` stored directly through `enqueueIncoming` returns 200 duplicate while the same Bundle with a new `messageId` is `hop_limit_exceeded`
    - Receipt recovery: stored Bundle with missing receipt gets a receipt issued and re-read; `appendDeliveryReceipt` failing once returns 500 `storage_error` then a retry returns 200 `duplicate: true` with a valid receipt
    - Race: failing-storage double makes `enqueueIncoming` return `{ duplicate: true }` after `getBundle` found nothing; identical re-read gives 200 duplicate, different gives 409; expiry and hop-limit are not re-applied; no second row or receipt
    - Storage errors on `getBundle`, `enqueueIncoming`, `getDeliveryReceipts` map to 500 `storage_error` with `retryable: true` and no receipt
    - Depends on: 5.2, 3.3
    - _Requirements: 4.2, 4.3, 4.4, 4.5, 4.7, 4.8, 4.9, 4.10, 4.13, 4.14, 10.4, 10.8, 10.11, 10.17, 10.21, 10.22, 10.23, 10.24, 13.6, 13.7, 13.11, 13.12_

  - [x] 5.6 **[USES listOutgoing]** Write status reader tests
    - File: `src/__tests__/status.test.ts`
    - Counts per state equal rows from `listOutgoing()`; rows include `messageId`, `nextHopNodeId`, `state`, `attemptCount`, `nextAttemptAt` and receipts labelled with `receiptType`; incoming pending count; storage failure maps to `storage_error`; output contains no key material and no "delivered" field name
    - Same counts after closing and reopening the same database path
    - Depends on: 5.3, 3.3
    - _Requirements: 7.2, 7.3, 7.4, 7.5, 7.6, 7.7, 7.8, 7.9, 10.19_

  - [ ]* 5.7 Write property test for receive idempotence
    - File: `src/__tests__/p01-receive-idempotence.property.test.ts`
    - **Property 1: Receiving a bundle converges to one stored copy regardless of repetition**
    - Real `handleIncomingBundle` on temp-file storage; 1 to 5 posts, optional clock advance past `expiresAt`
    - `numRuns: 100`
    - Depends on: 5.2
    - **Validates: Requirements 4.5, 4.6, 4.16, 10.14, 10.21, 13.4, 13.5, 13.7, 13.11**

  - [ ]* 5.8 Write property test for content-differing resend
    - File: `src/__tests__/p02-id-conflict.property.test.ts`
    - **Property 2: A stored bundle rejects any content-differing resend with the same id**
    - `numRuns: 100`
    - Depends on: 5.2
    - **Validates: Requirements 4.7, 4.8, 10.22, 13.12**

  - [ ]* 5.9 Write property test for validation order
    - File: `src/__tests__/p03-validation-order.property.test.ts`
    - **Property 3: Validation order is respected under simultaneous failures**
    - `numRuns: 100`
    - Depends on: 5.2
    - **Validates: Requirements 4.1, 10.8, 10.17**

  - [ ]* 5.10 **[USES listOutgoing]** Write property test for status consistency
    - File: `src/__tests__/p07-status-consistency.property.test.ts`
    - **Property 7: Status counts are consistent with raw outgoing/incoming queue state**
    - Model-based over generated enqueue, update and restart operations
    - `numRuns: 100`
    - Depends on: 5.3
    - **Validates: Requirements 7.2, 7.3, 7.5, 7.6, 10.19**

- [x] 6. Routes and error contract
  - [x] 6.1 **[USES listOutgoing]** Implement `routes.ts`
    - `registerRoutes(fastify, deps)` for `POST /messages` (201 `{ messageId, state: "queued", nextHopNodeId }`; `enqueueOutgoing` `duplicate: true` is 500 `internal_error`; storage error is 500 `storage_error` with the error kind in `message`), `POST /bundles` (delegates to `handleIncomingBundle`), `GET /status` (delegates to `buildStatus`)
    - Fastify `bodyLimit` 1048576; `setErrorHandler` and `setNotFoundHandler` produce an Error_Envelope for every non-2xx: invalid JSON 400 `invalid_json`, unsupported content type 415 `unsupported_media_type`, body over limit 413 `payload_too_large`, unknown route or method 404 `not_found`, other validation 400 `invalid_request`, other errors 500 `internal_error`
    - `retryable` true only for 500 `storage_error` and `internal_error`; unhandled errors are logged without payload
    - Routes never call the transport
    - Depends on: 5.1, 5.2, 5.3, 3.2
    - Design: sections 3, 4, 8, 9
    - _Requirements: 2.2, 2.3, 2.6, 2.7, 2.8, 9.1, 9.2, 9.3, 9.4, 9.5, 9.6, 7.1_

  - [x] 6.2 Write route and error-envelope tests
    - File: `src/__tests__/routes.test.ts`
    - Fastify `inject` with real temp-file storage
    - `POST /messages` 201 with the message persisted before responding and no neighbor reachable; 400 invalid body; 422 non-neighbor; 500 storage error with `retryable: true`; 500 `internal_error` on forced `duplicate`
    - `POST /bundles` rejection responses are valid Error_Envelopes; malformed JSON 400, oversized body 413, unsupported content type 415, unknown route 404, wrong method
    - Every non-2xx has `Content-Type: application/json`; no response or log line contains payload content
    - Round trip: the Bundle stored by `getBundle` passes `validateBundle` for a representative set of bodies
    - Depends on: 6.1, 3.3
    - _Requirements: 2.3, 2.6, 2.7, 2.8, 9.1, 9.2, 9.3, 9.4, 9.5, 9.6, 10.8, 10.15_

- [x] 7. Checkpoint - Receiver side and transport are verified
  - Run `pnpm --filter @relaymesh/relay-agent typecheck` and `pnpm --filter @relaymesh/relay-agent test`
  - Ensure all tests pass, ask the user if questions arise.

- [x] 8. Outcome_Ledger
  - [x] 8.1 Implement `outcome-ledger.ts`
    - `LedgerEntry` and `OutcomeLedger` with `create`, `get`, `entries`, `retire`, `markOpCompleted`, `isUnsettled`, `isProtected`, `hasProtected`
    - Success entry ops: `receiptPersistence`, `historyPersistence`, `stateUpdate`; failure entry ops: `stateUpdate` only; entry outcome (receipt or failure patch) is fixed at `create` and never recomputed; `unsettledPasses` counter
    - Protected means unsettled success entry with `receiptPersistence` `completed`; it never becomes unprotected
    - In-memory only; no storage import; never read by `status.ts`
    - Depends on: 3.1
    - Design: section 6
    - _Requirements: 12.1, 12.2, 12.3, 12.5, 12.12, 12.17_

  - [x] 8.2 Write unit tests for the ledger
    - File: `src/__tests__/outcome-ledger.test.ts`
    - Create, per-operation completion, independent operation status, retirement only when all operations are completed, `isProtected` truth table, failure entry has a single operation, stored outcome is not mutated by completion, `unsettledPasses` increments
    - Depends on: 8.1
    - _Requirements: 12.2, 12.3, 12.5, 12.17_

- [x] 9. Recovery_Module: reconstruction and guarded recovery
  - [x] 9.1 **[USES listOutgoing]** Implement `reconstructProtectedEntries` in `recovery.ts`
    - Read-only scan: `listOutgoing()`, keep `in_flight` rows, skip rows that already have a ledger entry (counting existing protected entries), `getDeliveryReceipts(messageId)` per row, first receipt that passes `validateDeliveryReceipt` with `receiptType` `hop`, matching `messageId` and `issuingNodeId` equal to the row's `nextHopNodeId` creates a success entry with `receiptPersistence` `completed`, `historyPersistence` and `stateUpdate` `pending`
    - Unusable receipts (wrong type, wrong issuer, wrong `messageId`, failed validation) leave the row unprotected and log `messageId` at warn level
    - A `listOutgoing` or `getDeliveryReceipts` error returns `{ ok: false, error: { step, kind, messageId? } }` and a partial scan is never used; zero writes to storage during the scan
    - Return `ReconstructResult` (`protectedCreated`, `protectedTotal`, `unprotectedInFlight`)
    - Depends on: 2, 8.1
    - Design: section 6a
    - _Requirements: 16.2, 16.3, 16.10, 16.11, 16.12_

  - [x] 9.2 Implement `guardedRecoverInFlight` in `recovery.ts`
    - Signature: `guardedRecoverInFlight(storage, ledger, clock, log, isSenderActive: () => boolean)`; `isSenderActive` is required and is the last parameter
    - The only function in the agent that calls `storage.recoverInFlight()`. Evaluation order: (1) `isSenderActive()` true returns `{ ran: false, reason: "sender_active" }` with zero storage calls; (2) run `reconstructProtectedEntries`; a scan error returns `{ ran: false, reason: "scan_error" }`; (3) any protected entry returns `{ ran: false, reason: "protected_entries" }`; (4) otherwise call `recoverInFlight`, a failure returns `{ ran: false, reason: "recover_error" }`, success returns `{ ran: true, recovered }`
    - Depends on: 9.1
    - Design: section 6a
    - Acceptance: a repository-wide search finds exactly one call site of `recoverInFlight` in `src/` (asserted by test 9.4); with `isSenderActive` returning true, no storage method is called and the result reason is `sender_active` (asserted by test 9.4)
    - _Requirements: 12.11, 16.5, 16.6, 16.11_

  - [x] 9.3 **[USES listOutgoing]** Write reconstruction tests
    - File: `src/__tests__/recovery-reconstruct.test.ts`
    - Valid hop receipt from the row's `nextHopNodeId` creates a protected entry with the specified operation statuses
    - Each unusable receipt kind (none, wrong issuer, `destination` type, wrong `messageId`, failing `validateDeliveryReceipt`) yields an unprotected row and a warn log with `messageId` only
    - Rows in `pending`, `done` and `failed` states are ignored; an existing ledger entry is skipped; the scan is idempotent
    - `listOutgoing` error and `getDeliveryReceipts` error (failing-storage double) return `ok: false` and write nothing
    - Depends on: 9.1, 3.3
    - _Requirements: 16.2, 16.3, 16.10, 16.12, 10.29, 10.31_

  - [x] 9.4 Write guarded-recovery tests
    - File: `src/__tests__/recovery-guarded.test.ts`
    - `recoverInFlight` is never called while any protected entry exists, including an entry present in storage only (empty ledger) and an entry already in the ledger
    - `isSenderActive` returning true yields `{ ran: false, reason: "sender_active" }` with zero storage calls (recording double: no `listOutgoing`, `getDeliveryReceipts` or `recoverInFlight`), even when no protected entry exists; `isSenderActive` returning false proceeds to the scan
    - Scan error and `recoverInFlight` error produce `ran: false` with the documented reason; success resets unprotected `in_flight` rows and leaves `attemptCount` and `nextAttemptAt` unchanged
    - Source scan test: `recoverInFlight` is called from `recovery.ts` only
    - Depends on: 9.2, 3.3
    - _Requirements: 12.11, 16.5, 16.6, 16.8, 16.11, 10.27_

- [x] 10. Sender_Loop
  - [x] 10.1 **[USES listOutgoing]** Implement `sender-loop.ts`: pass, settlement and failure classification
    - Pure `backoffDelay(n) = min(backoffBaseMs * 2^(n-1), backoffMaxMs)` and a pure failure classifier (increment `attemptCount` once; `failed` at `maxAttempts` or on permanent failure with `nextAttemptAt` unchanged; otherwise `pending` with `nextAttemptAt = now + backoffDelay`)
    - `SenderLoop` with `start`, `retrySettlement`, `runPass`, `isActive`, `markRecoveryDeferred` (state only in this task), `stopScheduling`; one pass at a time; next pass `pollIntervalMs` after the previous one finishes
    - Pass step 1 (`retrySettlement`): every unsettled entry resumes at its first `pending` operation in the order `appendDeliveryReceipt`, `appendForwardingHistory({ messageId, forwardedToNodeId: nextHopNodeId, forwardTime: now })`, `updateOutgoingState(done)`; stops at the first error; retires entries whose operations are all `completed`; after each Settlement attempt increments `unsettledPasses` once for every entry that remains unsettled and logs that failed pass at error level (`messageId`, `unsettledPasses`, `protected`; no payload or exception message), from the first failed pass and for protected and unprotected entries alike; the pass that creates a Ledger_Entry counts as the first unsettled pass, so the immediate Settlement attempt in step 3 applies the same increment and log when it fails (creating pass gives `unsettledPasses` 1, the next failed retry 2, the next 3); failure entries retry the stored patch unchanged
    - Pass step 3: `listPendingOutgoing`, rows with `nextAttemptAt <= now`, one row at a time; skip a row whose `messageId` has an unsettled entry; `getBundle` missing or errored is a temporary failure; unknown `nextHopNodeId` or expired Bundle goes straight to `failed` with `attemptCount` unchanged and no transport call; `updateOutgoingState(in_flight)` before the transport call, row skipped when that write fails; success creates a success ledger entry (then settles immediately through the step 1 code path); failure creates a failure entry computed once; unexpected exception after `in_flight` becomes a temporary `internal_error`; a row reaching `failed` is logged with `messageId`, neighbor, attempt count and reason; payload is never logged
    - Accept a hop receipt only when the transport validated `issuingNodeId == nextHopNodeId`; `duplicate` is informational only
    - Steps 2 and 2b (recovery) and `drain` and `finalizeSettlement` are added in tasks 10.4 and 10.6; the scheduling-stopped flag is checked before each row and before each `in_flight` update
    - Depends on: 4.1, 8.1, 9.2, 3.2
    - Design: section 7 (pass steps 1 and 3), backoff function
    - _Requirements: 5.1, 5.2, 5.3, 5.4, 5.5, 5.6, 5.7, 5.8, 5.9, 5.10, 5.11, 5.12, 5.13, 5.14, 5.15, 12.2, 12.3, 12.4, 12.5, 12.6, 12.7, 13.8, 13.9, 13.10, 15.11_

  - [x] 10.2 Write sender pass and backoff tests
    - File: `src/__tests__/sender-pass.test.ts`
    - Backoff worked example: failures 1 to 8 with base 1000, max 60000, `maxAttempts` 8 produce the delays 1000, 2000, 4000, 8000, 16000, 32000, 60000 and `failed` with `nextAttemptAt` unchanged (manual clock)
    - Permanent failure goes to `failed` with `attemptCount + 1`; expired Bundle and unknown neighbor go to `failed` with `attemptCount` unchanged and no transport call; `getBundle` missing or error is a temporary failure; `in_flight` write failure skips the row; thrown exception becomes `internal_error`
    - A row is `done` only after a valid hop receipt, never on a 2xx alone or a connection; a `done` row means hop-level receipt only
    - Settlement retry of every unsettled entry runs before the first new row of the same pass (ordered call log); pass ordering and `listPendingOutgoing` order are respected; no overlapping passes
    - `failed` rows are logged with `messageId`, neighbor, attempt count and reason; logs never contain payload
    - Depends on: 10.1, 3.3
    - _Requirements: 5.1, 5.2, 5.4, 5.5, 5.6, 5.7, 5.8, 5.9, 5.10, 5.12, 5.13, 5.14, 5.15, 10.6, 10.12, 10.20_

  - [x] 10.3 Write settlement idempotency and partial-write tests
    - File: `src/__tests__/sender-settlement.test.ts`
    - Failing-storage double fails `appendForwardingHistory` once, then the final `updateOutgoingState` once, then `appendDeliveryReceipt` once, on separate runs: each operation's status changes independently; already completed operations are not repeated; the row reaches `done` without a second HTTP send
    - Operation order: no operation starts while an earlier one is `pending`; a row is never `done` without a stored Hop_Receipt
    - A repeated `appendDeliveryReceipt` or `appendForwardingHistory` leaves one receipt row and one history row with their first timestamps; a failure patch is computed once so `attemptCount` is incremented exactly once across many `updateOutgoingState` retries
    - No transport call for a `messageId` with an unsettled entry (stub neighbor request counter)
    - Depends on: 10.1, 3.3
    - _Requirements: 10.10, 12.1, 12.2, 12.3, 12.4, 12.5, 12.6, 12.7, 13.9_

  - [x] 10.4 **[USES listOutgoing]** Add Safe_Recovery step and deferred recovery to `sender-loop.ts`
    - Pass step 2 `safeRecoveryStep(finalize)` following the decision table: retire an entry when `listOutgoing` shows its intended final state; protected entries are retained and never retired by recovery; a success entry with `receiptPersistence` `pending` runs a Receipt_Probe (`getDeliveryReceipts` error or a stored hop receipt from the next hop means treat as protected for this pass); an unprotected entry with `unsettledPasses >= 3` and no protected entry anywhere triggers `guardedRecoverInFlight(storage, ledger, clock, log, () => isActive())` then `listOutgoing` in that same pass (the creating pass counts as pass 1, so `unsettledPasses` reaches 3 at the Settlement retry of pass 3 and recovery is first attempted in pass 3, after the retry and before `listPendingOutgoing`), and is retired only if the row is `pending` or in the intended final state; errors retain every entry, log the error kind and send nothing
    - Error-level logging of failed settlement passes is not gated by `Max_Settlement_Passes`: every failed pass is logged from the first failed pass for protected and unprotected entries alike (implemented in the task 10.1 accounting). `MAX_SETTLEMENT_PASSES` (3) is only the recovery-eligibility threshold. A protected entry is retried on every pass without an upper bound and is never recovered, retired or resent
    - Step 2b: while `recoveryDeferred` is set and no unsettled entry exists, call `guardedRecoverInFlight(storage, ledger, clock, log, () => isActive())` (between operations, so the predicate means "no OTHER Sender_Operation is active"); success clears the flag and step 3 sends the rows that became `pending` in the same pass; `ran: false` (any reason, including `sender_active`) keeps the flag, logs the reason and sends no `in_flight` row
    - `markRecoveryDeferred` sets the flag; any successful guarded recovery clears it
    - Depends on: 10.1, 9.2
    - Design: section 7 "Safe_Recovery (corrected)", decision table rows 1 to 9 and 11
    - _Requirements: 5.19, 12.7, 12.8, 12.9, 12.10, 12.11, 12.13, 12.14, 12.15, 12.16, 12.17, 12.18, 12.19, 15.11, 16.7_

  - [x] 10.5 Write protected-entry and Safe_Recovery tests
    - File: `src/__tests__/sender-recovery.test.ts`
    - Protected entry (receipt persisted, `appendForwardingHistory` or `updateOutgoingState` failing for more than 3 failing passes, the creating pass counting as the first): `recoverInFlight` call count 0, entry never retired, zero transport requests for that `messageId`, EVERY failed pass logged at error level from the first failed pass with `unsettledPasses` 1, 2, 3, 4, ... and `protected` true, row `done` on the first pass in which writes succeed
    - Unprotected entry (receipt write failing, clean probe) whose `unsettledPasses` reaches 3 (creating pass = 1): every failed pass logged at error level (`protected` false) from pass 1; `recoverInFlight` not called in pass 1 or 2 and first attempted in pass 3, after the Settlement retry and before `listPendingOutgoing`; no send while unsettled, `recoverInFlight` only when no operation is active and no protected entry exists, entry retired only after `recoverInFlight` and `listOutgoing` show the row `pending`, then the Bundle is resent and the receiver reports `duplicate: true` with one message row
    - Permanent-failure entry whose `updateOutgoingState` keeps failing: recovery resets the row to `pending`, the Bundle is resent, receiver stays at one row
    - One protected plus one unprotected entry stuck: `recoverInFlight` not called until the protected entry settles
    - Receipt_Probe: probe error or a stored hop receipt from the next hop retains the entry and blocks `recoverInFlight`; an `appendDeliveryReceipt` that failed although the write took effect becomes `completed` on the next retry
    - `recoverInFlight`, `listOutgoing` and `getDeliveryReceipts` errors retain all entries, log the kind and send nothing
    - Deferred recovery: `markRecoveryDeferred` with a stuck protected entry sends nothing and resets nothing; after settlement the same pass recovers the unprotected row and sends it once; `ran: false` keeps the flag
    - Sender-active refusal: with `isActive()` forced true (test hook), a pass reaching step 2 or 2b logs `sender_active`, makes no storage call from the guard, keeps `recoveryDeferred`, retires nothing and sends nothing for the affected rows
    - Depends on: 10.4, 3.3
    - _Requirements: 5.19, 10.18, 10.25, 10.26, 10.27, 10.30, 12.8, 12.9, 12.10, 12.11, 12.13, 12.14, 12.15, 12.16, 12.17, 12.18, 12.19_

  - [x] 10.6 Add shutdown-abort handling, `drain` and `finalizeSettlement` to `sender-loop.ts`
    - Internal shutdown `AbortSignal` passed to the transport as `shutdownSignal`; `drain(timeoutMs)` waits for the active Sender_Operation, fires the signal only when `timeoutMs` elapses, then waits for the aborted send to return; a Settlement in progress is never interrupted; the loop owns no shutdown timer or `shutdownTimeoutMs`
    - `aborted_by_shutdown` handling: no `attemptCount` increment, no backoff, no ledger entry, no failure count, log `messageId` only, one best-effort `updateOutgoingState(messageId, { state: "pending" })` (row stays `in_flight` if it fails or is skipped), start no further row; a complete valid response received before the abort is settled as success
    - `finalizeSettlement()`: refuses (`refused: true`) while `isActive()`; otherwise one settlement retry, then `safeRecoveryStep(true)` (pass gate lifted); when no entry is unsettled it still calls `guardedRecoverInFlight(storage, ledger, clock, log, () => isActive())` (the guard also refuses with `sender_active` if an operation is active) so a row left `in_flight` by a failed targeted restore or deferred recovery is restored; it never calls `recoverInFlight` while a protected entry remains; returns `unsettledEntries`, `recoveryRan`, `storageError`
    - Depends on: 10.4
    - Design: section 7 shutdown variant, `drain` and `finalizeSettlement`
    - _Requirements: 5.16, 5.17, 5.18, 14.3, 14.4, 3.12_

  - [x] 10.7 Write shutdown-abort and finalize tests
    - File: `src/__tests__/sender-shutdown.test.ts`
    - Shutdown_Signal fires while the stub holds the response: row ends `pending` with unchanged `attemptCount` and `nextAttemptAt`, no ledger entry, no failure logged, no further row started in that pass
    - Targeted restore failing (failing-storage double): row stays `in_flight`, and `finalizeSettlement` restores it via guarded recovery when no protected entry exists; with a protected entry it stays `in_flight` and `recoverInFlight` is not called
    - Complete valid receipt received before the abort takes effect: row reaches `done`
    - `drain` returns `forcedAbort: false` when the send finishes in time; a Settlement in progress is not interrupted; `finalizeSettlement` while active returns `refused: true` and does nothing
    - Normal timeout and connection refusal still yield `timeout` and `connection_error`; generic caller signal still yields `aborted`
    - Depends on: 10.6, 3.3
    - _Requirements: 5.16, 5.17, 5.18, 10.35, 14.3, 14.4_

  - [ ]* 10.8 Write property test for outcome classification
    - File: `src/__tests__/p04-outcome-classification.property.test.ts`
    - **Property 4: Sender outcome classification is a deterministic function of attempt count and configuration**
    - `numRuns: 100`; pure functions
    - Depends on: 10.1
    - **Validates: Requirements 5.5, 5.6, 5.7, 10.12**

  - [ ]* 10.9 Write property test for settlement ordering
    - File: `src/__tests__/p06-settlement-ordering.property.test.ts`
    - **Property 6: Settlement operations complete in order and are never duplicated**
    - Failing-storage double with generated failure schedules driving `SenderLoop.runPass()` and a counting stub transport
    - `numRuns: 100`
    - Depends on: 10.1
    - **Validates: Requirements 5.4, 5.13, 10.10, 12.3, 12.4, 12.7, 12.17**

  - [ ]* 10.10 **[USES listOutgoing]** Write property test for receipt protection
    - File: `src/__tests__/p09-receipt-protection.property.test.ts`
    - **Property 9: A persisted Hop_Receipt protects its entry from retirement, recovery and resend**
    - Generated failure schedules on `appendForwardingHistory`, `updateOutgoingState`, `listOutgoing`, `recoverInFlight`, `getDeliveryReceipts` over many passes
    - `numRuns: 100`
    - Depends on: 10.4
    - **Validates: Requirements 10.18, 10.26, 10.27, 10.38, 12.7, 12.8, 12.9, 12.10, 12.11, 12.13, 12.17, 12.18, 12.19**

- [x] 11. Checkpoint - Sender_Loop, ledger and recovery are verified
  - Run `pnpm --filter @relaymesh/relay-agent typecheck` and `pnpm --filter @relaymesh/relay-agent test`
  - Ensure all tests pass, ask the user if questions arise.

- [x] 12. Shutdown Coordinator
  - [x] 12.1 Implement `shutdown.ts`
    - `createShutdownCoordinator({ fastify, sender, storage, shutdownTimeoutMs, clock, log })` returning `{ shutdown(): Promise<ShutdownResult> }`; idempotent
    - Fixed order: (1) `sender.stopScheduling()`, (2) `await fastify.close()`, (3) `await sender.drain(remainingMs)` with `remainingMs = max(0, deadline - clock())` and one budget `shutdownTimeoutMs` for steps 2 and 3, (4) `sender.finalizeSettlement()`, (5) `storage.close()` only after `drain` resolved and `isActive()` is false
    - The shutdown deadline starts when shutdown is first requested (the first `shutdown()` call, before step 1), not when `fastify.close()` begins; a repeated call reuses the same deadline. Steps 2 and 3 share that one budget
    - If `fastify.close()` consumes the whole remaining budget, `remainingMs` is 0 and the coordinator still calls `sender.drain(0)`, which fires the Shutdown_Signal immediately for any active sender operation
    - `storage.close()` is never called while a request handler or a Sender_Operation is active: it runs only after `fastify.close()` has resolved, `drain` has resolved, and `isActive()` is false
    - The timeout triggers a forced sender abort only. It is not a hard shutdown deadline: if Fastify is still draining active request handlers, the coordinator keeps waiting for `fastify.close()` to resolve rather than closing storage under them, so total shutdown time can exceed `shutdownTimeoutMs`
    - Causes `forced_abort`, `unsettled_entries`, `storage_error` recorded; `storage.close()` still runs when causes exist; exit code 0 when no causes, otherwise 2
    - Depends on: 10.6
    - Design: "Shutdown Coordinator"
    - _Requirements: 14.1, 14.2, 14.3, 14.4, 14.5, 14.6, 14.7, 14.8, 14.10_

  - [x] 12.2 Write shutdown coordinator tests
    - File: `src/__tests__/shutdown.test.ts`
    - Recording fakes assert the call order `stopScheduling`, `fastify.close`, `drain`, `finalizeSettlement`, `storage.close`
    - `storage.close` is never called while `isActive()` is true or a request handler is running
    - The `drain` timeout derives from `shutdownTimeoutMs` minus time already spent closing Fastify, measured from the first shutdown request (manual clock); a second `shutdown()` call does not restart the deadline
    - When a slow `fastify.close()` (fake) consumes the entire budget, `sender.drain` is called with exactly 0 and the Shutdown_Signal fires for an active sender operation
    - A fake `fastify.close()` held open past the deadline keeps `storage.close` uncalled until it resolves; `storage.close` is never called while a request handler (fake) or sender operation is active, so total shutdown time may exceed `shutdownTimeoutMs`, and the test asserts this rather than a hard deadline
    - Exit code 0 on clean stop; 2 on forced abort, on an unsettled entry (including a protected entry, with `recoverInFlight` count 0), and on a storage error from a failing scan; `storage.close` still called in every case
    - Calling shutdown twice is safe
    - Depends on: 12.1, 3.3
    - _Requirements: 10.13, 10.33, 14.2, 14.4, 14.5, 14.6, 14.7, 14.8, 14.10_

- [x] 13. Startup sequence, application composition and CLI entry
  - [x] 13.1 **[USES listOutgoing]** Implement `runStartupRecovery` in `recovery.ts`
    - Order: `reconstructProtectedEntries`, `sender.retrySettlement()` (no transport call), then if no protected entry remains `recoverInFlight` through `guardedRecoverInFlight(storage, ledger, clock, log, () => false)` (the sender is not started) and log the recovered count, otherwise skip it and call `sender.markRecoveryDeferred()`
    - `listOutgoing` or `getDeliveryReceipts` error returns `{ ok: false }` without any `recoverInFlight` call; `recoverInFlight` error returns `{ ok: false }`
    - Depends on: 10.6, 9.2
    - Design: section 6a `runStartupRecovery`, "Startup sequence"
    - _Requirements: 6.1, 6.4, 16.1, 16.2, 16.3, 16.4, 16.5, 16.6, 16.8, 16.9_

  - [x] 13.2 Implement `app.ts`
    - `createApp(config, deps?)` is async and returns `Promise<{ ok: true; app } | { ok: false; error }>` (callers await it): `await loadIdentity` (error exits 1 with the sanitized error kind only, no key path, reason, cause or key material), reject a neighbor equal to the local node id, `openStorage` with `localNodeId`, `upsertNeighbor` per neighbor (error closes storage), build Fastify with routes and error handlers (not listening), construct `SenderLoop` (not started), build the shutdown coordinator
    - `start()`: `runStartupRecovery`, then `fastify.listen`, then `sender.start()` as the very last step; any failure unwinds in reverse order (sender never started, `stopScheduling()` defensively, close Fastify if built, close storage only after `isActive()` is false) and returns an error for exit code 1
    - `stop()`: delegates to the Shutdown Coordinator, resolves `0 | 2`, usable without a signal; `lastShutdownResult()` returns the full `{ exitCode, causes }`
    - Depends on: 13.1, 12.1, 6.1, 3.2
    - Design: section 10, "Startup sequence"
    - _Requirements: 1.5, 1.6, 1.7, 1.9, 6.1, 6.4, 14.10, 16.1_

  - [x] 13.3 Implement `index.ts` CLI entry
    - Only module touching `process.argv`, `process.env`, `process.exit` and signal handlers: `parseConfig`, print every `ConfigError` and exit 1, `await createApp`, `start`, install SIGINT and SIGTERM handlers only after `start()` succeeds; first signal calls `stop()` and exits with its code; a second signal exits 2 immediately
    - Startup errors print the error kind or listen error code and never key material, key file path, reason or underlying cause
    - An unexpected error before the agent is running exits 1; an unexpected error during or after shutdown exits 2
    - Confirm `pnpm --filter @relaymesh/relay-agent dev` script works with `tsx` without a build step
    - Depends on: 13.2
    - _Requirements: 1.4, 1.5, 1.6, 1.8, 1.10, 14.1, 14.9_

  - [x] 13.4 Write startup sequence tests
    - File: `src/__tests__/app-startup.test.ts`
    - Recording fakes assert the order `listOutgoing`, `getDeliveryReceipts`, reconstruction, settlement retry, `recoverInFlight` (only when no protected entry remains), `listen`, `sender.start`
    - `listOutgoing` failing, and `getDeliveryReceipts` failing for one row: start returns an error (exit code 1), `recoverInFlight` count 0, storage closed, no HTTP request
    - `recoverInFlight` error: storage closed, error returned
    - Port already in use: no sender pass ran, no HTTP request sent, Fastify closed before storage, error returned; sender starts only after `listen` resolved
    - Protected entry plus unprotected row with `updateOutgoingState` failing: startup succeeds with `recoveryDeferred` set, both rows `in_flight`, `recoverInFlight` skipped
    - Neighbor equal to the local node id, `loadIdentity` error and `openStorage` error each fail with exit code 1 and no key material, key file path or database path in output
    - Depends on: 13.2, 3.3
    - _Requirements: 1.5, 1.6, 1.7, 1.9, 6.4, 10.30, 10.31, 10.32, 16.8, 16.9_

  - [x] 13.5 Write `stop()` shutdown tests
    - File: `src/__tests__/app-shutdown.test.ts`
    - Real agent with a stub neighbor holding a response: `stop()` aborts after `shutdownTimeoutMs`, row ends `pending` with unchanged `attemptCount`, exit code 2
    - Clean `stop()` exits 0 and leaves no row `in_flight`
    - Protected entry that cannot settle at shutdown: `recoverInFlight` count 0, exit code 2, row left `in_flight`; a following `createApp` and `start` on the same database reconstructs and settles it with zero transport requests for that `messageId`
    - Unprotected row left `in_flight` is reset by the next start's guarded recovery
    - Depends on: 13.2, 3.3
    - _Requirements: 10.13, 10.33, 14.3, 14.4, 14.7, 14.8_

- [x] 14. Checkpoint - Agent composition is verified
  - Run `pnpm --filter @relaymesh/relay-agent typecheck`, `pnpm --filter @relaymesh/relay-agent test` and `pnpm --filter @relaymesh/relay-agent build`
  - Ensure all tests pass, ask the user if questions arise.

- [x] 15. Two-agent integration and process-restart tests
  - [x] 15.1 Create the two-agent harness and the single smoke run
    - File: `src/__tests__/helpers/two-agents.ts` (starts agents A and B in one Vitest process, each with its own generated key file, temp SQLite file and ephemeral port, configured with each other as neighbor; helpers to stop and restart an agent on the same database)
    - File: `src/__tests__/two-agent-smoke.test.ts`: the exactly-one smoke run of the two-node scenario: `POST /messages` on A for B; A holds a hop receipt issued by B; A's `GET /status` shows the row `done` and `queues.outgoing.done` equal to 1; B's `listPendingIncoming` returns exactly one row; B's `getBundle` equals the Bundle created on A
    - No browser-based test
    - Depends on: 13.3, 3.3
    - _Requirements: 10.1, 10.2, 10.16_

  - [x] 15.2 Write two-agent delivery scenarios
    - File: `src/__tests__/two-agent-delivery.test.ts`
    - B stopped while a message is created on A: row stays `pending` with increasing `attemptCount`; after B starts the row reaches `done`
    - Same Bundle posted twice to B: both 200, second `duplicate: true`, same Hop_Receipt, one incoming row, one stored receipt
    - B answers 4xx other than 408 and 429: A's row becomes `failed` without further attempts; 408, 429 and 503: row returns to `pending`
    - B does not respond within `sendTimeoutMs`: transport returns `timeout` and the row returns to `pending`
    - Stub neighbor answers with wrong `messageId`, wrong `issuingNodeId` or `receiptType` `destination`: row never reaches `done`
    - Stub neighbor answers 301, 302, 303, 307, 308 with a `Location` header: row `failed`, zero requests at the second stub
    - Depends on: 15.1
    - _Requirements: 10.3, 10.4, 10.6, 10.7, 10.9, 10.34_

  - [x] 15.3 Write two-agent reliability scenarios
    - File: `src/__tests__/two-agent-reliability.test.ts`
    - Receiver stored a Bundle but `appendDeliveryReceipt` failed once: first response 500 `storage_error`; the sender retries; second response 200 `duplicate: true` with a valid Hop_Receipt; one message row on B
    - Sender-side `appendForwardingHistory` and final `updateOutgoingState` failing once: row reaches `done` without a second HTTP send
    - Unprotected stuck entry whose `unsettledPasses` reaches 3 (creating pass = 1, recovery in pass 3): no send while unsettled, recovery only when idle, resend afterward, B reports `duplicate: true` and keeps one row
    - Protected entry stuck for more than 3 failing passes (every failed pass logged at error level from the first): `recoverInFlight` never called, B receives no second request, row reaches `done` once writes succeed
    - Depends on: 15.1
    - _Requirements: 10.10, 10.11, 10.18, 10.25, 10.26, 10.27_

  - [x] 15.4 **[USES listOutgoing]** Write process-restart and crash-recovery tests
    - File: `src/__tests__/restart-recovery.test.ts`
    - Real temp-file SQLite with a Storage wrapper failing chosen writes, using an `app.stop()` and `createApp()` cycle (and a killed child process for at least one crash point)
    - Row `in_flight` with no valid matching receipt: after restart it is sent
    - Crash after Receipt_Persistence and crash after History_Persistence: restart reconstructs a protected entry from `listOutgoing` and `getDeliveryReceipts`, `recoverInFlight` not called while Settlement fails, the stub neighbor receives zero requests for that `messageId`, the row ends `done` with exactly one forwarding history row and the stored receipt unchanged
    - Receipt from another issuer, `destination` receipt, receipt failing `validateDeliveryReceipt`, no receipt: treated as unprotected, reset by `recoverInFlight` once no protected entry remains, then resent
    - Mixed protected and unprotected rows with `updateOutgoingState` failing: startup succeeds, both rows stay `in_flight`, first pass retries settlement and sends nothing; after settlement the same pass recovers the unprotected row and sends it once
    - `GET /status` reports the same `done` and `failed` counts after restart on the same database
    - Depends on: 15.1
    - _Requirements: 6.1, 6.2, 6.3, 7.5, 10.5, 10.19, 10.28, 10.29, 10.30, 10.31, 10.33_

  - [ ]* 15.5 **[USES listOutgoing]** Write property test for crash-restart protection
    - File: `src/__tests__/p11-crash-restart.property.test.ts`
    - **Property 11: After a crash between receipt persistence and final settlement, restart reconstructs protection and never resends**
    - Generated `in_flight` rows, crash points and receipt sets (valid, wrong issuer, wrong type, wrong `messageId`, failing validation) on real temp-file storage with failure injection on `appendForwardingHistory`, `updateOutgoingState`, `listOutgoing`, `getDeliveryReceipts` and `recoverInFlight`; a model compares protected rows to seeded receipts
    - `numRuns: 100`
    - Depends on: 15.1
    - **Validates: Requirements 6.1, 6.2, 6.3, 6.4, 10.28, 10.29, 10.30, 10.31, 10.37, 12.7, 12.8, 12.9, 12.11, 12.12, 12.13, 12.14, 14.4, 16.1, 16.2, 16.3, 16.4, 16.5, 16.6, 16.7, 16.8, 16.9, 16.10, 16.11, 16.12**

- [x] 16. Documentation: relay-agent README
  - Create `nodes/relay-agent/README.md` describing: configuration options and defaults (CLI and environment), the three routes with example JSON requests and responses, the Error_Envelope and error codes, how to start two agents locally with `tsx` (key generation with the existing core `make-key` script, `--neighbor <nodeId>=<url>`), the at-least-once delivery semantics with idempotent receipt, startup recovery and shutdown exit codes (0, 1, 2)
  - State explicitly that a row in state `done` means the next hop stored the Bundle (hop-level receipt only), that no Destination_Receipt is produced in this phase, and that multi-hop forwarding is not implemented
  - Note that Neighbor URLs are not persisted (only NodeIds) and why
  - Do not claim features that do not exist (signing, encryption, forwarding, WebSocket)
  - Depends on: 13.3
  - Acceptance: every command in the README matches real script names and flags in `nodes/relay-agent/package.json` and `config.ts`
  - _Requirements: 11.5, 8.4, 1.8_

- [x] 17. Final checkpoint - Ensure all tests pass
  - Run `pnpm --filter @relaymesh/core build` first, then `pnpm typecheck`, `pnpm test` and `pnpm build` from the repository root
  - Confirm `packages/relaymesh-core` changes are limited to tasks 1.1 to 1.4 and that `nodes/relay-agent/package.json` adds only `fastify` and `tsx`
  - Ensure all tests pass, ask the user if questions arise.

## Notes

- Tasks marked with `*` are optional and can be skipped for a faster MVP. Core reliability tests (settlement, protected entries, startup recovery, shutdown, two-agent and restart tests) are not optional.
- Each task lists its dependencies, design reference and acceptance criteria, and references specific requirements for traceability. Tasks marked **[S1 CHANGE]** (1.1 to 1.4) are the only edits to `packages/relaymesh-core`. Tasks marked **[USES listOutgoing]** depend on the core checkpoint (task 2) and must not start before it passes.
- `Storage` calls are synchronous. Injected clocks, recording loggers and the failing-storage wrapper (task 3.3) keep tests deterministic; real temp-file SQLite is used wherever restart or durability behavior is asserted.
- Open item for the user, `fast-check` in the relay agent: the property test tasks (4.4, 4.5, 5.7 to 5.10, 10.8 to 10.10, 15.5) import `fast-check`, which is a devDependency of `@relaymesh/core` only and is not resolvable from `nodes/relay-agent` under pnpm. Requirement 11.1 and design.md limit new relay-agent dependencies to `fastify` and `tsx`. These tasks are therefore optional and should be run only after the user approves adding `fast-check` as a devDependency of `nodes/relay-agent` (a one-line addition to task 3.1). The required tests above already cover the same behaviors with enumerated cases (receipt kind by crash point matrix in 15.4, failure schedules in 10.3 and 10.5). Property 8 (task 1.4) lives in core, where `fast-check` is already available.
- Property tests use `numRuns: 100` for pure and in-memory properties and `numRuns: 25` for properties that open SQLite files in core (task 1.4).
- Out of scope per scope-24h: WebSocket, CBOR, signing, encryption, forwarding, ACK generation, consumers of incoming rows, UI, Playwright, version-vector or conflict logic.

## Task Dependency Graph

```json
{
  "waves": [
    { "id": 0, "tasks": ["1.1"] },
    { "id": 1, "tasks": ["1.2", "1.3", "1.4"] },
    { "id": 2, "tasks": ["2"] },
    { "id": 3, "tasks": ["3.1"] },
    { "id": 4, "tasks": ["3.2", "3.3"] },
    { "id": 5, "tasks": ["3.4", "4.1", "5.1", "5.2", "5.3", "8.1"] },
    {
      "id": 6,
      "tasks": [
        "4.2", "4.3", "4.4", "4.5", "5.4", "5.5", "5.6", "5.7", "5.8", "5.9", "5.10",
        "6.1", "8.2", "9.1"
      ]
    },
    { "id": 7, "tasks": ["6.2", "9.2"] },
    { "id": 8, "tasks": ["7"] },
    { "id": 9, "tasks": ["9.3", "9.4", "10.1"] },
    { "id": 10, "tasks": ["10.2", "10.3", "10.4", "10.8", "10.9"] },
    { "id": 11, "tasks": ["10.5", "10.6", "10.10"] },
    { "id": 12, "tasks": ["10.7", "12.1"] },
    { "id": 13, "tasks": ["11"] },
    { "id": 14, "tasks": ["12.2", "13.1"] },
    { "id": 15, "tasks": ["13.2"] },
    { "id": 16, "tasks": ["13.3", "13.4", "13.5"] },
    { "id": 17, "tasks": ["14"] },
    { "id": 18, "tasks": ["15.1"] },
    { "id": 19, "tasks": ["15.2", "15.3", "15.4", "15.5", "16"] },
    { "id": 20, "tasks": ["17"] }
  ]
}
```
