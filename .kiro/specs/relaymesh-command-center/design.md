# Design Document

## Overview

RelayMesh Command Center (`apps/command-center`, package `@relaymesh/command-center`) is a React + TypeScript + Vite single-page dashboard that operates and demonstrates the relay agents already implemented in `nodes/relay-agent`. It is a pure HTTP client of the Agent's three routes — `GET /status`, `POST /messages`, `POST /bundles` — confirmed by reading `nodes/relay-agent/src/routes.ts`, `status.ts`, `errors.ts` and `message-builder.ts`. It adds no behavior to the Agent and reads no Agent-side file.

The dashboard runs only through `vite` (dev) or `vite preview`, because same-origin HTTP access to `localhost`-bound Agents (which send no CORS headers, confirmed by `grep` finding no `@fastify/cors` and no `Access-Control-*` header anywhere in the repository) requires a same-origin forwarding proxy that only those two Vite servers provide. A static build served some other way cannot reach an Agent; this is stated in the Documentation page per Requirement 2.8.

Every number, chart and status shown is either computed from a real HTTP response received in the browser session or explicitly labelled "Illustrative"/"Sample data"/"Not exposed by the Agent" — there is no synthetic success path (Requirement 20).

### Assumptions carried over from requirements.md (not contradicted by the user)

- Default `Agent_Proxy` targets: `/agents/a` → `http://localhost:4001`, `/agents/b` → `http://localhost:4002`, overridable by `COMMAND_CENTER_AGENT_A_URL` / `COMMAND_CENTER_AGENT_B_URL` at Vite start (env read with `loadEnv`, not `import.meta.env`, because the proxy table is built at Vite-config time, before the client bundle exists).
- Demo Mode is the minimal version described in Requirement 19: one fixed, hard-coded sample dataset object used only by Overview and Network Topology, never written to Timeline/Lab/export.
- `fast-check` (already a dependency of `packages/relaymesh-core`, version `^3.23.0` per its `package.json`) is added as a `devDependency` of `@relaymesh/command-center` at the same major version, used only in `*.property.test.ts` files under a Node test environment — no new runtime dependency.
- The font import line is used verbatim, exactly as supplied by the user, with documented system-font fallbacks (Requirement 6.5, 6.6).

## Architecture

```mermaid
graph TB
    subgraph Browser
        UI[React UI<br/>pages + shared components]
        State[App State<br/>settings, snapshots, timeline, lab, presentation]
        Client[API_Client]
        UI --> State
        State --> Client
    end
    subgraph "Vite Dev / Preview Server (same origin)"
        ProxyA["/agents/a/* → strip prefix"]
        ProxyB["/agents/b/* → strip prefix"]
    end
    Client -->|fetch same-origin path| ProxyA
    Client -->|fetch same-origin path| ProxyB
    ProxyA -->|http://localhost:4001| AgentA[Relay Agent A<br/>nodes/relay-agent]
    ProxyB -->|http://localhost:4002| AgentB[Relay Agent B<br/>nodes/relay-agent]
```

The dashboard never imports a runtime value from `@relaymesh/core`; it defines its own request/response types and runtime shape checks, matching `routes.ts` / `status.ts` / `errors.ts` / `message-builder.ts` field-for-field. A type-only import (`import type { Priority } from "@relaymesh/core"`) is permitted by Requirement 1.6 and used for the `priority` literal union only.

### Module layout (Requirement 1.7)

