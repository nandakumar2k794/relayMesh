# Design Document

## Overview

This design implements steering architecture §12 items 3 and 4 for one package, `nodes/relay-agent`: local message creation with a persistent outgoing queue, and direct (single-hop) node-to-node delivery over HTTP. It consumes `@relaymesh/core` (S1: protocol, identity, storage) only through the package's public entry point, and makes exactly one additive change to that package: `Storage.listOutgoing()` (Requirement 15).

A Relay_Agent is one Fastify HTTP process with one identity, one SQLite database (via `openStorage`), a `Receiver_API` (`POST /messages`, `POST /bundles`, `GET /status`), an `HTTP_Transport`, and a `Sender_Loop` that drains the outgoing queue. Every Hop_Receipt it issues or accepts proves only that an immediate neighbor durably stored a Bundle — not that the Bundle reached its destination. No forwarding, no signing/encryption, no ACK generation, and no consumer of incoming rows exist in this phase (all explicitly out of scope per the requirements Introduction).

Scope limits from `scope-24h`: JSON only, HTTP only (no WebSocket), no CBOR. Version vectors (owned by S1) are untouched here; this spec does not add conflict UI or resolution logic. The simulator is out of scope for this spec — it belongs to a later spec that drives multiple `relay-agent` processes.

## Architecture

```mermaid
graph TD
    subgraph "nodes/relay-agent"
        CFG[Config Module<br/>CLI + env parsing, defaults, validation]
        API[Receiver_API<br/>Fastify routes + error handler]
        BL[Bundle Builder<br/>POST /messages -> Bundle]
        RCV[Receive Pipeline<br/>POST /bundles ordered checks]
        LED[Outcome_Ledger<br/>in-memory Settlement tracking]
        SL[Sender_Loop<br/>poll, send, settle, recover]
        REC[Recovery Module<br/>reconstructProtectedEntries,<br/>guardedRecoverInFlight]
        TR[HTTP_Transport<br/>fetch + AbortController]
        NB[Neighbor_Registry<br/>in-memory NodeId -> URL]
        STATUS[Status Reader<br/>GET /status]
        MAIN[Agent Bootstrap<br/>startup orchestration]
        SD[Shutdown Coordinator<br/>owns Shutdown_Timeout and step order]
    end

    CORE[("@relaymesh/core<br/>openStorage, loadIdentity,\nvalidateBundle, printBundle,\nvalidateDeliveryReceipt")]

    MAIN --> CFG
    MAIN --> API
    MAIN --> SL
    MAIN --> SD
    SD --> SL
    SD --> API
    API --> BL
    API --> RCV
    API --> STATUS
    BL --> NB
    RCV --> NB
    MAIN --> REC
    SL --> REC
    REC --> LED
    SL --> TR
    SL --> LED
    SL --> NB
    STATUS --> NB

    BL -. enqueueOutgoing .-> CORE
    RCV -. getBundle, enqueueIncoming, appendDeliveryReceipt, getDeliveryReceipts .-> CORE
    SL -. getBundle, updateOutgoingState, listPendingOutgoing, appendDeliveryReceipt,\nappendForwardingHistory, recoverInFlight, listOutgoing .-> CORE
    STATUS -. listOutgoing, listPendingIncoming, getDeliveryReceipts .-> CORE
    REC -. listOutgoing, getDeliveryReceipts, validateDeliveryReceipt, recoverInFlight .-> CORE
    MAIN -. loadIdentity, openStorage, upsertNeighbor .-> CORE
    TR -->|HTTP POST /bundles| NEIGHBOR[(Neighbor Relay_Agent)]
```

Design rules this diagram encodes:

- `HTTP_Transport` contains no queue, storage or routing logic (Requirement 3.11); it is a send function `(bundle, neighborUrl, neighborNodeId, opts) -> TransportResult` with no side effects beyond the HTTP request.
- The `Sender_Loop` owns no shutdown timer. The `Shutdown Coordinator` owns `Shutdown_Timeout` and calls the loop's `stopScheduling()`, `drain(timeoutMs)` and `finalizeSettlement()` as three separate steps.
- The `Receive Pipeline` and `Bundle Builder` never call the transport; only the `Sender_Loop` does.
- Every call to `recoverInFlight` in the agent, at startup, in the running loop and at shutdown, goes through the Recovery Module's `guardedRecoverInFlight`. It never runs while a Sender_Operation is active (the guard takes an `isSenderActive` predicate and refuses with `sender_active` before any storage call) or while a receipt-protected entry exists, and the protection check reads persistent storage, not only the in-memory ledger.
- The `Outcome_Ledger` lives only inside the `Sender_Loop` module and is never read by `Status Reader` (Requirement 7.6, Requirement 12).
- `Neighbor_Registry` is in-memory, built once at startup from `Agent_Config`; `upsertNeighbor` persists only each Neighbor's NodeId (not its URL) to Node_Storage (S1 `NeighborRecordSchema` has no URL field).

## Module Layout (`nodes/relay-agent/src`)

```
src/
  config.ts            // Agent_Config type, parseConfig(argv, env) -> Result
  identity-storage.ts   // small wrapper: loadIdentity + openStorage + upsertNeighbor at startup
  neighbor-registry.ts  // NodeId -> base URL map, built from Agent_Config
  errors.ts            // ErrorEnvelope type, AgentError union, toEnvelope()
  transport.ts         // HTTP_Transport: sendBundle(bundle, url, opts) -> TransportResult
  outcome-ledger.ts    // Ledger_Entry type, OutcomeLedger class (create/retire/status)
  sender-loop.ts       // SenderLoop class: start/stop/runPass (uses transport + ledger)
  recovery.ts          // reconstructProtectedEntries, guardedRecoverInFlight, runStartupRecovery (storage + ledger only)
  receive-pipeline.ts  // handleIncomingBundle(storage, localNodeId, body) -> RouteResult
  message-builder.ts   // buildBundle(localNodeId, neighbors, body) -> Bundle | invalid
  status.ts            // buildStatus(storage, neighbors, localNodeId) -> StatusBody
  routes.ts            // Fastify route registration, wires modules to HTTP
  shutdown.ts          // createShutdownCoordinator(deps) -> { shutdown(): Promise<ShutdownResult> }
  app.ts               // createApp(config): Promise<{ ok: true; app } | { ok: false; error }> (async, awaits loadIdentity) — composition root
  index.ts             // CLI entry: parseConfig(process.argv, process.env), createApp, listen
  __tests__/
    ...
```

This satisfies Requirement 11.4 (storage calls, transport, route handlers and config parsing stay in separate modules) and coding-standards §3 (separate domain logic from infrastructure, no circular dependencies). `index.ts` is the only module that touches `process.argv`, `process.env`, `process.exit`, and signal handlers, so `app.ts` stays testable without process-level side effects — directly supporting Requirement 14.10 (an explicit `stop()` usable from tests without a signal).

Everything imports only from `@relaymesh/core`'s public entry point (`import { ... } from "@relaymesh/core"`), never from `packages/relaymesh-core/src/...` paths (Requirement 11.3).

## Components and Interfaces

### 1. Config module (`config.ts`)

```ts
export interface NeighborConfig { nodeId: NodeId; url: string }

export interface AgentConfig {
  port: number;
  dbPath: string;
  keyFilePath: string;
  neighbors: NeighborConfig[];
  sendTimeoutMs: number;
  pollIntervalMs: number;
  backoffBaseMs: number;
  backoffMaxMs: number;
  maxAttempts: number;
  shutdownTimeoutMs: number;
}

export type ConfigError = { field: string; message: string };
export type ConfigResult = { ok: true; value: AgentConfig } | { ok: false; errors: ConfigError[] };

export function parseConfig(argv: string[], env: NodeJS.ProcessEnv): ConfigResult;
```

`parseConfig` is a pure function of `argv`/`env` (Requirement 1.1–1.4): it never reads identity or storage, so it is unit-testable without touching disk. CLI values win over env values per field (Requirement 1.2). Defaults are applied before validation (Requirement 1.3). Validation covers every condition in Requirement 1.4, including Neighbor URL scheme, Neighbor NodeId format (via `validateNodeId` from core), a Neighbor NodeId equal to the (not-yet-loaded) local node id — this specific check is deferred to `app.ts` after `loadIdentity` succeeds, since the local node id is not available inside `parseConfig`. `index.ts` prints all `ConfigError`s and exits 1 on failure (Requirement 1.4).

### 2. Neighbor registry (`neighbor-registry.ts`)

```ts
export interface NeighborRegistry {
  get(nodeId: NodeId): NeighborConfig | undefined;
  all(): NeighborConfig[];
}
export function createNeighborRegistry(neighbors: NeighborConfig[]): NeighborRegistry;
```

A plain in-memory `Map`. `app.ts` calls `storage.upsertNeighbor({ nodeId })` for every entry at startup (Requirement 1.7); the base URL is never persisted because `NeighborRecordSchema` has no URL field (S1 Compatibility Finding 5) — this is intentional, not an omission, and is called out in the agent README (Requirement 11.5).

### 3. Message builder (`message-builder.ts`) — serves `POST /messages`

```ts
export interface CreateMessageRequest {
  destinationNodeId: string;
  payload: JsonValue;
  priority?: Priority;
  ttlMs?: number;
  hopLimit?: number;
}
export type BuildBundleResult =
  | { ok: true; bundle: Bundle; nextHopNodeId: NodeId }
  | { ok: false; code: "invalid_request"; issues: ValidationIssue[] }
  | { ok: false; code: "no_direct_neighbor" };

export function buildBundle(
  localNodeId: NodeId,
  neighbors: NeighborRegistry,
  now: number,
  body: unknown,
): BuildBundleResult;
```

Field allow-list, default application (`priority` "NORMAL", `ttlMs` 86400000, `hopLimit` 8), and `validateBundle` on the constructed object all happen here (Requirement 2.1, 2.4). The destination-is-a-neighbor check (Requirement 2.5) happens before constructing the full response but the Bundle itself is built first since the error path (2.4) takes priority per the Acceptance Criteria ordering; the route handler calls `buildBundle` which internally checks shape first, then neighbor membership, matching Requirement 2's criteria order (2.4 before 2.5).

The route handler (`routes.ts`) then calls `storage.enqueueOutgoing(bundle, nextHopNodeId)` and maps the result: `duplicate: false` → 201 (Requirement 2.3); `duplicate: true` → 500 `internal_error`, since a freshly generated UUID colliding is unexpected (Requirement 2.8); storage error → 500 `storage_error`, `retryable: true` (Requirement 2.6).

### 4. Receive pipeline (`receive-pipeline.ts`) — serves `POST /bundles`

```ts
export type ReceiveOutcome =
  | { kind: "accepted"; receipt: DeliveryReceipt; duplicate: boolean; status: 200 }
  | { kind: "rejected"; status: number; code: string; issues?: ValidationIssue[] };

export function handleIncomingBundle(
  storage: Storage,
  localNodeId: NodeId,
  now: number,
  body: unknown,
): ReceiveOutcome;
```

This function implements the fixed check order of Requirement 4.1 exactly, performing **no** write until every check preceding a write has passed:

1. `validateBundle(body)` → on failure: 400 `invalid_bundle` (4.2).
2. `bundle.destinationNodeId === localNodeId` → on failure: 422 `not_destination` (4.3).
3. `storage.getBundle(bundle.messageId)`:
   - storage error → 500 `storage_error` (4.4).
   - a stored Bundle exists:
     - `printBundle(stored) === printBundle(bundle)` → duplicate path: recover-or-issue Hop_Receipt (Requirement 13.4/13.5), respond 200 `{ receipt, duplicate: true }`, **skip** kind/expiry/hop-limit (4.5, 4.6, 13.11).
     - otherwise → 409 `message_id_conflict`, `retryable: false`, no write (4.7).
   - no stored Bundle (new `messageId`):
     - `kind === "ACK"` → 422 `unsupported_kind` (4.8).
     - `expiresAt <= now` → 410 `expired` (4.9).
     - `hopCount >= hopLimit` → 422 `hop_limit_exceeded` (4.10).
     - else → `storage.enqueueIncoming(bundle)`:
       - error → 500 `storage_error`, no receipt (4.14).
       - `{ duplicate: false }` → issue Hop_Receipt (new), respond 200 `{ receipt, duplicate: false }` (4.11, 4.12).
       - `{ duplicate: true }` (race, Requirement 4.13) → re-call `getBundle`, then re-run **only** the equality/conflict branch above (no re-check of kind/expiry/hop-limit); a missing Bundle or a second storage error on this path is a 500 `internal_error`/`storage_error`.

Bundle equality is `printBundle` string equality over every field (Requirement 4.6); `printBundle` is imported unmodified from core, so no new canonicalization logic is written here.

Hop_Receipt issuance/recovery (Requirement 13) is one helper shared by both the "new" and "duplicate" branches:

```ts
function issueOrRecoverHopReceipt(
  storage: Storage,
  localNodeId: NodeId,
  messageId: MessageId,
  now: number,
): { ok: true; receipt: DeliveryReceipt } | { ok: false; code: "storage_error" };
```

It calls `getDeliveryReceipts(messageId)` first; if a `{ receiptType: "hop", issuingNodeId: localNodeId }` row exists, it is reused verbatim (Requirement 13.4). Otherwise it builds `{ messageId, receiptType: "hop", issuingNodeId: localNodeId, receiptTime: now }`, calls `appendDeliveryReceipt`, then re-reads with `getDeliveryReceipts` and returns the re-read row (Requirement 13.5) — never the locally-built object — so the response always reflects what storage actually holds (defending against a receipt row from a different concurrent call via the same `INSERT OR IGNORE` semantics, Requirement 13.9).

### 5. HTTP Transport (`transport.ts`)

```ts
export type TransportFailureReason =
  | "timeout" | "connection_error" | "aborted" | "invalid_receipt"
  | `http_${number}`;
export type TransportResult =
  | { ok: true; receipt: DeliveryReceipt; duplicate: boolean }
  | { ok: false; kind: "temporary" | "permanent"; reason: TransportFailureReason; code?: string }
  // Intentional shutdown abort. Not a send failure: no attempt is counted (see "Shutdown abort handling").
  | { ok: false; kind: "aborted_by_shutdown" };

export function sendBundle(
  bundle: Bundle,
  neighborUrl: string,
  neighborNodeId: NodeId,
  opts: {
    timeoutMs: number;
    signal?: AbortSignal;         // generic caller abort -> temporary "aborted" (Requirement 3.10)
    shutdownSignal?: AbortSignal; // owned by the Sender_Loop, fired only by drain() on Shutdown_Timeout
  },
): Promise<TransportResult>;
```

Implementation notes:

- Uses Node's built-in `fetch` + `AbortController` (Requirement 11.2). One internal `AbortController` drives the single underlying request. Three things can abort it: the `sendTimeoutMs` timer, the optional caller `signal` (Requirement 3.10) and the optional `shutdownSignal` (Requirement 3.12, 3.13, 14.3). Each source has its own listener that records an `abortCause` (`"timeout" | "caller" | "shutdown"`) **only if none is recorded yet**, then aborts the internal controller. During execution the first cause observed wins and later causes never overwrite it.
- **Pre-aborted signals (Requirement 3.15).** The listeners are attached in the order `shutdownSignal`, then `signal`. A signal that is already aborted records its cause immediately, so the precedence at start is shutdown > caller > timeout. The `sendTimeoutMs` timer is started only when no cause is recorded after both signals were inspected. A `timeoutMs` of 0 or less therefore cannot override a pre-aborted signal.
- Body is `printBundle(bundle)` sent with `Content-Type: application/json` and `redirect: "manual"`. Redirects are never followed.
- **Runtime behavior of `redirect: "manual"`.** Under Node's built-in `fetch` (undici) a 3xx answer is returned as a normal `Response` with its real `status` (301, 302, 303, 307, 308), its `Location` header and `type` `"basic"`. The `opaqueredirect` response type with status 0 exists only in browsers and is not produced by Node. The transport therefore inspects `response.status`, treats every 3xx as a **permanent** failure `http_<status>` (Requirement 3.6) and never reads `Location`, so the redirect target is never contacted. As a defensive guard only, a response with `type === "opaqueredirect"` or status 0 is also classified `permanent` with reason `http_0`. This guard is unreachable under Node and has no dedicated test beyond the pure `classify` table. The redirect response body is read under the same timeout as any other non-2xx body (to extract an Error_Envelope `code` when present, Requirement 3.6, 3.8), or cancelled with `response.body?.cancel()` when the status alone decides the outcome.
- Response classification is a pure, synchronously-testable sub-function `classify(status: number, parsedBody: unknown)` that returns a `TransportResult`, separated from the `fetch` call, so Requirement 3.5/3.6/3.7/3.8 (status-only classification, ignoring body `retryable`) is unit- and property-testable without a network. The table it implements:

| Response status | Classification | Reason |
|---|---|---|
| 200 with a valid hop receipt for this message and Neighbor | success | none |
| 2xx other than 200, or 200 with an invalid body or receipt | `temporary` | `invalid_receipt` |
| 3xx (any, including 301, 302, 303, 307, 308) | `permanent` | `http_<status>` |
| 408, 429, 5xx | `temporary` | `http_<status>` |
| any other 4xx | `permanent` | `http_<status>` |
| status 0 / `opaqueredirect` (browser-only guard) | `permanent` | `http_0` |

- **Peer-supplied Error_Envelope `code` validation (Requirement 3.14).** The `code` of a parseable Error_Envelope (an object with a string `message`, a boolean `retryable` and a `code` member) is peer-supplied data. It is accepted as the failure `code` only when it is a string of 1 to 64 characters from `A-Z a-z 0-9 _ - .` (`/^[A-Za-z0-9_.-]+$/`). A longer string, an empty string, a string with any other character and a non-string `code` all fall back to `http_<status>`. A body that is not an envelope yields no `code`. The `code` never affects the classification: the status alone decides, and the body's `retryable` field is still ignored (Requirement 3.5, 3.6).

- **Shutdown abort handling.** `fetch` or the body read throws when the internal controller aborts. The catch block maps the recorded `abortCause`: `"timeout"` gives `temporary` `timeout`; `"caller"` gives `temporary` `aborted`; `"shutdown"` gives `{ ok: false, kind: "aborted_by_shutdown" }`; no recorded cause (reset, refused, DNS, TLS) gives `temporary` `connection_error`. Normal timeout and connection-failure classification is unchanged, and a timeout that fired before the shutdown abort stays a `timeout`. The `Sender_Loop` treats `aborted_by_shutdown` as "no outcome": it does not increment `attemptCount`, creates no Ledger_Entry, computes no Backoff_Delay and records no failure (Requirement 5.16, 5.17, 14.3).
- **Abort versus a response that already arrived.** The abort cause is consulted only when `fetch` or the body read throws. If the full response (status line, headers and body) was received before the abort took effect, `sendBundle` evaluates it normally. A valid hop receipt is returned as `{ ok: true }` and the `Sender_Loop` settles it. It is never discarded because a shutdown abort fired later. An abort that interrupts the body read yields the outcome of the first recorded cause (`aborted_by_shutdown` when that cause is the shutdown), because no complete receipt exists then. A fully received response is never replaced by a later abort, and a later abort never overwrites an earlier recorded cause. The pure helper `resolveTransportOutcome(input: { responseCompleted: boolean; abortCause: AbortCause | undefined }): { evaluate: true } | { evaluate: false; result: TransportFailure | TransportShutdownAbort }` encodes this decision and is property-tested (Property 10). It returns `{ evaluate: true }` when `responseCompleted` is true. Otherwise it returns the failure for the recorded cause, and `connection_error` when no cause is recorded. The thrown error is not an input: every abort goes through the internal controller, which records its cause first, so a throw with no recorded abort cause is a network (`connection_error`) outcome.
- Any thrown error from `fetch` (abort, connection failure, DNS, TLS) is caught and mapped — the function never throws (3.9).
- 2xx-but-not-200, invalid JSON, schema failure (`validateDeliveryReceipt`), wrong `receiptType`, wrong `messageId`, or wrong `issuingNodeId` are **all** `invalid_receipt`, a **temporary** failure, not permanent (3.7) — notably including a `receiptType` of `"destination"` (Requirement 8.3).

### 6. Outcome Ledger (`outcome-ledger.ts`)

```ts
export type SettlementOpStatus = "pending" | "completed";
export interface LedgerEntry {
  messageId: MessageId;
  outcome:
    | { kind: "success"; receipt: DeliveryReceipt; nextHopNodeId: NodeId }
    | { kind: "failure"; patch: OutgoingStatePatch };
  ops: { receiptPersistence?: SettlementOpStatus; historyPersistence?: SettlementOpStatus; stateUpdate: SettlementOpStatus };
  unsettledPasses: number; // incremented once per pass this entry is unsettled after the pass's Settlement attempt; the creating pass counts as the first (0 at create(), 1 after a failed immediate attempt)
}

export class OutcomeLedger {
  create(entry: Omit<LedgerEntry, "unsettledPasses">): void;
  get(messageId: MessageId): LedgerEntry | undefined;
  entries(): LedgerEntry[];
  retire(messageId: MessageId): void;
  markOpCompleted(messageId: MessageId, op: "receiptPersistence" | "historyPersistence" | "stateUpdate"): void;
  isUnsettled(messageId: MessageId): boolean;
  /** True for a success entry whose receiptPersistence is "completed" and that is still unsettled. */
  isProtected(messageId: MessageId): boolean;
  hasProtected(): boolean;
}
```

A **protected entry** is an unsettled success entry whose `receiptPersistence` is `completed`. A valid Hop_Receipt is already durably stored for it, so the Bundle must never be sent again from this process while the entry exists. Only `receiptPersistence` can mark an entry protected, and a protected entry never becomes unprotected. It leaves the ledger only by completing Settlement (or by process exit).