```
apps/command-center/
  index.html
  vite.config.ts          # Agent_Proxy construction, reads env at Vite-config time
  vitest.config.ts        # project name "@relaymesh/command-center"
  package.json
  tsconfig.json
  src/
    main.tsx
    App.tsx                      # shell: sidebar, top bar, hash router
    api/
      types.ts                   # StatusBody, ErrorEnvelope, CreateMessageRequest, BundleRequest mirrors
      shape-checks.ts             # runtime validators (Req 3.6, 3.7, 3.12)
      client.ts                  # API_Client (Req 3)
      errors.ts                  # ApiError kinds (network|timeout|aborted|http_error|invalid_response)
      url.ts                     # endpoint URL builder (Req 22.5)
    settings/
      types.ts
      validate.ts                 # Req 4.2–4.5
      store.ts                    # localStorage read/write (Req 4, 22.1)
      defaults.ts
    state/
      AppStateProvider.tsx        # React context: settings, snapshots, verified state, demo mode
      polling.ts                  # scheduler (Req 5)
      snapshotHistory.ts          # 60-sample ring buffer (Req 5.7)
      connectionIndicator.ts      # Req 7
      overviewAggregation.ts      # Req 8.2–8.6
      topologyModel.ts            # Req 9.1–9.8
      submissions.ts              # last-50 ring buffer (Req 10.12)
    timeline/
      diff.ts                     # Status_Snapshot diff -> Observed_Events (Req 12.2, 12.3)
      events.ts                   # event/annotation types, ring buffer (Req 12.8)
      filters.ts                  # Req 12.7
    lab/
      scenarios.ts                 # Appendix A catalogue data
      runner.ts                    # scenario execution state machine (Req 15)
      assertions.ts                # assertion engine (expected vs actual)
      statistics.ts                # Req 17.5, 17.7
      report.ts                    # export JSON (Req 17.1)
    presentation/
      scenes.ts                    # 7 scene definitions + captions
      controller.ts                 # sequencing, pause/auto-advance (Req 18.2–18.4)
      liveContent.ts                # Req 18.6, 18.7, 18.9
    demo/
      sampleData.ts                 # fixed Demo_Mode dataset (Req 19)
    pages/
      Overview.tsx
      Topology.tsx
      MessageConsole.tsx
      QueueMonitor.tsx
      Lab.tsx
      Timeline.tsx
      SystemHealth.tsx
      Documentation.tsx
    components/                     # Sidebar, TopBar, SettingsPanel, Toast, ErrorBoundary,
                                     # ConfirmDialog, JsonInspector, Skeleton, EmptyState, icons/*
    styles/
      tokens.css                    # palette, fonts (Req 6.4, 6.5)
      global.css
  src/**/*.test.ts                  # Vitest unit/property tests, Node environment
tests/
  command-center/
    smoke.spec.ts                   # single Playwright smoke test (Req 23.4)
```

`api/`, `settings/`, `state/` (minus React-specific files), `timeline/`, `lab/`, `presentation/` and `demo/` contain no React import and no DOM access, so they are plain, fast-testable TypeScript modules — this is what makes the property tests practical.

## Components and Interfaces

### API_Client (`src/api/client.ts`)

```ts
export type ApiErrorKind = "network" | "timeout" | "aborted" | "http_error" | "invalid_response";

export interface ApiError {
  kind: ApiErrorKind;
  message: string;
  httpStatus?: number;
  envelope?: { code: string; message: string; retryable: boolean; issues?: ValidationIssue[] };
}

export type ApiResult<T> = { ok: true; value: T; durationMs: number } | { ok: false; error: ApiError; durationMs: number };

export interface ApiClientOptions {
  baseUrl: string;        // Agent_Endpoint base URL, e.g. "/agents/a"
  timeoutMs: number;      // 1000–60000, default 5000
  fetchImpl?: typeof fetch; // injected for tests
}

export interface ApiClient {
  getStatus(signal?: AbortSignal): Promise<ApiResult<StatusBody>>;
  postMessages(body: CreateMessageRequest, signal?: AbortSignal): Promise<ApiResult<CreateMessageResponse>>;
  postBundles(body: unknown, signal?: AbortSignal): Promise<ApiResult<BundleAcceptedResponse>>;
  /** Lab-only: arbitrary method/path/body/headers against the same baseUrl, same classification. */
  rawRequest(req: RawRequest, signal?: AbortSignal): Promise<ApiResult<unknown>>;
}

export function createApiClient(options: ApiClientOptions): ApiClient;
```