**The ledger is not the source of truth for protection.** It is in-memory and a crash discards it, while the Hop_Receipt row in Node_Storage survives. An empty ledger at startup therefore does not prove that no receipt-protected message exists. The Recovery Module rebuilds protected entries from persistent storage (next section) before any `recoverInFlight` call. A reconstructed entry is an ordinary success entry created with `ledger.create`, with `receiptPersistence: "completed"`, `historyPersistence: "pending"` and `stateUpdate: "pending"`, so every rule for protected entries applies to it unchanged.

### 6a. Recovery Module (`recovery.ts`)

Uses only real exports: `Storage.listOutgoing`, `Storage.getDeliveryReceipts`, `validateDeliveryReceipt`, `Storage.recoverInFlight`, plus the `OutcomeLedger` above. Settlement itself stays in the Sender_Loop (`appendForwardingHistory`, `updateOutgoingState`, `appendDeliveryReceipt`).

```ts
export type RecoveryScanError = {
  step: "listOutgoing" | "getDeliveryReceipts";
  kind: StorageError["kind"];
  messageId?: MessageId; // set for getDeliveryReceipts failures
};
export interface ReconstructResult {
  protectedCreated: number;   // entries newly added to the ledger by this scan
  protectedTotal: number;     // all protected entries in the ledger after the scan
  unprotectedInFlight: number; // in_flight rows with no valid receipt from their next hop
}

/**
 * Scans persistent storage for in_flight rows whose Hop_Receipt is already stored and adds one protected
 * success Ledger_Entry per such row. Read-only against storage. Idempotent: a row that already has a ledger entry is skipped.
 */
export function reconstructProtectedEntries(
  storage: Storage, ledger: OutcomeLedger, clock: () => number, log: Logger,
): { ok: true; value: ReconstructResult } | { ok: false; error: RecoveryScanError };

export type GuardedRecoveryResult =
  | { ran: true; recovered: number }
  | { ran: false; reason: "sender_active" | "protected_entries" | "scan_error" | "recover_error"; error?: RecoveryScanError | StorageError["kind"] };

/**
 * The only function in the agent that calls storage.recoverInFlight().
 * Evaluation order:
 * 1. If isSenderActive() is true, return ran:false (sender_active) with ZERO storage calls: no listOutgoing, no getDeliveryReceipts, no recoverInFlight.
 * 2. reconstructProtectedEntries; a scan error means ran:false (scan_error), recoverInFlight is not called.
 * 3. If ledger.hasProtected(), ran:false (protected_entries), recoverInFlight is not called.
 * 4. Otherwise call storage.recoverInFlight(); an error means ran:false (recover_error); success returns ran:true with the recovered count.
 * `isSenderActive` is required, so the rule "no global recoverInFlight while a Sender_Operation is active" (Requirement 12.11)
 * is enforced inside this function and not left to each caller.
 */
export function guardedRecoverInFlight(
  storage: Storage, ledger: OutcomeLedger, clock: () => number, log: Logger,
  isSenderActive: () => boolean,
): GuardedRecoveryResult;
```

**Predicate passed by each caller.** A Sender_Operation is a transport call or a Settlement, which is what `SenderLoop.isActive()` reports. The recovery steps themselves are not Sender_Operations. This adds no behavior; it makes the existing "no Sender_Operation active" precondition checkable inside the guard.

| Caller | `isSenderActive` argument | Why it is false when the call happens |
|---|---|---|
| `runStartupRecovery` | `() => false` | The Sender_Loop has not been started (`sender.start()` is the last startup step), so no Sender_Operation can exist. |
| Loop step 2 (`safeRecoveryStep`) and step 2b | `() => isActive()` (the loop's own predicate) | The call runs between operations: the step 1 Settlement has ended and step 3 has not begun. The recovery step is not counted as an operation, so the predicate means "no OTHER Sender_Operation is active". It is true only if a transport call or Settlement is somehow still in progress, and then the guard refuses with `sender_active` and the pass retains and logs. |
| `finalizeSettlement` | `() => isActive()` | `finalizeSettlement` refuses before any work while `isActive()`. After `drain` has resolved the predicate is false. The guard re-checks it as a second line of defense. |

```ts
/** Startup orchestration, called by App.start() before listen. Steps 1 to 6 of "Startup sequence". */
export function runStartupRecovery(deps: {
  storage: Storage; ledger: OutcomeLedger; sender: Pick<SenderLoop, "retrySettlement" | "markRecoveryDeferred">;
  clock: () => number; log: Logger;
}): { ok: true; recoveryDeferred: boolean } | { ok: false; error: string }; // ok:false means exit code 1
```

**Reconstruction rule (`reconstructProtectedEntries`; Requirement 16.2, 16.3, 16.10, 16.11, 16.12).**

1. Call `storage.listOutgoing()`. On error return `{ ok: false, error: { step: "listOutgoing", kind } }`.
2. Keep only rows whose `state` is `in_flight`.
3. For each such row, if the ledger already holds an entry for the `messageId`, skip it (an existing protected entry is counted in `protectedTotal`).
4. Otherwise call `storage.getDeliveryReceipts(row.messageId)`. On error return `{ ok: false, error: { step: "getDeliveryReceipts", kind, messageId } }` without touching the ledger further. A partial scan result is never used to justify a `recoverInFlight` call.
5. Among the returned receipts find the first (in returned order) for which `validateDeliveryReceipt(receipt).ok` is true, `receiptType === "hop"`, `receipt.messageId === row.messageId` and `receipt.issuingNodeId === row.nextHopNodeId`. This is the same acceptance test the transport applies to a live response (design section 5).
6. If one exists, call `ledger.create` with `outcome: { kind: "success", receipt, nextHopNodeId: row.nextHopNodeId }` and `ops: { receiptPersistence: "completed", historyPersistence: "pending", stateUpdate: "pending" }`. The forwarding `forwardTime` used later by History_Persistence is `clock()` at reconstruction. Storage keeps the first history row (`INSERT OR IGNORE`), so a history row that was already written before the crash is left unchanged.
7. If none exists, the row is **unprotected** and no entry is created.

**What counts as unprotected.** An `in_flight` row with no stored receipt, or whose stored receipts are all unusable: wrong `receiptType` (`destination`), a different `issuingNodeId` (not the row's `nextHopNodeId`), a different `messageId`, or an object that fails `validateDeliveryReceipt`. Such a row is treated like any crash leftover: `recoverInFlight` resets it to `pending` and the Bundle is resent, and the receiver's duplicate handling keeps that safe. A `getDeliveryReceipts` call that returns a storage error is different: the row's protection status is unknown, so it is not treated as unprotected (see "Failure of the scan").

**Failure of the scan.** If `listOutgoing` or any `getDeliveryReceipts` call fails, protection cannot be ruled out. At startup this fails startup with exit code 1 and `recoverInFlight` is never called. In the running loop and at shutdown it is the "retain, log, no recovery" outcome of row 6 in the decision table.

A failure entry has only `stateUpdate` (Requirement 12.2). The `patch`/`receipt` is computed exactly once at `create()` time and never recomputed on retry (Requirement 12.5) — this is what makes a repeated `State_Update` call idempotent (it always rewrites the same `attemptCount`/`nextAttemptAt`/`state` values) and what guarantees `attemptCount` is incremented exactly once per failed send regardless of how many Settlement retries follow.

### 7. Sender Loop (`sender-loop.ts`)

```ts
export class SenderLoop {
  constructor(deps: {
    storage: Storage; neighbors: NeighborRegistry; ledger: OutcomeLedger;
    transport: typeof sendBundle; clock: () => number;
    config: Pick<AgentConfig, "sendTimeoutMs" | "pollIntervalMs" | "backoffBaseMs" | "backoffMaxMs" | "maxAttempts">;
    log: Logger;
  });
  /** Arms the pass timer. Called only after Fastify is listening (see Startup sequence). */
  start(): void;
  /** Synchronous. Runs pass step 1 only (Settlement retry of every unsettled ledger entry). Never calls the transport.
   *  Used by startup recovery for reconstructed protected entries, and as step 1 of runPass. */
  retrySettlement(): void;
  /** Called once by startup when global recovery was skipped because protected entries remained.
   *  Sets `recoveryDeferred`, which makes the pass run the deferred-recovery step (step 2b). */
  markRecoveryDeferred(): void;
  /** Synchronous and idempotent. Clears the timer and sets the scheduling-stopped flag: no new pass and no new row starts.
   *  Does not wait for, and does not abort, active work. */
  stopScheduling(): void;
  /** Waits until the active Sender_Operation (if any) has ended. `timeoutMs` is supplied by the caller; the loop owns no
   *  shutdown timer or config of its own. When the wait exceeds `timeoutMs`, the loop fires its internal shutdown
   *  AbortSignal (passed to the transport as `shutdownSignal`) and then waits for the aborted send to return, which it
   *  does promptly. A Settlement in progress is synchronous and is never interrupted. */
  drain(timeoutMs: number): Promise<DrainResult>;
  /** Separate final step, valid only after drain() resolved. Retries Settlement once, then runs the shutdown variant of
   *  Safe_Recovery (see "Safe_Recovery"). Synchronous, because every Node_Storage call is synchronous. */
  finalizeSettlement(): FinalizeResult;
  isActive(): boolean; // a transport call or a Settlement is in progress
  runPass(): Promise<void>; // exposed for deterministic tests (manual clock)
}

export interface DrainResult { forcedAbort: boolean } // true when the timeout expired and the active send was aborted
export interface FinalizeResult {
  refused: boolean;          // true when called while isActive(): nothing was done
  unsettledEntries: number;  // Ledger_Entries still unsettled after the final retry
  recoveryRan: boolean;      // whether recoverInFlight was called
  storageError: boolean;     // any Node_Storage error during the final step
}
```

`shutdownTimeoutMs` is deliberately absent from the loop's `config` pick. The **Shutdown Coordinator** (section 10) reads it from `Agent_Config` and passes the remaining budget to `drain`.

One pass, in order (Requirement 5.1, 12.6):

1. **Settlement retry** (`retrySettlement()`) — this is where protected entries retained or reconstructed at startup are settled on the loop's first pass (and on every later pass). For every `ledger.entries()` still unsettled, attempt the next `pending` op (Requirement 12.3/12.4): for a success entry, `appendDeliveryReceipt` → `appendForwardingHistory` → `updateOutgoingState({ state: "done" })`, stopping at the first error and leaving later ops `pending`; for a failure entry, `updateOutgoingState(patch)`. An entry with all ops `completed` is retired immediately. An entry still unsettled after this step has its `unsettledPasses` incremented and, in the same step, one error-level log is emitted for it (see "Pass counting and failure logging" below). Step 3 applies the same accounting to the immediate Settlement attempt of an entry created in that pass.
2. **Safe_Recovery step** — runs between the settlement retry and step 3, so no Sender_Operation is active (Requirement 12.8, 12.11); the loop passes `() => this.isActive()` to `guardedRecoverInFlight`, which refuses with `sender_active` if that is true. At this point `isActive()` is false, because `activeOperations` is held only inside `send()` and inside settlement operations, never across the pass; the predicate therefore means "no other Sender_Operation is active", and `sender_active` is a defensive refusal. It follows the decision table and pseudocode in "Safe_Recovery" below. It never retires a Protected_Entry (an entry whose `receiptPersistence` is `completed`): such an entry is completed only by the next Settlement retry. It never calls `recoverInFlight` except through `guardedRecoverInFlight`.
   **2b. Deferred-recovery step** — runs only while `recoveryDeferred` is set and the ledger has no unsettled entry. It calls `guardedRecoverInFlight` with the same `() => this.isActive()` predicate, which is likewise false at this point. On `ran: true` it clears `recoveryDeferred`, so the unprotected `in_flight` rows left by a skipped startup recovery become `pending` and step 3 sends them in this same pass. On `ran: false` (reason `sender_active`, `protected_entries`, `scan_error` or `recover_error`) it keeps the flag, logs the reason and sends nothing for those rows (they stay `in_flight`, so `listPendingOutgoing` does not return them). A successful `guardedRecoverInFlight` from any other call site also clears the flag.
3. **New sends** — `listPendingOutgoing()`, filter `nextAttemptAt <= now`, process one row at a time in the returned order (5.1, 5.12). A row whose `messageId` currently has an unsettled Ledger_Entry is skipped (Requirement 12.7 — never resend while a receipt awaits local settlement). For each eligible row:
   - look up the Bundle (`getBundle`) and the neighbor URL (registry by `nextHopNodeId`);
   - if the Bundle is missing/errored → record as a temporary failure (5.10);
   - if `nextHopNodeId` is not a configured neighbor → `updateOutgoingState({ state: "failed" })` directly, no Ledger_Entry, `attemptCount` unchanged, logged (5.9) — this path never calls the transport, so it does not interact with the ledger;
   - if the Bundle is already expired → `updateOutgoingState({ state: "failed" })` directly, same reasoning (5.8);
   - otherwise `updateOutgoingState({ state: "in_flight" })`, then call the transport. On an error updating to `in_flight`, skip the row this pass (5.2).
   - Before each row, and again before each `in_flight` update, check the scheduling-stopped flag; if set, start no further row.
   - A protected message is never sent: its row is `in_flight` (not returned by `listPendingOutgoing`) and its `messageId` has an unsettled ledger entry (skipped above). Two independent guards.
   - On transport success: create a success Ledger_Entry and immediately attempt its ops in order (same code path as step 1). If the entry is still unsettled after that immediate attempt, the creating pass counts as the first unsettled pass: `unsettledPasses` becomes 1 and the error-level log is emitted (see "Pass counting and failure logging"). This also applies when a shutdown abort fires after the complete response arrived (see "Shutdown abort handling").
   - On `aborted_by_shutdown`: create no Ledger_Entry, do not increment `attemptCount`, compute no `nextAttemptAt`, count no failure and log only `messageId` at info level. The row stays `in_flight`. The loop makes one best-effort targeted restore, `updateOutgoingState(messageId, { state: "pending" })`, which leaves `attemptCount` and `nextAttemptAt` unchanged. If that write fails or is skipped, the row stays `in_flight` and is restored by `finalizeSettlement()` (when no protected entry exists) or by the next start's `recoverInFlight`. The pass then ends without starting further rows.
   - On transport failure (`temporary` or `permanent`): compute `attemptCount + 1` and either a `pending` patch with `nextAttemptAt = now + backoffDelay(attemptCount+1)` or, if `attemptCount + 1 >= maxAttempts` (or the failure was permanent), a `failed` patch — create a failure Ledger_Entry and immediately attempt its op. If that op fails, the creating pass counts as the first unsettled pass, exactly as for a success entry.
   - An unexpected thrown exception at any point after the row became `in_flight` is caught and treated as a temporary failure with reason `internal_error` (5.15).

`backoffDelay(n) = Math.min(backoffBaseMs * 2 ** (n - 1), backoffMaxMs)` is a standalone pure function, unit- and property-tested against the worked example table in Requirement 5.

Scheduling: `start()` arms a timer that calls `runPass()` and, on completion, re-arms `Poll_Interval` ms later (5.12); it never overlaps two passes. `stopScheduling()` clears the timer and sets the flag, and `drain(timeoutMs)` is the only operation that waits for or aborts active work. Separating them lets the Shutdown Coordinator close Fastify between the two steps while an active send may still finish.

#### Safe_Recovery (corrected)

**Facts about `recoverInFlight` this section relies on.** It resets **every** `in_flight` row to `pending`, not one message, and leaves `attemptCount` and `nextAttemptAt` unchanged (S1 Compatibility Finding 7). While the process runs and no send is active, every `in_flight` row belongs to an Unsettled_Entry (Requirement 12.14). A call to `recoverInFlight` therefore resets exactly the rows of all unsettled entries, including any entry whose valid Hop_Receipt is already stored. One exception exists: after a startup that skipped global recovery (see "Startup sequence"), `in_flight` rows without a ledger entry may exist. These are unprotected crash leftovers, and `recoveryDeferred` is set while they exist.

**Invariant.** While a protected entry exists, the `Sender_Loop` neither calls `recoverInFlight`, nor retires that entry, nor calls the HTTP_Transport for its `messageId`. It retries that entry's remaining Settlement_Operations on every pass until they complete.

**Chosen approach: skip `recoverInFlight` while any protected entry exists.** Alternatives considered:

| Approach | Outcome | Verdict |
|---|---|---|
| A. Call `recoverInFlight` only when no protected entry exists | A protected row is never reset. Unprotected entries wait while a protected one is stuck. | Chosen |
| B. Call it always, then re-apply Settlement before any send | A stored receipt sits next to a `pending` row until the re-applied State_Update succeeds. If it fails, `GET /status` shows `pending` for a message whose receipt is stored, and a crash resends it. | Rejected: it creates the inconsistent state the correction forbids, to gain nothing |
| C. Reset single rows with `updateOutgoingState` | Targeted, but the requirements specify `recoverInFlight` plus `listOutgoing` as the recovery mechanism. | Rejected: departs from Requirement 12.9, 12.11 more than A |

A is the safest choice. Delaying an unprotected entry costs nothing: its row stays `in_flight`, nothing is lost and nothing is resent. A protected entry that cannot settle means Node_Storage is rejecting writes, in which case unprotected entries could not be settled either. The ledger skip in step 3 (Requirement 12.7) remains as a second line of defense. An empty ledger at process start proves nothing, because a crash discards the ledger but not the stored receipts. Startup therefore reconstructs protected entries from storage first, and `recoverInFlight` is allowed only when none remain (the same rule at startup, in the loop and at shutdown, enforced in one place by `guardedRecoverInFlight`).

**Maximum settlement-pass policy.** `Max_Settlement_Passes` is the exported constant `MAX_SETTLEMENT_PASSES = 3` in `sender-loop.ts`. It is not an `Agent_Config` field. It is only the recovery-eligibility threshold: it gates whether an *unprotected* entry may be retired through a recovery attempt. It is never an expiry for Settlement itself, it does not gate the Receipt_Probe (see row 3), and it does not suppress or delay error-level logging.

**Pass counting and failure logging (resolved decision; Requirement 12.8, 12.13).**

- **Counting.** The pass in which a Ledger_Entry is created and its first immediate Settlement attempt fails counts as the first unsettled pass. `unsettledPasses` is incremented exactly once per pass in which the entry is unsettled after that pass's Settlement attempt. The creating pass's attempt happens in step 3 and the later passes' attempts happen in step 1.
- **Eligibility.** At `unsettledPasses >= 3` an unprotected entry is eligible for the recovery attempt in that same pass, after the step 1 Settlement retry and before `listPendingOutgoing` (step 2), still subject to the decision table rows, the guard and the Receipt_Probe. Recovery eligibility therefore starts in pass 3, not pass 4.
- **Logging.** Every failed settlement pass is logged at error level, from the first failed pass, once for each entry that remains unsettled after that pass's Settlement attempt, for protected and unprotected entries alike, with exactly the fields `messageId`, `unsettledPasses` and `protected` (no payload, no exception message). The constant 3 never suppresses or delays this log. The per-operation `warn` logs may remain as they are.

Worked timeline for an unprotected success entry whose `appendDeliveryReceipt` keeps failing (clean probe, no protected entry anywhere):

| Pass | Where the Settlement attempt runs | Result | `unsettledPasses` | Error log | Recovery |
|---|---|---|---|---|---|
| 1 | step 3 (creating pass, immediate attempt) | fails | 1 | yes | not eligible (step 2 already ran) |
| 2 | step 1 retry | fails | 2 | yes | not eligible |
| 3 | step 1 retry | fails | 3 | yes | eligible now: step 2 runs the guarded recovery (rows 3 to 5) in this pass |
| 4 and later | step 1 retry | fails or succeeds | 4, 5, ... | yes while it fails | still considered each pass until retired or settled |

- Protected entry (receipt persisted): Settlement is retried on every pass with no upper bound, and `unsettledPasses` keeps counting. Every failed pass is logged at error level (see Logging above), from the first failed pass. Reaching 3 changes nothing for a protected entry. It is never retired by recovery, `recoverInFlight` is not called while it exists, it is never resent, and no send occurs.
- Unprotected entry: recovery is considered once an entry has `unsettledPasses >= 3`, under the table below. If recovery cannot establish a safe state, the entry is retained and Settlement retries continue. Every failed pass is still logged at error level.

**Decision table** (evaluated once per pass, after the Settlement retry, with no Sender_Operation active):

| # | Entry | `listOutgoing` shows | Other condition | Action |
|---|---|---|---|---|
| 1 | unprotected (failure, or success with `receiptPersistence` = `pending`) | the entry's intended final state | none | Retire the entry (`retireAfterSafeRecovery`). Log `messageId`. A Protected_Entry is never retired here, even when its row already shows `done`: the next idempotent Settlement retry (receipt, history, state operations) completes it and retires it normally (Requirement 12.9). |
| 2 | success, `receiptPersistence` = `completed` | anything else | none | Protected. Retain. Retry the remaining Settlement_Operations every pass. No `recoverInFlight`. No send (Requirement 12.11, 12.17). |
| 3 | success, `receiptPersistence` = `pending` | row `in_flight` | recovery is about to be considered (some entry has `unsettledPasses >= 3` and no protected entry exists), and `getDeliveryReceipts` shows a hop receipt from the next hop, returns an error or throws. The probe covers every such entry, regardless of its own `unsettledPasses`, because `recoverInFlight` resets ALL `in_flight` rows | Treat as protected for this pass. Retain every entry. No `recoverInFlight`. No send (Requirement 12.19). |
| 4 | success, `receiptPersistence` = `pending` | row `in_flight` | receipt probe clean, `unsettledPasses >= 3` (reached at the Settlement retry of pass 3, the creating pass counting as pass 1), no protected entry exists | Run `recoverInFlight` in that same pass, then `listOutgoing`. If the row is `pending`: retire, and the row is an ordinary pending row that may be resent (Requirement 12.10). Otherwise retain. |
| 5 | failure | row `in_flight` | `unsettledPasses >= 3` (pass 3 onward, the creating pass counting as pass 1), no protected entry exists | Run `recoverInFlight` in that same pass, then `listOutgoing`. If the row is `pending`: retire (Requirement 12.15). Otherwise retain. |
| 6 | any | any | `recoverInFlight` or `listOutgoing` returns an error, or the row is missing | Retain every entry. Log the error kind. No send. Repeat next pass (Requirement 12.18). |
| 7 | any | any | `unsettledPasses < 3` (pass 1 or 2, the creating pass counting as pass 1) | Retain. Retry Settlement next pass. The error-level log of the failed pass is still emitted. |
| 8 | none (startup skipped recovery, `recoveryDeferred` set) | `in_flight` rows without a ledger entry | ledger has no unsettled entry | Step 2b: `guardedRecoverInFlight`. On success the rows become `pending`, the flag clears, step 3 may send them. On any `ran: false` result retain, log, send nothing (Requirement 5.19, 12.14). |
| 9 | none | `in_flight` row with no valid hop receipt from its `nextHopNodeId` | startup or any `guardedRecoverInFlight` call | Unprotected. Reset to `pending` by `recoverInFlight` once no protected entry exists, then resent (Requirement 16.5, 16.10). |
| 10 | none (ledger empty or fully settled) | `in_flight` row left by a failed targeted restore (`aborted_by_shutdown`) | `finalizeSettlement` | `guardedRecoverInFlight(…, () => isActive())`, which itself refuses when a Sender_Operation is active (`sender_active`, zero storage calls) or any protected entry exists. On `ran: false` the row stays `in_flight` and the next startup recovers it (Requirement 5.17, 14.4, 16). |
| 11 | any | any | `isSenderActive()` is true when `guardedRecoverInFlight` is called | The guard returns `ran: false, reason: "sender_active"` with zero storage calls. Retain every entry, log the reason, send nothing, leave `recoveryDeferred` unchanged. Repeat on the next pass (Requirement 12.11). |

Rows 2 and 8 together state the startup rule: a protected entry blocks the global reset, unprotected rows wait in `in_flight` (nothing is lost, nothing is sent), and the first pass that has no protected entry recovers them.

"Intended final state" is `state: "done"` for a success entry. For a failure entry it is the stored patch (`state`, `attemptCount` and, for a `pending` patch, `nextAttemptAt`).

```mermaid
flowchart TD
    A[Pass start: retry Settlement of every unsettled entry] --> A2{Any unsettled entry?}
    A2 -->|no, final step| Z[guardedRecoverInFlight]
    Z --> ZS{isSenderActive?}
    ZS -->|yes| ZR[ran false, sender_active. Zero storage calls. Retain, log]
    ZS -->|no| ZP[Scan. Refuses if a protected entry exists or the scan fails. Otherwise recoverInFlight]
    A2 -->|no, running pass| Z2[Nothing to do here. Step 2b handles Recovery_Deferred]
    A2 -->|yes| B[listOutgoing]
    B -->|error| R1[Retain all, log, no send]
    B --> C{Unprotected entry whose row shows its intended final state?}
    C -->|yes| D[Retire entry. A protected entry is never retired here; the next Settlement retry completes it]
    C -->|no| G{Any entry with unsettledPasses >= 3, or finalize?}
    D --> G
    G -->|no| H[Retain, retry next pass]
    G -->|yes| E{Any protected entry?}
    E -->|yes| F[Retain all. No recoverInFlight. Continue Settlement next pass. Unprotected in_flight rows stay in_flight]
    E -->|no| P{Receipt probe of EVERY unsettled success entry with pending receipt and in_flight row: ambiguous?}
    P -->|yes| F
    P -->|no| I[recoverInFlight, then listOutgoing]
    I -->|error| R1
    I --> J{Row is pending?}
    J -->|yes| K[Retire entry; row may be resent]
    J -->|no| L[Retain, no send]
```

Pseudocode (design only):

```ts
function safeRecoveryStep(finalize: boolean): void { // no Sender_Operation active; finalize is true only from finalizeSettlement()
  const unsettled = ledger.entries().filter((e) => ledger.isUnsettled(e.messageId));
  if (unsettled.length === 0) {
    // An empty or fully settled ledger does not mean no row is in_flight. A failed targeted restore after
    // aborted_by_shutdown (Requirement 5.17) leaves one, and Requirement 14.4 requires Guarded_Recovery then.
    // guardedRecoverInFlight refuses with sender_active (zero storage calls), then re-scans storage and refuses while any protected entry exists.
    if (finalize) {
      const rec = guardedRecoverInFlight(storage, ledger, clock, log, isActive); // row 10; isActive is SenderLoop.isActive
      if (!rec.ran) log(rec.reason);                                   // row stays in_flight; next startup recovers it
    }
    return; // in a running pass, deferred recovery is step 2b, not this function
  }

  const before = storage.listOutgoing();
  if (!before.ok) { log(before.error.kind); return; }              // row 6
  for (const e of unsettled) {                                     // row 1: unprotected entries only
    if (!ledger.isProtected(e.messageId) && showsIntendedFinalState(before.value, e)) ledger.retireAfterSafeRecovery(e.messageId);
  }

  const left = ledger.unsettledEntries();
  const candidates = left.filter((e) => finalize || e.unsettledPasses >= MAX_SETTLEMENT_PASSES);
  if (candidates.length === 0) return;                             // row 7: unsettledPasses < 3 (the creating pass counted as 1); the gate only decides whether recovery is considered, never whether a failed pass is logged
  if (ledger.hasProtected()) return;                               // row 2

  for (const e of left) {                                          // row 3: probe EVERY left entry, not only candidates (recoverInFlight resets ALL rows)
    const row = before.value.find((r) => r.messageId === e.messageId);
    if (!row) { log("outgoing row missing"); return; }             // row 6: retain every entry
    if (row.state === "in_flight" && e.outcome.kind === "success" && e.ops.receiptPersistence === "pending" && receiptProbeIsAmbiguous(e)) return;
  }

  // Single call site of recoverInFlight. Re-scans storage (reconstructProtectedEntries) and refuses if any entry is protected.
  const rec = guardedRecoverInFlight(storage, ledger, clock, log, isActive); // resets ALL in_flight rows: safe, no operation active, none protected
  if (!rec.ran) { log(rec.reason); return; }                       // rows 2, 6, 11 (sender_active, scan or recover error, or newly protected)
  const after = storage.listOutgoing();
  if (!after.ok) { log(after.error.kind); return; }                // row 6
  for (const e of candidates) {
    const row = after.value.find((r) => r.messageId === e.messageId);
    if (!row || ledger.isProtected(e.messageId) || !ledger.isUnsettled(e.messageId)) continue; // never retire a Protected_Entry
    if (showsIntendedFinalState(after.value, e) || row.state === "pending") ledger.retireAfterSafeRecovery(e.messageId); // rows 4, 5
    // else retain; step 3 keeps skipping the messageId while the entry exists
  }
}
```

The Receipt_Probe is not gated by `Max_Settlement_Passes`. It runs whenever recovery is about to consider global `recoverInFlight` (at least one candidate, no protected entry), and it covers every unsettled success entry whose `receiptPersistence` is `pending` and whose row is `in_flight`, whatever that entry's own `unsettledPasses`. The pass gate only decides whether an unprotected entry may be retired through safe recovery.

`receiptProbeIsAmbiguous(e)` returns true when `getDeliveryReceipts(e.messageId)` fails, throws or already contains a hop receipt issued by `e.outcome.nextHopNodeId`. It guards against a `receiptPersistence` call that reported an error although the write took effect. In that case the next Settlement retry succeeds (`INSERT OR IGNORE`) and marks the operation `completed`, which turns the entry into a protected one.

**Shutdown variant (`finalizeSettlement`).** After `drain`, the loop retries Settlement once. It then runs `safeRecoveryStep(true)` with the pass gate lifted (the `unsettledPasses >= 3` condition is ignored, because the process is ending) but with every other rule unchanged. When no entry is unsettled, `safeRecoveryStep(true)` does not return early: it calls `guardedRecoverInFlight` so that a row left `in_flight` by a failed targeted restore, or by a deferred startup recovery, is restored (Requirement 5.17, 14.4). It clears `recoveryDeferred` on success. Every `recoverInFlight` call goes through `guardedRecoverInFlight(…, () => isActive())`, which also refuses with `sender_active` (zero storage calls) if a Sender_Operation is somehow active. While a receipt-protected entry remains unsettled, global `recoverInFlight` is **not** called: the protected row stays `in_flight` (leaving it `in_flight` when storage closes is acceptable), unprotected `in_flight` rows also stay `in_flight`, the entry counts as unsettled, and the exit code stays 2. The next startup does not blindly reset it: it reconstructs a protected entry from the persisted Hop_Receipt, settles it and never resends it. Unprotected rows are recovered by that startup's guarded `recoverInFlight` once no protected entry remains.

### 8. Status reader (`status.ts`)

```ts
export interface StatusBody {
  nodeId: NodeId;
  neighbors: { nodeId: NodeId; url: string }[];
  queues: {
    outgoing: { pending: number; in_flight: number; done: number; failed: number;
      rows: Array<OutgoingQueueRow & { receipts: DeliveryReceipt[] }> };
    incoming: { pending: number };
  };
}
export function buildStatus(
  storage: Storage, neighbors: NeighborRegistry, localNodeId: NodeId,
): { ok: true; value: StatusBody } | { ok: false; code: "storage_error" };
```

Built from exactly one `listOutgoing()` call (Requirement 7.2) — counts are tallied client-side by `state`, never read from the Outcome_Ledger (7.6) — plus one `listPendingIncoming()` call (7.3) and one `getDeliveryReceipts(messageId)` call per returned outgoing row (7.4), each row's receipts tagged with their `receiptType` and never phrased as "delivered" (7.7, 8.4). No private key material is ever included (7.9, 9.9) because `NodeIdentity`'s private material lives only in module-private WeakMaps inside core's identity module and is never passed to this function.

### 9. Error envelope (`errors.ts`)

```ts
export interface ErrorEnvelope {
  error: { code: string; message: string; retryable: boolean; issues?: ValidationIssue[] };
}
export function toEnvelope(code: string, message: string, retryable: boolean, issues?: ValidationIssue[]): ErrorEnvelope;
```

`routes.ts` registers a Fastify `setErrorHandler` and a `setNotFoundHandler` that funnel every error — including ones Fastify itself raises (body-too-large, invalid JSON, unsupported content-type, unknown route) — through `toEnvelope`, per the fixed status/code table in Requirement 9.2. `message` is always a short static or templated string built from known fields (error kind, field name) and never includes `payload`, a stack trace, or key material (9.4); nothing ever logs `bundle.payload` (9.6).

### 10. Agent bootstrap (`app.ts`, `index.ts`)

```ts
export interface App {
  fastify: FastifyInstance;
  /** Startup recovery (reconstruct protected entries, settle them, guarded recoverInFlight) -> listen -> sender.start(),
   *  in that order. Resolves ok or a startup error (exit code 1). */
  start(): Promise<{ ok: true } | { ok: false; error: string }>;
  /** Runs the Shutdown Coordinator and resolves with the exit code (0 or 2). Idempotent; tests call it without a signal. */
  stop(): Promise<0 | 2>;
  /** The full ShutdownResult `{ exitCode, causes }` of the last shutdown, or undefined before any shutdown. `stop()` returns only its exit code. */
  lastShutdownResult(): ShutdownResult | undefined;
}
/** Asynchronous because the core `loadIdentity` is asynchronous; every caller awaits it. */
export function createApp(config: AgentConfig, deps?: AppDeps): Promise<{ ok: true; app: App } | { ok: false; error: string }>;
```

#### Startup sequence

The Sender_Loop must not send before Fastify is listening. `await createApp(config)` therefore builds everything but starts nothing that sends; `App.start()` performs recovery, listens, and only then starts the loop.

```mermaid
sequenceDiagram
    participant IDX as index.ts
    participant APP as createApp / App
    participant ST as Node_Storage
    participant FY as Fastify
    participant SL as Sender_Loop

    IDX->>IDX: parseConfig(argv, env); on error print, exit 1
    IDX->>APP: await createApp(config)
    APP->>APP: await loadIdentity; reject Neighbor == Local_Node_Id (exit 1)
    APP->>ST: openStorage; upsertNeighbor per Neighbor (error: close storage, exit 1)
    APP->>FY: build Fastify, register routes and error handlers (not listening)
    APP->>SL: construct SenderLoop (not started)
    IDX->>APP: start()
    APP->>ST: listOutgoing()
    loop each in_flight row
        APP->>ST: getDeliveryReceipts(messageId)
    end
    alt listOutgoing or any getDeliveryReceipts error
        APP->>ST: close() (recoverInFlight NOT called)
        APP-->>IDX: error, exit 1
    end
    APP->>APP: reconstruct protected Ledger_Entry per row with a valid hop receipt from its nextHopNodeId
    APP->>SL: retrySettlement() (history, then state done; no transport call)
    alt protected entries remain unsettled
        APP->>SL: markRecoveryDeferred() (recoverInFlight SKIPPED, rows stay in_flight)
    else none remain
        APP->>ST: recoverInFlight() (log count)
        alt recoverInFlight error
            APP->>ST: close() (no sender work exists)
            APP-->>IDX: error, exit 1
        end
    end
    APP->>FY: listen({ port })
    alt listen fails
        APP->>FY: close() if needed
        APP->>ST: close() (sender never started, so no active sender work)
        APP-->>IDX: listen error code, exit 1
    end
    APP->>SL: start()
    IDX->>IDX: install SIGINT/SIGTERM handlers
```

Rules:

- Startup recovery (Requirement 16.1 to 16.9, 1.7, 6.1, 6.4) runs before `listen` because no Sender_Operation exists and Fastify is not listening, so no request handler runs either. The ledger starts empty, but an empty ledger does not prove that no receipt-protected message is in storage, so the global reset is **not** unconditionally safe. The steps are fixed:
  1. Call `listOutgoing()`. On error: fail startup, exit code 1, `recoverInFlight` not called.
  2. For every `in_flight` row call `getDeliveryReceipts(messageId)`. On any error: fail startup, exit code 1, `recoverInFlight` not called.
  3. For each row with a valid hop receipt (`validateDeliveryReceipt`, `receiptType` `hop`, matching `messageId`, `issuingNodeId` equal to the row's `nextHopNodeId`), create a protected success Ledger_Entry with `receiptPersistence` completed and History_Persistence and State_Update pending (`reconstructProtectedEntries`).
  4. Call `sender.retrySettlement()` once. Settlement is idempotent (`INSERT OR IGNORE` for history, a repeatable `UPDATE` for state).
  5. If no protected entry remains, call `recoverInFlight()` through `guardedRecoverInFlight(storage, ledger, clock, log, () => false)` (the sender is not started, so the predicate is constant false). Any `in_flight` row left is unprotected and becomes `pending`. A `recoverInFlight` error fails startup with exit code 1.
  6. If a protected entry remains (Settlement still failing), **skip** `recoverInFlight`, call `sender.markRecoveryDeferred()` and continue startup (listen, then `sender.start()`). The protected row stays `in_flight` and is not reset, not resent, and its recovery information stays in storage and in the ledger. Because global `recoverInFlight` would also reset it, unprotected `in_flight` rows stay `in_flight` too.
- **The first sender pass handles retained protected entries.** Pass step 1 (`retrySettlement`) retries them before anything else, step 2 never recovers while one exists, and step 3 sends nothing for them. When their Settlement finally completes, step 2b runs `guardedRecoverInFlight`, which recovers the unprotected rows, and step 3 then sends them. Startup does not exit with 2 for retained entries; that code belongs to shutdown.
- A startup failure after the ledger was populated (for example listen error) discards the in-memory ledger. This is safe: nothing was reset or sent, and the persisted receipts allow the next start to reconstruct again.
- `SenderLoop.start()` is the last startup step. A listen failure (for example `EADDRINUSE`) therefore never leaves a sender loop running.
- Unwind on any startup failure, in reverse order: no sender loop is running (it was never started, and `stopScheduling()` is called defensively), `fastify.close()` if Fastify was built, then `storage.close()` only after confirming `sender.isActive()` is false (always true on this path). The process then exits with code 1 and prints the error kind or listen error code. Key material is never printed. A `loadIdentity` failure prints only the sanitized error kind (for example `identity: not_found`, `invalid_key_file`, `io`, `key_mismatch`), never the key file path, the reason or the underlying cause; storage errors likewise print only the kind, never the database path.
- `index.ts` maps an unexpected error before the agent is running (config, `createApp`, `start`) to exit code 1, and an unexpected error during or after shutdown to exit code 2.
- SIGINT/SIGTERM handlers are installed after `start()` succeeds. A signal during startup uses Node's default behavior.

#### Shutdown Coordinator (`shutdown.ts`)

`createShutdownCoordinator({ fastify, sender, storage, shutdownTimeoutMs, clock, log })` owns the Shutdown_Timeout and the step order. The Sender_Loop knows nothing about it except the `timeoutMs` argument of `drain`.

```ts
export interface ShutdownResult { exitCode: 0 | 2; causes: string[] }
```

Fixed order (Requirement 14.5, restated with separate drain and finalize steps):

1. `sender.stopScheduling()`: no new pass, no new row.
2. `await fastify.close()`: stops accepting connections and waits for active requests. Route handlers run synchronous storage calls, so they end within one event-loop turn.
3. `await sender.drain(remainingMs)`, where `remainingMs = max(0, deadline - clock())` and `deadline = shutdownStart + shutdownTimeoutMs` (one budget for steps 2 and 3). On expiry the loop aborts the active send through `shutdownSignal`, and `DrainResult.forcedAbort` is `true`. The coordinator records cause `forced_abort`.
4. `sender.finalizeSettlement()`: one Settlement retry, then Safe_Recovery and deferred recovery as specified in the shutdown variant. Global `recoverInFlight` is never called while a receipt-protected entry remains unsettled (it goes through `guardedRecoverInFlight`, which also refuses with `sender_active` while a Sender_Operation is active; `finalizeSettlement` has already refused in that case). Such rows stay `in_flight` when storage closes, which is acceptable because the next startup reconstructs them from persisted receipts. The coordinator records causes `unsettled_entries` or `storage_error` as reported, so the exit code stays 2 while entries remain unsettled. A failing `listOutgoing` or `getDeliveryReceipts` scan skips recovery and records `storage_error`.
5. `storage.close()`, reached only after `drain` has resolved, so no Fastify handler and no Sender_Operation is running (Requirement 14.6). It runs even when earlier steps recorded causes (Requirement 14.8).

Exit code: 0 when `causes` is empty, otherwise 2 (Requirement 14.7, 14.8). Startup failure is 1 and is produced only by the startup sequence. A second SIGINT or SIGTERM during shutdown makes `index.ts` call `process.exit(2)` immediately, without further cleanup (Requirement 14.9). The next start's guarded startup recovery restores any unprotected `in_flight` row and reconstructs protection for the others.

```mermaid
sequenceDiagram
    participant SIG as index.ts (signal)
    participant SD as Shutdown Coordinator
    participant SL as Sender_Loop
    participant TR as HTTP_Transport
    participant FY as Fastify
    participant ST as Node_Storage

    SIG->>SD: SIGINT or SIGTERM (first signal)
    SD->>SL: 1. stopScheduling()
    SD->>FY: 2. close()
    FY-->>SD: closed
    SD->>SL: 3. drain(remainingMs)
    alt active send finishes in time
        SL-->>SD: DrainResult forcedAbort false (response settled normally)
    else Shutdown_Timeout expires
        SL->>TR: abort via shutdownSignal
        TR-->>SL: aborted_by_shutdown (no attempt counted, no Ledger_Entry)
        SL->>ST: best-effort updateOutgoingState pending (attemptCount, nextAttemptAt unchanged)
        SL-->>SD: DrainResult forcedAbort true
    end
    SD->>SL: 4. finalizeSettlement()
    SL->>ST: retry Settlement once; guardedRecoverInFlight (skipped while any protected entry remains; rows may stay in_flight)
    SL-->>SD: FinalizeResult
    SD->>ST: 5. close()
    SD-->>SIG: exit code 0 (no causes) or 2
    Note over SIG: A second signal at any point: exit(2) immediately
```

`stop()` in `app.ts` delegates to this coordinator, and tests call it directly without a signal (Requirement 14.10).

## Data Models

No new persisted entities. This spec reuses S1's `Bundle`, `DeliveryReceipt`, `NeighborRecord`, `OutgoingQueueRow`, `IncomingQueueRow` types verbatim (S1 Compatibility Finding 1) and adds only in-memory, process-lifetime types: `AgentConfig`, `NeighborRegistry`'s map, `LedgerEntry`, and the HTTP-facing DTOs (`CreateMessageRequest`, `StatusBody`, `ErrorEnvelope`) defined above. The only storage-layer change is additive (§ below).

### Additive core change: `Storage.listOutgoing()`

Per Requirement 15, `storage/types.ts` gains one method on the `Storage` interface:

```ts
listOutgoing(): StorageResult<OutgoingQueueRow[]>;
```

Implemented in `storage/bundle-ops.ts` immediately next to `listPendingOutgoing`, as a copy of its query with the `WHERE q.state = ?` clause and its bound parameter removed, keeping the same `JOIN messages m ... ORDER BY m.priority_rank ASC, q.next_attempt_at ASC, q.rowid ASC` and the same row-mapping shape:

```ts
function listOutgoing(): StorageResult<OutgoingQueueRow[]> {
  try {
    const rows = db
      .prepare(
        "SELECT q.message_id, q.next_hop_node_id, q.attempt_count, q.next_attempt_at, q.state " +
        "FROM outgoing_queue q JOIN messages m ON m.message_id = q.message_id " +
        "ORDER BY m.priority_rank ASC, q.next_attempt_at ASC, q.rowid ASC",
      )
      .all() as OutgoingRowRecord[];
    return storageOk(rows.map(toOutgoingQueueRow));
  } catch (err) {
    return storageErr(mapSqliteError(err, path));
  }
}
```

(`toOutgoingQueueRow` is the existing inline mapper, factored out so both functions share it — a pure refactor of duplicated mapping code within the same file, not a behavior change.) It is added to the function's returned object literal and to the `Storage` type export list, and reached through the existing `index.ts` named re-export of `Storage`/`OutgoingQueueRow` (no new export name is introduced, per Requirement 15.9). No table, column, or migration changes (15.8); `listPendingOutgoing` is untouched.

## Correctness Properties

*A property is a characteristic or behavior that should hold true across all valid executions of a system — essentially, a formal statement about what the system should do. Properties serve as the bridge between human-readable specifications and machine-verifiable correctness guarantees.*

### Property 1: Receiving a bundle converges to one stored copy regardless of repetition

*For any* valid Bundle whose `destinationNodeId` equals the receiver's `Local_Node_Id` and whose `expiresAt` is in the future at first receipt, posting it to `POST /bundles` any number of times from 1 to 5 (optionally advancing the clock past `expiresAt` after the first post) SHALL leave the receiver with exactly one `messages` row, one `incoming_queue` row, and one Hop_Receipt for that `messageId`, and every response SHALL be status 200 carrying that same Hop_Receipt (`duplicate` is `true` on every post after the first).

**Validates: Requirements 4.5, 4.6, 4.16, 10.14, 10.21, 13.4, 13.5, 13.7, 13.11**

### Property 2: A stored bundle rejects any content-differing resend with the same id

*For any* Bundle already stored under some `messageId`, and for any other Bundle that shares that `messageId` but differs in at least one field covered by `printBundle` (payload, `hopCount`, `priority`, or `kind` of `"ACK"`), posting the second Bundle to `POST /bundles` SHALL respond with status 409 and error code `message_id_conflict`, SHALL NOT change the stored Bundle, the incoming row count, or the receipt set, and SHALL NOT return a Hop_Receipt.

**Validates: Requirements 4.7, 4.8, 10.22, 13.12**

### Property 3: Validation order is respected under simultaneous failures

*For any* request body to `POST /bundles` that fails more than one of the ordered checks (schema, destination, existing-message lookup, then kind/expiry/hop-limit for a new id) at once, the response SHALL report exactly the failure of the earliest-ordered check that fails, and SHALL NOT write to Node_Storage.

**Validates: Requirements 4.1, 10.8, 10.17**

### Property 4: Sender outcome classification is a deterministic function of attempt count and configuration

*For any* non-negative `attemptCount`, positive `backoffBaseMs`, `backoffMaxMs >= backoffBaseMs`, and `maxAttempts >= 1`, classifying one temporary-failure event SHALL increment `attemptCount` by exactly 1 and SHALL yield `state: "failed"` with `nextAttemptAt` unchanged when the incremented count is at least `maxAttempts`, and otherwise SHALL yield `state: "pending"` with `nextAttemptAt` advanced by exactly `min(backoffBaseMs * 2^(incrementedCount - 1), backoffMaxMs)`.

**Validates: Requirements 5.5, 5.6, 5.7, 10.12**

### Property 5: Transport failure classification depends only on status code

*For any* HTTP status code and any JSON-or-not response body (including one with a `retryable` field contradicting the expected classification), the HTTP_Transport SHALL classify status 408, 429 and every 5xx as `temporary`, every other 4xx and every 3xx as `permanent` (the request is issued with `redirect: "manual"` and the actual 3xx response status is inspected, never followed), SHALL extract the Error_Envelope `code` only when the body parses as one and the `code` is a string of 1 to 64 characters from `A-Z a-z 0-9 _ - .` (any other `code` becomes `http_<status>`, without changing the classification), and SHALL NOT throw.

**Validates: Requirements 3.1, 3.5, 3.6, 3.7, 3.8, 3.9, 3.14, 10.6, 10.34**

### Property 6: Settlement operations complete in order and are never duplicated

*For any* sequence of up to `Max_Settlement_Passes` consecutive failing passes (the creating pass counting as the first) with storage-write failures injected on any subset of {Receipt_Persistence, History_Persistence, State_Update} for one send outcome, the Sender_Loop SHALL execute a success outcome's operations in the order Receipt_Persistence, History_Persistence, State_Update, SHALL never start an operation while an earlier one of the same entry is `pending`, SHALL mark the row `"done"` only once Receipt_Persistence has completed, and SHALL NOT issue a second HTTP_Transport call for that `messageId` while any operation remains `pending`, including once `unsettledPasses` has reached `Max_Settlement_Passes`. For every failing pass the Sender_Loop SHALL also emit exactly one error-level log per entry that remains unsettled, from the first failing pass, with the fields `messageId`, `unsettledPasses` and `protected`.

**Validates: Requirements 5.4, 5.13, 10.10, 12.3, 12.4, 12.7, 12.17**

### Property 9: A persisted Hop_Receipt protects its entry from retirement, recovery and resend

*For any* success outcome whose Receipt_Persistence completed, and *for any* schedule of failures injected into History_Persistence, State_Update, `listOutgoing`, `recoverInFlight` and `getDeliveryReceipts` over any number of passes (including more than `Max_Settlement_Passes` failing passes, the creating pass counting as the first), the Sender_Loop SHALL keep the Ledger_Entry until all its operations are `completed`, SHALL NOT call `recoverInFlight` while that entry exists, SHALL NOT call the HTTP_Transport for its `messageId`, SHALL log every failed pass for it at error level from the first failed pass (not only after `unsettledPasses` reaches `Max_Settlement_Passes`), and SHALL write the row `"done"` on the first pass in which the remaining operations succeed. *For any* success entry whose Receipt_Persistence is still `pending` and whose probe finds no stored hop receipt, retirement SHALL occur only after `recoverInFlight` succeeded and `listOutgoing` shows the row `"pending"`, or after `listOutgoing` shows the intended final state.

**Validates: Requirements 10.18, 10.26, 10.27, 10.38, 12.7, 12.8, 12.9, 12.10, 12.11, 12.13, 12.17, 12.18, 12.19**

### Property 10: A shutdown abort never becomes a failure, and a completed response is never discarded

*For any* combination of recorded abort cause (none, `timeout`, `caller`, `shutdown`, in any order of occurrence, where the first recorded cause wins) and any state of the response (not received, received completely, interrupted mid-body), `resolveTransportOutcome` SHALL return the settled result of the complete response when one was received, otherwise `aborted_by_shutdown` only when `shutdown` was the first recorded cause, `timeout` or `aborted` for the other first causes, and `connection_error` when no cause was recorded. An `aborted_by_shutdown` outcome SHALL leave `attemptCount` unchanged and SHALL create no Ledger_Entry.

**Validates: Requirements 3.3, 3.4, 3.10, 3.12, 3.13, 5.16, 5.17, 5.18, 10.35, 10.36, 14.3**

### Property 7: Status counts are consistent with raw outgoing/incoming queue state

*For any* sequence of message creations, sends, failures and restarts, the counts reported in `GET /status` under `queues.outgoing.{pending,in_flight,done,failed}` SHALL equal the count of rows in that state returned by `listOutgoing()` at the same instant, and `queues.incoming.pending` SHALL equal the length of `listPendingIncoming()`'s result, independent of the Outcome_Ledger's contents.

**Validates: Requirements 7.2, 7.3, 7.5, 7.6, 10.19**

### Property 8: `listOutgoing` reflects every row of its own database, in the documented order, across restarts

*For any* sequence of `enqueueOutgoing`/`updateOutgoingState` calls against an opened Node_Database, `listOutgoing()` SHALL return exactly the rows present in `outgoing_queue` in all four states, ordered by `priority_rank` ascending then `next_attempt_at` ascending then `rowid` ascending; closing and reopening the same database path SHALL yield the same rows and values; and a second, independently opened Node_Database SHALL never include rows from the first.

**Validates: Requirements 15.2, 15.4, 15.5, 15.6, 15.7**

### Property 11: After a crash between receipt persistence and final settlement, restart reconstructs protection and never resends

*For any* set of outgoing rows, any crash point in the success Settlement sequence of each row (before Receipt_Persistence, after Receipt_Persistence, after History_Persistence, after State_Update), and any subset of rows whose stored receipt is unusable (issued by a node other than `nextHopNodeId`, `receiptType` `destination`, or failing `validateDeliveryReceipt`), a restart with an empty ledger SHALL: reconstruct a protected entry for exactly those `in_flight` rows that have a valid hop receipt from their `nextHopNodeId`; make no HTTP_Transport call for those `messageId`s in any pass; never reset those rows to `pending`; and drive each of them to `done` with exactly one forwarding history row once Settlement writes succeed. Any `in_flight` row without a valid receipt SHALL be reset by `recoverInFlight` only after no protected entry remains, and SHALL then be resent. If `listOutgoing` or any `getDeliveryReceipts` call fails at startup, `recoverInFlight` SHALL NOT be called and startup SHALL fail with exit code 1. The same no-`recoverInFlight`-while-protected rule SHALL hold for repeated startup, loop and shutdown recovery attempts with injected Settlement failures.

**Validates: Requirements 6.1, 6.2, 6.3, 6.4, 10.28, 10.29, 10.30, 10.31, 10.37, 12.7, 12.8, 12.9, 12.11, 12.12, 12.13, 12.14, 14.4, 16.1, 16.2, 16.3, 16.4, 16.5, 16.6, 16.7, 16.8, 16.9, 16.10, 16.11, 16.12**

## Error Handling

All error handling funnels through two typed shapes already introduced above: `StorageResult`/the core `StorageError` union (consumed, never re-thrown) and the agent's own `ErrorEnvelope`. Rules enforced across every module:

- **No module throws across an async boundary without being caught.** `HTTP_Transport` never throws (Requirement 3.9); the `Sender_Loop` wraps per-row processing in try/catch and converts an unexpected exception to a temporary `internal_error` outcome (5.15) rather than crashing the loop or the process.
- **Every Node_Storage error is mapped to a typed response, never retried silently inside a route handler.** A storage error during `POST /messages`, `POST /bundles` or `GET /status` always becomes a 500 `storage_error` with `retryable: true` (2.6, 4.4, 4.14, 7.8); the sender's own storage errors are logged and handled per Requirement 5.10/5.11/12.18, not surfaced to any HTTP client.
- **Startup and shutdown failures exit the process with a documented code** (1, for startup validation/identity/storage/listen failures; 2, for a forced-abort or incomplete settle-and-recover shutdown; 0 for a clean shutdown) so an external process supervisor can distinguish configuration problems from transient trouble.
- **Recovery never runs blind (Requirement 12.11, 12.18, 16.8).** A failing `listOutgoing` or `getDeliveryReceipts` call means protection is unknown. At startup this fails startup (exit code 1, storage closed, `recoverInFlight` not called). In the loop it retains all entries, logs the error kind and `messageId`, and retries next pass. At shutdown it skips recovery and records `storage_error` (exit code 2).
- **Unusable receipts are not errors.** A stored receipt with the wrong issuer, wrong type or failing `validateDeliveryReceipt` makes the row unprotected and is logged at warn level with `messageId` only. A storage error while reading receipts is an error (above).
- **A protected entry that cannot settle is retained.** The row stays `in_flight`, the entry stays in the ledger, nothing is resent or reset, and every failed pass logs the error at error level from the first failed pass, with `messageId`, `unsettledPasses` and `protected` (an unprotected entry is logged the same way; `Max_Settlement_Passes` only gates recovery eligibility). Startup continues (listen, sender start) with `recoveryDeferred` set. Shutdown exits with code 2.
- **Fastify-level errors are normalized.** The custom error handler and not-found handler (errors.ts + routes.ts) guarantee that *every* non-2xx response — even one Fastify raises before a route handler runs — is a valid `ErrorEnvelope` with `Content-Type: application/json` (Requirement 9.1, 9.2).
- **No sensitive data crosses an error boundary.** `message` strings are built from known, bounded fields only (error kind, field path) — never `payload`, stack traces, or key material (9.4, 9.6, 7.9); this is enforced by construction (the functions that build envelopes never receive the Bundle `payload` or the `NodeIdentity`'s private material as an argument).
- **Partial writes never happen.** Every Node_Storage write that must be all-or-nothing already is, inside S1 (`enqueueOutgoing`/`enqueueIncoming`). Where S1 offers no cross-call transaction (Settlement_Operations), the agent's own Outcome_Ledger is the compensating mechanism (Requirement 12), not a retried multi-statement transaction.

## Testing Strategy

**Unit tests** (Vitest, no network, no real HTTP server):

- `config.ts`: every validation failure in Requirement 1.4 (one test per invalid field), CLI-over-env precedence, defaults.
- `transport.ts`: `classify(status, body)` pure function — table-driven unit tests for every status class in Requirement 3, plus the dedicated Property 5 test below.
- `outcome-ledger.ts`: create/retire/markOpCompleted semantics, `isUnsettled`, `unsettledPasses` increment (the creating pass's failed immediate attempt gives 1, each later failed retry adds 1).
- `message-builder.ts`: default application, field allow-list rejection, neighbor-membership check.
- `errors.ts`/Fastify integration: each documented Fastify-level mapping (invalid JSON, oversized body, unknown route, unsupported content type).
- `storage/bundle-ops.ts` (core, Requirement 15.10): `listOutgoing` returns all four states; ordering; empty queue; `listPendingOutgoing` still filters to `pending` only; the existing `public-api` test gains a check that `listOutgoing` is present on the object `openStorage` returns.

**Integration tests** (Vitest, real Fastify instance via `app.inject` or a bound ephemeral port, real `better-sqlite3` temp-file storage, real generated identities) — this is where Requirement 10's two-node scenarios live:

- Two full Relay_Agent instances in one process (10.1): direct delivery happy path (10.2), neighbor-down-then-up (10.3), duplicate POST (10.4), restart-while-in-flight (10.5), permanent vs temporary HTTP status handling (10.6), timeout handling (10.7), every documented rejection code with Error_Envelope shape checks (10.8), bad-receipt handling (10.9), Settlement-retry-then-recover scenarios using a Storage test double that injects one failure (10.10, 10.11), shutdown ordering and `Storage.close()` sequencing (10.13), `not_destination` rejection (10.17), Max_Settlement_Passes recovery and resend (10.18, 10.25), status consistency across restart (10.19), settlement-before-new-rows-in-a-pass ordering (10.20), expired-then-reposted duplicate handling (10.21), conflicting-content rejection (10.22), hop-limit boundary stored-vs-new behavior (10.23), the `enqueueIncoming`-duplicate race (10.24).
- Transport redirect test: a stub server answers 301, 302, 303, 307 and 308 with a `Location` header that points at a second stub server. The test asserts a `permanent` failure `http_<status>`, a row that becomes `failed`, and **zero** requests received by the second stub. A table-driven `classify` unit test covers every 3xx status plus the browser-only `http_0` guard.
- Shutdown abort tests (injected clock, stub neighbor that holds the response): (a) the abort fires while the response is pending: the sender row ends `pending` with unchanged `attemptCount` and `nextAttemptAt`, no Ledger_Entry, no failure logged, and the stub saw one request; (b) a complete valid receipt arrives before the abort takes effect: the row reaches `done` and a hop receipt is stored; (c) a normal timeout and a connection refusal still yield `temporary` `timeout` and `connection_error` while a shutdown signal exists but has not fired.
- Shutdown order tests with recording fakes: calls occur in the order `stopScheduling`, `fastify.close`, `drain`, `finalizeSettlement`, `storage.close`; `storage.close` is never called while `isActive()` is true; the timeout value passed to `drain` derives from the coordinator's `shutdownTimeoutMs` budget; exit code is 0 clean, 2 on forced abort or unsettled entries, and a second signal exits 2 immediately.
- Startup order tests with recording fakes: `recoverInFlight` precedes `listen`, and `listen` precedes `sender.start`; when `listen` rejects (port in use), no pass runs, no HTTP request is sent, Fastify is closed, storage is closed after it, and the result is exit code 1.
- Safe_Recovery tests (Storage test double): a success entry with `receiptPersistence` completed and a failing State_Update is retained for more than 3 failing passes (the creating pass counting as the first), `recoverInFlight` is never called, no second send occurs, every failed pass is logged at error level from the first failed pass with `unsettledPasses` 1, 2, 3, 4, ..., and the row reaches `done` when writes recover; an unprotected entry (receipt write failing) logs the same way, is not recovered in pass 1 or 2, becomes eligible for recovery in pass 3 after the Settlement retry, and is retired and resent only after `recoverInFlight` and `listOutgoing` confirm `pending`; with one protected and one unprotected entry stuck, `recoverInFlight` is not called until the protected entry settles.
- **Process-restart tests** (real temp-file SQLite, real `app.stop()`/`createApp()` cycle, or a child process killed between steps, with a Storage wrapper that fails chosen writes):
  - Crash after Hop_Receipt persisted, forwarding history and `done` not written: restart reconstructs a protected entry, `recoverInFlight` is not called while Settlement fails, the stub neighbor receives zero requests for that `messageId`, and once writes succeed the row is `done` with one history row and the stored receipt unchanged.
  - Same, but with a crash after history and before `done`: the row ends `done`, one history row.
  - In-flight row with no receipt, with a receipt from a different issuer, with a `destination` receipt, and with a receipt failing `validateDeliveryReceipt` (injected through the wrapper): treated as unprotected, reset to `pending` by `recoverInFlight`, resent.
  - Mixed: one protected and one unprotected `in_flight` row with State_Update failing on startup: `recoverInFlight` skipped, both rows stay `in_flight`, startup succeeds, the first pass retries Settlement and sends nothing. After Settlement succeeds, the same pass (step 2b) recovers the unprotected row and sends it once.
  - Startup with `listOutgoing` failing, and with `getDeliveryReceipts` failing for one row: exit code 1, `recoverInFlight` call count is 0, storage closed, no HTTP request.
  - Shutdown with a protected entry that cannot settle: `recoverInFlight` call count is 0, exit code 2, rows stay `in_flight`; the following restart reconstructs and settles it without a transport call.
  - Startup order with recording fakes: `listOutgoing`, `getDeliveryReceipts`, reconstruction, `retrySettlement`, then (if no protected entry remains) `recoverInFlight`, then `listen`, then `sender.start`.
- Exactly one smoke test of the full two-node scenario end to end, and no browser-based/Playwright test, per `scope-24h` and Requirement 10.16.

**Property-based tests** (`fast-check`, the already-used PBT library in this monorepo's conventions — see `packages/relaymesh-core`'s `testing/arbitraries-protocol.ts` and `testing/arbitraries-storage.ts`, which this spec reuses for Bundle/NodeId generators rather than duplicating them):

- Minimum 100 iterations per property test.
- Each test is tagged with a comment referencing its design property: **Feature: relay-agent-direct-delivery, Property N: \<property text\>**.
- Property 1, 2, 3 run against the real `handleIncomingBundle` function backed by real temp-file `Storage` (fast, in-process, no HTTP).
- Property 4 and 5 run against pure functions (`backoffDelay`/outcome classification, and `classify`) with generated integers/status codes — no I/O, so 100+ iterations are cheap.
- Property 6 and 9 run against a `Storage` test double (an object implementing the `Storage` interface that counts calls and can be told to fail chosen calls on a generated schedule) driving the real `SenderLoop.runPass()` with a stub transport.
- Property 11 runs against real temp-file `Storage` seeded with generated `in_flight` rows and generated receipt sets (valid, wrong issuer, wrong type, wrong messageId), with a failure-injecting wrapper on `appendForwardingHistory`, `updateOutgoingState`, `listOutgoing`, `getDeliveryReceipts` and `recoverInFlight`, driving the real `runStartupRecovery`, `SenderLoop.runPass()` and `finalizeSettlement()` with a counting stub transport. The model compares the set of protected rows against the seeded receipts.
- Property 10 runs against the pure `resolveTransportOutcome` function with generated cause orderings and response states.
- Property 7 and 8 run against real temp-file `Storage`, generating random sequences of enqueue/update/restart operations and comparing `GET /status` (Property 7) or raw `listOutgoing()` (Property 8) against a tally computed independently from the same operation log (model-based testing pattern).

This mirrors the dual approach already used in `packages/relaymesh-core`: unit tests for concrete examples/edge cases/error conditions, property tests for the universal input-space guarantees, each validating a distinct design property traceable to specific acceptance criteria.

## Requirements Reconciliation

`requirements.md` and this design are aligned. The startup order (listen, then Sender_Loop start), receipt-protected entries and Guarded_Recovery, the separate Shutdown_Signal and `aborted_by_shutdown` outcome, the targeted restore after an abort, the Receipt_Probe, the redirect handling and storage-driven startup recovery are all stated in the current requirements (Requirements 1.7, 1.9, 3.12, 3.13, 5.16 to 5.19, 12.8 to 12.19, 14.3, 14.4, 16). Open items: None.

## Dependency Justification (Requirement 11.1)

| Dependency | Scope | Why it is needed |
|---|---|---|
| `fastify` (dependency) | `nodes/relay-agent` | Provides the HTTP server, JSON body parsing with a size limit, route-level schema hooks, and a structured error-handler/not-found-handler API, which this design relies on directly for the Error_Envelope contract (Requirement 9) and the 413/415/404 mappings. Already the stack's documented HTTP framework choice (`coding-standards`, `product` steering: "Fastify for local APIs"). No lighter alternative in the existing stack offers the same built-in body-size and content-type enforcement without hand-rolling it. |
| `tsx` (dev dependency) | `nodes/relay-agent` | Runs the TypeScript relay-agent process directly from source with ESM + `.js`-suffixed relative imports (matching the monorepo's existing module style) without a separate `tsc` build step, as Requirement 1.8 requires ("run with `tsx`... without a separate build step"). Used only for `npm run dev`/the documented run script; `tsc --noEmit` remains the typecheck path, and `tsc -p` remains available for a real build if ever needed. |

No other new dependency is added. `HTTP_Transport` uses Node's built-in `fetch`/`AbortController` (Requirement 11.2) — no HTTP client library. No additional test library beyond `vitest` and the already-present `fast-check`/PBT infrastructure is introduced.