Classification order inside one shared `classify()` helper used by every method (so error kinds stay consistent, Req 3.8):
1. `fetch` throws `AbortError` from the caller's `signal` → `aborted`.
2. `fetch` throws `AbortError` from the internal timeout controller (a second, linked `AbortController` raced with the caller's signal via `AbortSignal.any`) → `timeout`.
3. `fetch` throws any other error (`TypeError` network failure, which is indistinguishable from a CORS block) → `network`, message naming both causes per Req 2.6.
4. `fetch` resolves; status is non-2xx:
   - body parses as JSON and matches the Error_Envelope shape → `http_error` with `envelope` and `httpStatus`.
   - otherwise → `invalid_response` with `httpStatus`.
5. `fetch` resolves; status is 2xx; body fails the route's shape check → `invalid_response`.
6. Otherwise → `ok: true`.

No request sets `credentials` (default `"omit"` is forced explicitly) and no request or response body is ever passed to `console.*` (Req 3.2, 3.11). `postMessages`/`postBundles` are never retried by the client itself (Req 3.9); any retry is a distinct user-initiated call from a page.

`rawRequest` is the only method the Lab uses for Scenarios E1–E13 that need to send malformed JSON, wrong content types or structurally invalid bundies — it reuses `classify()` so Lab assertions see the same error kinds as the rest of the app.

### Shape checks (`src/api/shape-checks.ts`)

Hand-written structural validators (no schema library added, consistent with "no third-party runtime dependency beyond React/ReactDOM"):

```ts
export function isStatusBody(x: unknown): x is StatusBody { /* nodeId: 64-hex string; neighbors: array of {nodeId,url}; queues.outgoing.{pending,in_flight,done,failed}: number; rows: array of OutgoingRow; queues.incoming.pending: number */ }
export function isOutgoingRow(x: unknown): x is StatusOutgoingRow { /* messageId: string; nextHopNodeId: 64-hex; attemptCount: number>=0; nextAttemptAt: number; state: one of 4; receipts: array */ }
export function isErrorEnvelope(x: unknown): x is ErrorEnvelope { /* error.code: string; error.message: string; error.retryable: boolean; error.issues?: array of {path,message} */ }
export function isCreateMessageResponse(x: unknown): x is CreateMessageResponse { /* messageId, state==="queued", nextHopNodeId */ }
```

These mirror the real shapes read from `status.ts` (`StatusBody`, `StatusOutgoingRow`) and `errors.ts` (`ErrorEnvelope`). `isStatusBody` is the function exercised by the Requirement 3.12 round-trip property.

### Agent_Proxy (`vite.config.ts`)

```ts
const agentAUrl = env.COMMAND_CENTER_AGENT_A_URL ?? "http://localhost:4001";
const agentBUrl = env.COMMAND_CENTER_AGENT_B_URL ?? "http://localhost:4002";
export default defineConfig({
  plugins: [react()],
  server: { proxy: proxyTable(agentAUrl, agentBUrl) },
  preview: { proxy: proxyTable(agentAUrl, agentBUrl) },
});
function proxyTable(a: string, b: string) {
  return {
    "/agents/a": { target: a, changeOrigin: true, rewrite: (p: string) => p.replace(/^\/agents\/a/, "") },
    "/agents/b": { target: b, changeOrigin: true, rewrite: (p: string) => p.replace(/^\/agents\/b/, "") },
  };
}
```
`rewrite` is the pure, testable prefix-stripping function extracted to `src/api/url.ts` as `stripAgentPrefix(path, prefix)` and unit/property tested directly (Vite's own config object is not executed in tests).

### Settings (`src/settings/*`)

```ts
export interface AgentEndpointConfig { id: string; label: string; baseUrl: string; enabled: boolean }
export interface Settings {
  endpoints: AgentEndpointConfig[];   // 1..8
  timeoutMs: number;                  // 1000..60000
  refreshIntervalMs: 0 | 2000 | 5000 | 10000 | 30000;
  demoMode: boolean;
  sidebarCollapsed: boolean;
}
export function validateSettings(x: unknown): { ok: true; value: Settings } | { ok: false; errors: string[] };
export function isValidBaseUrl(url: string): boolean; // same-origin "/..." path, or absolute http(s) URL
```
`store.ts` wraps `localStorage.getItem/setItem` under one fixed key, runs every read through `validateSettings`, and falls back to `defaults.ts` plus a one-time notice on failure (Req 4.5). The store never holds payloads, snapshots or keys (Req 4.6, 22.1) by construction — `Settings` has no field for them.

### State (`src/state/*`)

`AppStateProvider` holds, per enabled endpoint: the `ApiClient` instance, latest `StatusBody` or `undefined`, `verified: boolean`, `lastError: ApiError | undefined`, `lastCheckedAt: number | undefined`, and a capped 60-entry sample array (`snapshotHistory.ts`, generic `pushCapped<T>(arr, item, max)` used by the Timeline and submissions ring buffers too). `polling.ts` implements Requirement 5: one request at startup, manual refresh cancels the in-flight request for that endpoint via `AbortController`, the auto-refresh `setInterval` checks an in-flight flag before issuing a new request (5.4), and a `document.visibilitychange` listener suspends/resumes the interval and triggers an immediate refresh on becoming visible (5.5).

`connectionIndicator.ts` is a pure function `deriveIndicator(demoMode: boolean, states: VerifiedState[]): IndicatorState` implementing Requirement 7's five-way mapping. `overviewAggregation.ts` is a pure function over `{ endpoint, verified, status }[]` producing the six metric-card values, "Unavailable" when zero verified, and "n of m agents reporting" partial sums (Req 8.5, 8.6). `topologyModel.ts` is a pure function `buildTopology(endpoints, statuses): { nodes, links }` implementing the monitored/"Not monitored" node rule and the single-hop link rule (Req 9.1–9.5); it does not itself animate — it just classifies link state, and the Topology page layers transient animation state keyed off Timeline events (9.6–9.8).

### Timeline (`src/timeline/*`)

```ts
export function diffSnapshots(prev: StatusBody | undefined, next: StatusBody, ctx: DiffContext): ObservedEvent[];
```
A pure function: no previous snapshot ⇒ exactly one `baseline` event, no row events (Req 12.3); otherwise it compares outgoing row sets by `messageId` (new row ⇒ "first seen", `state` changed ⇒ "state change", `attemptCount` increased ⇒ "attempt increase", longer `receipts` array ⇒ "receipt appeared"), and compares `queues.incoming.pending` for a count-change event. Connectivity transition events (`verified` ⇔ `not verified`) and submission/Lab events are appended by the callers that observe them directly (poll success/failure handler, Message Console, Lab runner) using the same `ObservedEvent` constructor, not derived from diffing. `events.ts` keeps a capped 1000-entry array (Req 12.8, no persistence). `filters.ts` is a pure predicate combinator over agent/messageId-substring/category/severity (Req 12.7).

### Message Console / Queue Monitor

`MessageConsole.tsx` builds a `CreateMessageRequest` from form state, runs `validateMessageRequest` (`src/api/request-validate.ts`, pure, mirrors `message-builder.ts`'s own checks: 64-lowercase-hex `destinationNodeId`, JSON-parseable payload text, positive-safe-integer `ttlMs`, integer `hopLimit >= 1`, serialized size ≤ 1,048,576 bytes), shows the exact body in a `JsonInspector`, and on submit calls `apiClient.postMessages`. It records the submission in the capped 50-entry `submissions.ts` ring buffer and, after acceptance, filters subsequent snapshots' outgoing rows by the returned `messageId` to show live `state`/`attemptCount`/receipts (never the phrase "delivered to destination", per 10.11).

`QueueMonitor.tsx` renders `StatusOutgoingRow[]` from the selected endpoint's latest snapshot through pure view functions in `src/state/queueViews.ts`: `filterByView(rows, view)` (All/Pending/Retrying/In flight/Completed/Failed), `searchRows(rows, term)`, `sortRows(rows, column, direction)`, `paginate(rows, page, 50)`. The Incoming pending view reads only `queues.incoming.pending` and states explicitly that individual rows are not exposed (Req 11.3).

### Testing Laboratory (`src/lab/*`)

```ts
export interface Scenario {
  id: string; category: "A"|"B"|"C"|"D"|"E"|"F"|"G";
  name: string; description: string; preconditions: string;
  verifies: string; mode: "auto" | "operator" | "unsupported";
  type: "read" | "write";
  run?: (ctx: LabRunContext) => Promise<ScenarioResult>; // absent when mode === "unsupported"
}
export interface Assertion { description: string; expected: unknown; actual: unknown; passed: boolean }
export interface ScenarioResult { status: "passed"|"failed"|"skipped"; durationMs: number; assertions: Assertion[]; requestLog: RequestLogEntry[] }
```
`scenarios.ts` is a static table transcribing Appendix A verbatim (one entry per row, including the five `unsupported` rows C3, C4, D2, E16, F4 with their stated reasons and no `run`). `runner.ts` drives execution (single/category/"supported suite" = all `mode: "auto"`), calls `assertions.ts` helpers (`assertEqual`, `assertMatches`, etc., which just populate `Assertion` objects — no hidden pass logic), and only ever asserts against values returned by a real `ApiClient`/`rawRequest` call (Req 15.12). Operator-assisted scenarios (B3, C1, D1) surface an instruction + "Done" control with a 120 s timeout and re-poll `GET /status` to verify the step before continuing (Req 15.9). `statistics.ts` holds the pure `computeStats(durations: number[], successCount, failureCount)` used by performance Scenarios G1–G3 (Req 17.5, 17.7). `report.ts` serializes `{dashboardVersion, exportedAt, agents, scenarios}` to a downloadable JSON `Blob` — no key material field exists in the type, so none can leak (Req 17.2).

Writing Scenarios (type `"write"`) always route through `ConfirmDialog` naming target agents, the "cannot be deleted" fact, and the message count, before `runner.ts` is invoked (Req 16.1, 16.2).

### Presentation Mode (`src/presentation/*`)

```ts
export interface Scene { index: 1|2|3|4|5|6|7; title: string; caption: string; kind: "live" | "illustrative" }
export function nextScene(i: number): number;     // clamps at 7
export function previousScene(i: number): number; // clamps at 1
export function advanceIfDue(state: PresentationState, nowMs: number): PresentationState; // no-op while paused
```
`controller.ts` is pure and unit/property tested without any DOM; `App`'s Presentation overlay only renders `controller` state and wires keyboard events (→ `nextScene`/`previousScene`/toggle-pause/exit) and `prefers-reduced-motion` (disables transition CSS and auto-advance timer, Req 18.13 — auto-advance becomes manual-only, not removed, since 18.4 only requires it to not auto-advance). `liveContent.ts` holds one pure function per Live scene (2, 3, 4, 5) that takes the current endpoint statuses and returns either real data or `undefined`; `undefined` ⇒ page shows the Illustrative label and the specific action that would produce data (Req 18.6, 18.9). Scenes 1, 6, 7 are static content sourced from `README.md` / `nodes/relay-agent/README.md` facts, hard-coded with a code comment citing the source line, per Requirement 14.2's sourcing rule applied here too.

### Demo Mode (`src/demo/sampleData.ts`)

One frozen object: two sample `StatusBody`-shaped records (clearly out-of-range `nodeId` values made of repeated digits so they can never collide with a real 64-hex id) used only by `Overview.tsx` and `Topology.tsx` when `settings.demoMode` is true. Entering Demo Mode cancels all pending polls and the interval (Req 19.1); leaving it triggers an immediate full refresh (Req 19.4). `MessageConsole`, `Lab` and `QueueMonitor` read `demoMode` directly to render their disabled state (Req 19.3).

## Data Models

These mirror, field-for-field, the real Agent contracts read from the repository (not re-derived):

```ts
// Mirrors nodes/relay-agent/src/status.ts
interface StatusBody {
  nodeId: string;                                   // 64 lowercase hex
  neighbors: { nodeId: string; url: string }[];
  queues: {
    outgoing: { pending: number; in_flight: number; done: number; failed: number; rows: StatusOutgoingRow[] };
    incoming: { pending: number };
  };
}
interface StatusOutgoingRow {
  messageId: string; nextHopNodeId: string; attemptCount: number;
  nextAttemptAt: number; state: "pending" | "in_flight" | "done" | "failed";
  receipts: { messageId: string; receiptType: "hop" | "destination"; issuingNodeId: string; receiptTime: number }[];
}

// Mirrors nodes/relay-agent/src/message-builder.ts (POST /messages request) and routes.ts (response)
interface CreateMessageRequest {
  destinationNodeId: string; payload: JsonValue;
  priority?: "CRITICAL" | "HIGH" | "NORMAL" | "LOW"; ttlMs?: number; hopLimit?: number;
}
interface CreateMessageResponse { messageId: string; state: "queued"; nextHopNodeId: string }

// Mirrors nodes/relay-agent/src/errors.ts
interface ErrorEnvelope { error: { code: string; message: string; retryable: boolean; issues?: { path: string; message: string }[] } }
```

Command Center-only models:

```ts
interface AgentEndpointRuntimeState {
  config: AgentEndpointConfig; client: ApiClient;
  status?: StatusBody; verified: boolean; lastError?: ApiError;
  lastCheckedAt?: number; lastDurationMs?: number;
  history: QueueCountSample[];              // capped at 60
}
interface QueueCountSample { atMs: number; pending: number; inFlight: number; done: number; failed: number; incomingPending: number }
interface ObservedEvent {
  id: string; observedAtMs: number; severity: "info"|"success"|"warning"|"error";
  category: "connectivity"|"submission"|"delivery"|"retry"|"receiver"|"lab"|"system";
  agentLabel?: string; nodeId?: string; messageId?: string; summary: string; details: unknown;
}
interface Annotation { id: string; atMs: number; text: string }
interface SubmissionRecord { messageId: string; requestBody: CreateMessageRequest; response: ApiResult<CreateMessageResponse>; atMs: number }
```

## Correctness Properties

*A property is a characteristic or behavior that should hold true across all valid executions of a system—essentially, a formal statement about what the system should do. Properties serve as the bridge between human-readable specifications and machine-verifiable correctness guarantees.*

**Property reflection:** the prework identified many testable criteria that reduce to the same underlying pure function. Error-kind classification (3.3–3.8) is one property over a generated `(fetch outcome, status, body)` tuple rather than six. The 60-sample history (5.7), the 50-submission list (10.12) and the 1000-event timeline (12.8) are three instances of one generic "capped append" property, stated once and applied with different bounds as separate properties only where the bound value itself is a distinct acceptance criterion worth tracing. Connectivity-transition timeline events are subsumed by the snapshot-diff property (12.2) and not restated. Overview card sums (8.3) and the "Unavailable"/partial rules (8.5, 8.6) are one aggregation property with three clauses, not three properties, since they share one function and one input domain.

### Property 1: Agent_Proxy prefix stripping is exact

For any path string beginning with `/agents/a` or `/agents/b`, `stripAgentPrefix` removes exactly that prefix and nothing else, and the remainder, when non-empty, always begins with `/`.

**Validates: Requirements 2.3**

### Property 2: API_Client error classification is total and exclusive

For any simulated fetch outcome (a thrown `AbortError` from the caller signal, a thrown `AbortError` from the timeout, a thrown generic error, a resolved response with a non-2xx status and an arbitrary body, or a resolved response with a 2xx status and an arbitrary body), `classify()` returns exactly one of the five defined `ApiErrorKind` values or `ok: true`, and an `http_error` result's `envelope` is present if and only if the body passed `isErrorEnvelope`.

**Validates: Requirements 3.3, 3.4, 3.5, 3.6, 3.7, 3.8**

### Property 3: Status shape check round-trips through JSON

For all values accepted by `isStatusBody`, `JSON.parse(JSON.stringify(value))` is also accepted by `isStatusBody` and is deep-equal to the original value.

**Validates: Requirements 3.12**

### Property 4: Settings validation accepts only in-range, well-formed settings

For any generated settings-like object, `validateSettings` accepts it if and only if `endpoints.length` is between 1 and 8, every label is 1–40 characters and unique among endpoints, every `baseUrl` passes `isValidBaseUrl`, `timeoutMs` is within 1000–60000, and `refreshIntervalMs` is one of the five allowed values; otherwise it rejects with at least one error naming an offending field.

**Validates: Requirements 4.2, 4.3, 4.5**

### Property 5: Capped history never exceeds its bound and keeps the newest items

For any sequence of pushes to a list capped at N with `pushCapped`, the resulting list never exceeds N entries, and its last entries equal the most recently pushed ones in order.

**Validates: Requirements 5.7, 10.12, 12.8**

### Property 6: Connection indicator is a total, exclusive function of endpoint state

For any non-empty list of per-endpoint `{ enabled, verified }` values and a `demoMode` flag, `deriveIndicator` returns exactly one of Checking, Connected, Partially Connected, Disconnected, Demo Mode, matching the rule for that combination (Demo Mode wins when set; Checking when no enabled endpoint has completed a check; Connected only when every enabled endpoint is verified; Partially Connected when some but not all; Disconnected when none and at least one check completed).

**Validates: Requirements 7.2, 7.3, 7.4, 7.5, 7.6**

### Property 7: Overview aggregation sums only verified agents and reports availability honestly

For any generated set of endpoints with verified flags and `StatusBody` values, the Overview aggregation's queued/incoming/done/failed-and-retrying sums equal the sum over verified endpoints only; the function reports "Unavailable" when zero endpoints are verified; and it reports "n of m agents reporting" with `n` equal to the verified count whenever `0 < n < m`.

**Validates: Requirements 8.3, 8.5, 8.6**

### Property 8: Topology links exist only for a reported, direct neighbor relationship

For any generated set of endpoint statuses, `buildTopology` produces a link from X to Y if and only if X's latest status lists Y's `nodeId` in `neighbors`; every neighbor `nodeId` absent from the monitored endpoint set appears as a "Not monitored"/"Unknown" node; and no produced link has more than one hop (source and target are both directly present in some status's `neighbors` entry, never chained).

**Validates: Requirements 9.2, 9.3, 9.4**

### Property 9: Snapshot diffing reports a baseline once and only real changes thereafter

For any sequence of `StatusBody` values for one endpoint, diffing the first against "no previous snapshot" yields exactly one baseline event and no row events; diffing any two identical consecutive snapshots yields no events; and diffing two snapshots that differ only in one row's `state`, `attemptCount` or receipt count yields exactly the corresponding event type for that `messageId` and no others.

**Validates: Requirements 12.2, 12.3**

### Property 10: Timeline filtering returns only matching entries

For any generated list of `ObservedEvent`/`Annotation` entries and any combination of agent, messageId-substring, category and severity filters, every entry in the filtered result satisfies all active filters, and no entry satisfying all active filters is excluded.

**Validates: Requirements 12.7**

### Property 11: Message request validation matches the Agent's own acceptance rule

For any generated candidate `CreateMessageRequest`-shaped object, `validateMessageRequest` accepts it if and only if `destinationNodeId` is 64 lowercase hex characters, the payload text parses as JSON, `ttlMs` (when present) is a positive safe integer, `hopLimit` (when present) is an integer ≥ 1, and the serialized body is at most 1,048,576 bytes.

**Validates: Requirements 10.5**

### Property 12: Queue views partition rows without loss or duplication

For any generated list of `StatusOutgoingRow` values, every row appears in exactly one of All/Pending/Retrying/In flight/Completed/Failed according to its `state` and `attemptCount` (Pending and Retrying partition the `pending` state by `attemptCount === 0` vs `> 0`), and the union of Pending, Retrying, In flight, Completed and Failed equals All.

**Validates: Requirements 11.2**

### Property 13: Queue search and sort preserve the row set

For any generated row list and search term, `searchRows` returns a subset of the input whose `messageId` or `nextHopNodeId` contains the term (case-insensitive), and `sortRows` returns a permutation of its input ordered non-decreasingly (or non-increasingly) by the chosen column.

**Validates: Requirements 11.4**

### Property 14: Lab statistics are internally consistent

For any non-empty generated list of measured durations with a success count and a failure count, `computeStats` returns `minimum <= average <= maximum`, and `successCount + failureCount` equals the total count.

**Validates: Requirements 17.4, 17.5, 17.7**

### Property 15: Presentation scene navigation stays within bounds and respects pause

For any sequence of `nextScene`/`previousScene`/pause/resume/time-advance operations starting from scene 1, the current scene index is always between 1 and 7 inclusive, and no time-advance while paused changes the scene.

**Validates: Requirements 18.2, 18.3, 18.4**

### Property 16: A Presentation scene is labelled Illustrative whenever it has no live content

For any generated endpoint-status set and any Live scene (2, 3, 4 or 5), the scene's computed label is "Live data" if and only if its `liveContent` function returns a defined value for that input; it is "Illustrative" otherwise, and Illustrative scenes always carry a stated action that would produce live data.

**Validates: Requirements 18.6, 18.9**

### Property 17: Exported Lab report round-trips and never contains key material

For any generated set of Scenario results and agent summaries, serializing the report to JSON and parsing it back is deep-equal to the pre-serialization value, and no key in the resulting object tree is named or nested under any of `privateKey`, `secretKey`, `keyFile`.

**Validates: Requirements 17.1, 17.2**

### Property 18: Request URLs are built only from a validated base and a fixed route path

For any string accepted by `isValidBaseUrl` and any of the three fixed route paths, the built request URL starts with the base and ends with exactly that route path, with no other user-controlled text interpolated.

**Validates: Requirements 22.5**

## Error Handling

- **Network/CORS ambiguity (Req 2.6, 3.3):** the `network` error message always states both possible causes; the UI never guesses which one applies.
- **Timeouts (Req 3.3):** every outbound request is raced against a timeout-linked `AbortController`; a fired timeout always produces `kind: "timeout"`, never left as an unresolved promise.
- **Invalid/unexpected response bodies (Req 3.6, 3.7):** any 2xx or non-2xx body that fails its shape check becomes `invalid_response` and never partially populates UI state; an endpoint whose last check was `invalid_response` is not marked Verified.
- **Unknown outcome after a write (Req 3.10):** a `POST /messages` ending in `network` or `timeout` shows an explicit "outcome unknown" notice directing the user to Queue Monitor rather than a success or failure state.
- **Settings corruption (Req 4.5):** `store.ts` catches `JSON.parse` failures and `validateSettings` rejections identically, both falling back to `defaults.ts` with one dismissible notice.
- **Render-time exceptions (Req 21.5):** each page is wrapped in a per-section `ErrorBoundary` component with a retry control; one page's crash does not take down the sidebar, top bar or other pages.
- **Storage errors surfaced by the Agent (`storage_error`, `internal_error`):** rendered through the same generic Error_Envelope display as any other `http_error`; the dashboard adds no special-case recovery logic the Agent itself does not provide.
- **Operator-assisted Lab steps timing out (Req 15.9):** a 120 s unconfirmed step marks the Scenario `Skipped` with the reason "operator step timed out", never `Failed` (which is reserved for a real failed assertion) and never left `Running` indefinitely.

## Testing Strategy

**Unit tests** (Vitest, Node environment, colocated `*.test.ts`) cover concrete examples and integration points: Error_Envelope parsing of real captured shapes from `errors.ts`, the three API_Client methods against a fake `fetch`, no-retry behavior, no-credentials/no-console-log behavior, the connection-indicator truth table's named cases, Overview's "n of m" wording, Documentation/System Health static content assertions, Demo Mode never touching Timeline/Lab/export, the Lab runner's skip-on-unmet-precondition and confirm-before-write flows against a fake client, and the Playwright smoke test (Req 23.4): load the built dashboard with no Agent running, assert the shell renders and the connection indicator shows Disconnected.

**Property tests** (`fast-check`, devDependency `^3.23.0` matching `packages/relaymesh-core`, files named `*.property.test.ts`, Node environment, minimum 100 runs per test via `fc.assert(fc.property(...), { numRuns: 100 })`) implement the eighteen properties above, each tagged with a comment:
`// Feature: relaymesh-command-center, Property N: <property text>`.

Representative arbitraries: a `fc.record` generator for `StatusOutgoingRow` with constrained `state`/`attemptCount` combinations for Properties 8, 9, 12; a `fc.oneof` over the five fetch-outcome shapes for Property 2; a recursive `fc.jsonValue()`-based generator for payloads in Property 11; string generators constrained to hex alphabets for `nodeId`/`messageId` fields reused across Properties 3, 8, 9, 11, 18.

No property test exercises a real network call, a real Agent process, or `better-sqlite3`/`libsodium` — all are pure-function tests over in-memory data, consistent with `@relaymesh/command-center` having no such runtime dependency.

**Manual verification** (Req 23.5, 23.6): a dated markdown record (`docs/command-center-manual-verification.md`) run against two throwaway Agent processes per the two-agent setup documented in `nodes/relay-agent/README.md`, checking message submission end to end, a stopped Agent showing not Verified, rejected invalid requests showing their Error_Envelope, the Automatic Lab Scenarios, Presentation Mode's Live scenes with real data present, and layout at 1920×1080, 1366×768 and 360 px, with every row marked passed, failed or not run.

**Repository-wide regression (Req 23.1):** `pnpm typecheck` and `pnpm build` at the root, and `pnpm test` (Vitest workspace projects), run unmodified against the existing `packages/relaymesh-core` and `nodes/relay-agent` suites plus the new `apps/command-center` project, confirming nothing pre-existing breaks.
