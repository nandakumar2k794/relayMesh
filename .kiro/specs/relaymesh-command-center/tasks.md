# Implementation Plan: RelayMesh Command Center

## Overview

All code is TypeScript in a new workspace package `apps/command-center` (`@relaymesh/command-center`). Work follows stages S1 to S8 from Requirement 24. Pure logic (api, settings, state, timeline, lab, presentation, demo) is built and tested before the React pages that use it. Each stage ends with a checkpoint that runs the type check and the tests of the touched module. Nothing is staged or committed (Requirement 24.2). `apps/disaster-response`, `nodes/relay-agent` and `packages/relaymesh-core` are not modified (Requirement 1.2).

## Tasks

- [ ] 1. S1: Package scaffold, Agent_Proxy and API_Client
  - [ ] 1.1 Scaffold the `apps/command-center` package
    - Create `package.json` (name `@relaymesh/command-center`, scripts `dev`, `build` = `tsc --noEmit && vite build`, `typecheck`, `test`), `tsconfig.json` (strict), `index.html`, `src/main.tsx`, minimal `src/App.tsx`, `vitest.config.ts` with a project `name`, Node test environment
    - Add `fast-check@^3.23.0` as the only devDependency beyond installed tooling (same major as `packages/relaymesh-core`; used only in `*.property.test.ts`)
    - Create `vite.config.ts` with the Agent_Proxy for `/agents/a` (default `http://localhost:4001`) and `/agents/b` (default `http://localhost:4002`) in both `server` and `preview`, overridable by `COMMAND_CENTER_AGENT_A_URL` / `COMMAND_CENTER_AGENT_B_URL` read with `loadEnv`; prefix stripping calls `stripAgentPrefix` from `src/api/url.ts`
    - Confirm the root `pnpm test`, `pnpm typecheck` and `pnpm build` pick up the package
    - _Requirements: 1.1, 1.3, 1.4, 2.1, 2.2, 2.3, 2.4, 22.2_

  - [ ] 1.2 Implement API types, error kinds and URL helpers
    - `src/api/types.ts`: `StatusBody`, `StatusOutgoingRow`, `ErrorEnvelope`, `CreateMessageRequest`, `CreateMessageResponse`, `BundleAcceptedResponse`, mirroring `status.ts`, `errors.ts`, `message-builder.ts`, `routes.ts`; type-only `Priority` import from `@relaymesh/core` is allowed
    - `src/api/errors.ts`: `ApiErrorKind` (`network`, `timeout`, `aborted`, `http_error`, `invalid_response`) and `ApiError`
    - `src/api/url.ts`: `stripAgentPrefix(path, prefix)` and `buildEndpointUrl(baseUrl, route)` using only the three fixed route paths
    - _Requirements: 1.6, 2.3, 3.8, 22.5_

  - [ ] 1.3 Implement runtime shape checks
    - `src/api/shape-checks.ts`: `isStatusBody`, `isOutgoingRow`, `isErrorEnvelope`, `isCreateMessageResponse`; no schema library
    - _Requirements: 3.5, 3.6, 3.7, 3.12_

  - [ ] 1.4 Implement the API_Client
    - `src/api/client.ts`: `createApiClient` with `getStatus`, `postMessages`, `postBundles`, `rawRequest`, one shared `classify()` helper, default timeout 5000 ms (range 1000 to 60000), timeout and caller `AbortSignal` linked, `credentials: "omit"`, no automatic retry on POST, no `console.*` of payloads, network error message names both causes
    - _Requirements: 2.6, 3.1, 3.2, 3.3, 3.4, 3.5, 3.6, 3.7, 3.8, 3.9, 3.10, 3.11_

  - [ ]* 1.5 Write property test for Agent_Proxy prefix stripping
    - **Property 1: Agent_Proxy prefix stripping is exact**
    - **Validates: Requirements 2.3**

  - [ ]* 1.6 Write property test for error classification
    - **Property 2: API_Client error classification is total and exclusive**
    - **Validates: Requirements 3.3, 3.4, 3.5, 3.6, 3.7, 3.8**

  - [ ]* 1.7 Write property test for status shape-check round trip
    - **Property 3: Status shape check round-trips through JSON**
    - **Validates: Requirements 3.12**

  - [ ]* 1.8 Write unit tests for the API_Client
    - Fake `fetch`: no retry on POST, no credentials, no console output, Error_Envelope parsing, `invalid_response` on bad 2xx body, unknown-outcome error kinds for `POST /messages`
    - _Requirements: 3.2, 3.5, 3.6, 3.7, 3.9, 3.10, 3.11, 23.2_

- [ ] 2. Checkpoint - S1 complete
  - Run the `@relaymesh/command-center` typecheck and tests. Ensure all tests pass, ask the user if questions arise.

- [ ] 3. S2: Settings, state and polling logic
  - [ ] 3.1 Implement settings module
    - `src/settings/types.ts`, `defaults.ts` (Agent A `/agents/a`, Agent B `/agents/b`, timeout 5000, refresh 5000), `validate.ts` (`validateSettings`, `isValidBaseUrl`: 1 to 8 endpoints, unique labels of 1 to 40 chars, same-origin `/` path or absolute http(s) URL, timeout 1000 to 60000, refresh in {0, 2000, 5000, 10000, 30000}), `store.ts` (single `localStorage` key, validated read, fall back to defaults with one notice)
    - Settings type has no field for payloads, snapshots or keys
    - _Requirements: 2.4, 2.5, 4.1, 4.2, 4.3, 4.4, 4.5, 4.6, 6.10_

  - [ ] 3.4 Implement pure state functions
    - `src/state/snapshotHistory.ts`: generic `pushCapped<T>` and `QueueCountSample` (60 samples)
    - `src/state/connectionIndicator.ts`: `deriveIndicator` (Checking, Connected, Partially Connected, Disconnected, Demo Mode)
    - `src/state/overviewAggregation.ts`: six metric-card values, "Unavailable" with zero Verified, "n of m agents reporting", Retrying_Row count
    - _Requirements: 5.7, 7.1, 7.2, 7.3, 7.4, 7.5, 7.6, 8.1, 8.2, 8.3, 8.5, 8.6_

  - [ ]* 3.2 Write property test for settings validation
    - **Property 4: Settings validation accepts only in-range, well-formed settings**
    - **Validates: Requirements 4.2, 4.3, 4.5**

  - [ ]* 3.3 Write property test for request URL construction
    - **Property 18: Request URLs are built only from a validated base and a fixed route path**
    - **Validates: Requirements 22.5**

  - [ ]* 3.5 Write property test for capped history
    - **Property 5: Capped history never exceeds its bound and keeps the newest items**
    - **Validates: Requirements 5.7, 10.12, 12.8**

  - [ ]* 3.6 Write property test for the connection indicator
    - **Property 6: Connection indicator is a total, exclusive function of endpoint state**
    - **Validates: Requirements 7.2, 7.3, 7.4, 7.5, 7.6**

  - [ ]* 3.7 Write property test for Overview aggregation
    - **Property 7: Overview aggregation sums only verified agents and reports availability honestly**
    - **Validates: Requirements 8.3, 8.5, 8.6**

  - [ ] 3.8 Implement the polling scheduler
    - `src/state/polling.ts`: startup poll of every enabled endpoint, manual refresh that aborts the pending request for that Agent, interval timer that skips an Agent with a request in flight, `visibilitychange` suspend and immediate refresh on visible, keep last good snapshot and mark stale on failure
    - _Requirements: 5.1, 5.2, 5.3, 5.4, 5.5, 5.6_

  - [ ]* 3.9 Write unit tests for the polling scheduler
    - Fake timers and fake client: no overlapping requests per Agent, manual refresh cancels pending request, hidden tab suspends, failure keeps stale snapshot and unverifies the Agent
    - _Requirements: 5.2, 5.4, 5.5, 5.6_

  - [ ] 3.10 Implement `AppStateProvider`
    - `src/state/AppStateProvider.tsx`: React context holding settings, per-endpoint client, latest `StatusBody`, `verified`, `lastError`, `lastCheckedAt`, `lastDurationMs`, 60-sample history, and a recent-failures list (last 20 failed requests); exposes refresh and settings update actions
    - _Requirements: 4.4, 5.6, 5.7, 13.2_

- [ ] 4. S2: Application shell and Overview
  - [ ] 4.1 Implement theme and global styles
    - `src/styles/tokens.css` (palette from Requirement 6.4, the supplied Google Fonts import verbatim, system fallbacks for Jost, Raleway, Yarndings 20 Charted) and `global.css` (focus indicators, responsive layout, `prefers-reduced-motion` rules, no horizontal page scroll at 1920x1080 and 1366x768, usable down to 360 px)
    - _Requirements: 6.4, 6.5, 6.6, 6.7, 6.8, 6.9, 21.1, 21.2, 21.9_

  - [ ] 4.2 Implement shared components
    - Inline SVG icons, `Sidebar` (collapsible, off-canvas drawer below 900 px, nav order, brand, version from package, Documentation link, settings control), `TopBar` (page title, connection indicator with icon, label and tooltip, refresh, Presentation_Mode and settings controls), `Toast`, `ErrorBoundary` with retry, `ConfirmDialog`, `Skeleton`, `EmptyState`, `JsonInspector` (renders text only), accessible tooltip
    - Presentation_Mode control is rendered only after task 14.5 supplies its handler; until then it is omitted, not shown as a dead control
    - _Requirements: 6.1, 6.2, 6.3, 6.9, 6.10, 7.7, 7.8, 21.1, 21.3, 21.4, 21.5, 21.6, 21.7, 21.8_

  - [ ] 4.3 Implement the settings panel
    - `src/components/SettingsPanel.tsx`: endpoint list editing with field-level errors, cross-origin base URL warning, timeout, refresh interval, Demo_Mode toggle (stored only; behavior added in 14.6), reset to defaults
    - _Requirements: 2.5, 4.1, 4.2, 4.3, 4.4_

  - [ ] 4.4 Wire the application shell
    - `src/App.tsx` and `src/main.tsx`: `AppStateProvider`, hash-based page state with no router library, per-page `ErrorBoundary`, Sidebar, TopBar, SettingsPanel, route to Overview; remaining pages are registered by later tasks as they are built
    - _Requirements: 1.4, 6.1, 6.3, 21.5_

  - [ ] 4.5 Implement the Overview page
    - `src/pages/Overview.tsx`: six metric cards with the hop-receipt tooltip, inline SVG network activity chart with empty state under 2 samples, 10 most recent events (empty until task 10.5 supplies the Timeline source), delivery summary, quick actions (Refresh all, connectivity check link to Lab scenario B1 once built, Send test message with confirmation and disabled tooltip when no Verified Agent lists a neighbor, Open Message Console)
    - Quick actions that depend on later pages are added by the tasks that create those pages
    - _Requirements: 8.1, 8.2, 8.3, 8.4, 8.5, 8.6, 8.7, 8.8, 8.9, 8.10, 8.11, 20.3, 20.5_

- [ ] 5. Checkpoint - S2 complete
  - Run the `@relaymesh/command-center` typecheck and tests. Ensure all tests pass, ask the user if questions arise.

- [ ] 6. S3: Network Topology
  - [ ] 6.1 Implement topology model
    - `src/state/topologyModel.ts`: `buildTopology` producing monitored nodes, "Not monitored" / "Unknown" neighbor nodes, direct links only when X lists Y in `neighbors`, link state (Both ends Verified, One end unreachable, Both ends unreachable, Retrying, Unknown), never more than one hop
    - _Requirements: 9.1, 9.2, 9.3, 9.4, 9.5_

  - [ ]* 6.2 Write property test for topology links
    - **Property 8: Topology links exist only for a reported, direct neighbor relationship**
    - **Validates: Requirements 9.2, 9.3, 9.4**

  - [ ] 6.3 Implement the Topology page
    - `src/pages/Topology.tsx`: SVG nodes and links, shortened `nodeId` with copy control, link tooltip stating the Agent does not report link health, packet animation on a poll-observed `done` row with Hop_Receipt, retry indicator on `attemptCount` increase, queued indicator on a 201 response, static indicators under reduced motion, keyboard-selectable node details panel, statement that multi-hop forwarding is not implemented, no dragging or link editing; register route in `App.tsx`
    - _Requirements: 9.1, 9.4, 9.5, 9.6, 9.7, 9.8, 9.9, 9.10, 9.11, 20.1, 20.2_

  - [ ]* 6.4 Write unit tests for link state derivation
    - Cover each link state and the Retrying case driven by Retrying_Rows for a given next hop
    - _Requirements: 9.5_

- [ ] 7. Checkpoint - S3 complete
  - Run the `@relaymesh/command-center` typecheck and tests. Ensure all tests pass, ask the user if questions arise.

- [ ] 8. S4: Message Console and Queue Monitor
  - [ ] 8.1 Implement request validation and submissions buffer
    - `src/api/request-validate.ts`: `validateMessageRequest` (64 lowercase hex `destinationNodeId`, JSON-parseable payload text, positive safe integer `ttlMs`, integer `hopLimit >= 1`, serialized size at most 1048576 bytes) with per-field errors
    - `src/state/submissions.ts`: last-50 in-memory submissions using `pushCapped`
    - _Requirements: 10.5, 10.12_

  - [ ] 8.4 Implement queue view functions
    - `src/state/queueViews.ts`: `filterByView` (All, Pending with `attemptCount` 0, Retrying, In flight, Completed, Failed), `searchRows` (case-insensitive `messageId` / next-hop), `sortRows`, `paginate` (50 per page)
    - _Requirements: 11.2, 11.4_

  - [ ]* 8.2 Write property test for message request validation
    - **Property 11: Message request validation matches the Agent's own acceptance rule**
    - **Validates: Requirements 10.5**

  - [ ] 8.3 Implement the Message Console page
    - `src/pages/MessageConsole.tsx`: sender selector, destination selector from latest neighbors plus manual entry, payload editor, priority (default `NORMAL`), `ttlMs` (default 86400000), `hopLimit` (default 8, tooltip that no forwarding exists), exact request body in `JsonInspector`, submit disabled while pending or sender not Verified, shows status, duration, response JSON, "Queued locally on the sender", Error_Envelope code, message, retryable and issues, follows the `messageId` in later snapshots and shows "Hop receipt from <issuingNodeId>" only for a `hop` receipt, never says "delivered to destination", unknown-outcome notice for `network` / `timeout`; register route in `App.tsx`
    - _Requirements: 10.1, 10.2, 10.3, 10.4, 10.5, 10.6, 10.7, 10.8, 10.9, 10.10, 10.11, 10.12, 10.13, 3.10, 20.1_

  - [ ]* 8.5 Write property test for queue view partitioning
    - **Property 12: Queue views partition rows without loss or duplication**
    - **Validates: Requirements 11.2**

  - [ ]* 8.6 Write property test for queue search and sort
    - **Property 13: Queue search and sort preserve the row set**
    - **Validates: Requirements 11.4**

  - [ ] 8.7 Implement the Queue Monitor page
    - `src/pages/QueueMonitor.tsx`: Agent selector, views, search, sort, 50-row paging, manual refresh, Incoming pending view showing only the count with the not-exposed statement, details drawer with fields, receipts, raw JSON, "Submitted by this dashboard session" body when available, "Agent clock" labels, "Not exposed by the Agent" for payload, priority, expiry and failure reason, stale marking with age; register route in `App.tsx`
    - _Requirements: 11.1, 11.2, 11.3, 11.4, 11.5, 11.6, 11.7, 11.8, 20.3_

- [ ] 9. Checkpoint - S4 complete
  - Run the `@relaymesh/command-center` typecheck and tests. Ensure all tests pass, ask the user if questions arise.

- [ ] 10. S5: Event Timeline and System Health
  - [ ] 10.1 Implement timeline logic
    - `src/timeline/events.ts` (`ObservedEvent`, `Annotation`, 1000-entry capped buffer, no persistence), `diff.ts` (`diffSnapshots`: one baseline event for the first snapshot, then first seen, state change, attempt increase, receipt appeared, incoming pending change), `filters.ts` (agent, `messageId` substring, category, severity)
    - _Requirements: 12.1, 12.2, 12.3, 12.4, 12.7, 12.8_

  - [ ]* 10.2 Write property test for snapshot diffing
    - **Property 9: Snapshot diffing reports a baseline once and only real changes thereafter**
    - **Validates: Requirements 12.2, 12.3**

  - [ ]* 10.3 Write property test for timeline filtering
    - **Property 10: Timeline filtering returns only matching entries**
    - **Validates: Requirements 12.7**

  - [ ] 10.4 Feed the Timeline from real observations
    - Update `AppStateProvider` and the Message Console submit path to append events: diff on each successful poll, connectivity transitions, submission accepted or rejected; Overview "recent events" reads this buffer
    - _Requirements: 12.1, 12.2, 8.8_

  - [ ]* 10.7 Write unit tests for timeline wiring
    - Verified/not Verified transitions create events, baseline creates no row events, buffer drops oldest beyond 1000
    - _Requirements: 12.2, 12.3, 12.8_

  - [ ] 10.5 Implement the Event Timeline page
    - `src/pages/Timeline.tsx`: filters, "observed at" times, separate "Agent clock" times, Annotations styled as "Note" with hide toggle, expandable JSON details, statement that events between polls can be missed and Agent logs are unavailable; register route in `App.tsx`
    - _Requirements: 12.4, 12.5, 12.6, 12.7, 12.9_

  - [ ] 10.6 Implement the System Health page
    - `src/pages/SystemHealth.tsx`: per-endpoint Verified state, base URL, `nodeId`, last check and age, last status duration, queue counts, neighbors, last error; last 20 failed requests; failed row count per Agent; "Not exposed by the Agent" for storage, uptime, version; refresh and interval selector bound to the same setting; last refresh time; no-authentication notice; register route in `App.tsx`
    - _Requirements: 13.1, 13.2, 13.3, 13.4, 13.5, 22.3_

- [ ] 11. Checkpoint - S5 complete
  - Run the `@relaymesh/command-center` typecheck and tests. Ensure all tests pass, ask the user if questions arise.

- [ ] 12. S6: Testing Laboratory
  - [ ] 12.1 Implement statistics, assertions and report
    - `src/lab/statistics.ts` (`computeStats`: min, average, max, success, failure, throughput), `assertions.ts` (helpers that only build `Assertion` objects with expected and actual), `report.ts` (JSON export with dashboard version, export time, agents, scenario results; no key material fields)
    - _Requirements: 15.4, 15.12, 17.1, 17.2, 17.5, 17.7_

  - [ ] 12.4 Define the Scenario catalogue and types
    - `src/lab/scenarios.ts`: `Scenario`, `Assertion`, `ScenarioResult`, `LabRunContext` types and the Appendix A table verbatim (A1 to A6, B1 to B3, C1 to C4, D1, D2, E1 to E16, F1 to F4, G1 to G3), with unsupported rows C3, C4, D2, E16, F4 carrying their stated reasons and no `run`
    - _Requirements: 15.1, 15.2, 15.6, 25.2_

  - [ ]* 12.2 Write property test for Lab statistics
    - **Property 14: Lab statistics are internally consistent**
    - **Validates: Requirements 17.4, 17.5, 17.7**

  - [ ]* 12.3 Write property test for report export
    - **Property 17: Exported Lab report round-trips and never contains key material**
    - **Validates: Requirements 17.1, 17.2**

  - [ ] 12.5 Implement the Lab runner
    - `src/lab/runner.ts`: run one, one category, or the supported suite (Automatic only); statuses Passed, Failed, Running, Skipped, Unsupported plus Not run; skip with named unmet precondition; operator steps with "Done" control, 120 s timeout marking Skipped, step verified through API; start and finish events to the Timeline; clear results
    - _Requirements: 15.3, 15.4, 15.5, 15.7, 15.8, 15.9, 15.10, 15.11, 15.12, 15.13_

  - [ ] 12.6 Implement Scenarios A1 to C2 (categories A, B, C)
    - `src/lab/scenarios-abc.ts`: `run` functions for A1 to A6, B1 to B3 (operator), C1 (operator), C2, asserting only against real client responses
    - _Requirements: 15.9, 15.12, Appendix A rows A1 to A6, B1 to B3, C1, C2_

  - [ ] 12.7 Implement Scenarios D1 and E1 to F3
    - `src/lab/scenarios-def.ts`: `run` functions for D1 (operator), E1 to E15 using `rawRequest`, F1 to F3
    - _Requirements: 15.9, 15.12, 16.5, Appendix A rows D1, E1 to E15, F1 to F3_

  - [ ] 12.8 Implement performance Scenarios G1 to G3
    - `src/lab/scenarios-g.ts`: configurable message count (1 to 200, default 20) and concurrency (1 to 20, default 5), statistics via `computeStats`, label "Measured from this browser through the dev proxy. Not a benchmark of the Agent."
    - _Requirements: 17.4, 17.5, 17.6, Appendix A rows G1 to G3_

  - [ ] 12.9 Implement the Lab page and registry
    - `src/lab/registry.ts` merging catalogue metadata with the `run` functions; `src/pages/Lab.tsx`: target Agent labels and base URLs shown before any run, categories, per-scenario cards, run controls, confirmation dialog for Writing_Scenarios (names target Agents, rows cannot be deleted, message count), no control for Unsupported scenarios, statement that C3, C4, D2, E16 and F4 are covered by the relay-agent Vitest suite, assertion list with expected and actual, request and response details, Export report (disabled without results), clear results with confirmation; register route in `App.tsx`; wire Overview quick action "Run connectivity check" to B1
    - _Requirements: 8.9, 15.1, 15.2, 15.6, 15.7, 15.10, 16.1, 16.2, 16.3, 16.4, 17.1, 17.3, 25.2_

  - [ ]* 12.10 Write unit tests for the Lab runner and assertions
    - Fake client: skip on unmet precondition, confirm-before-write cancel path, operator step timeout marks Skipped, assertion expected vs actual recorded, Unsupported scenarios never executed
    - _Requirements: 15.5, 15.6, 15.9, 15.12, 16.2_

- [ ] 13. Checkpoint - S6 complete
  - Run the `@relaymesh/command-center` typecheck and tests. Ensure all tests pass, ask the user if questions arise.

- [ ] 14. S7: Presentation Mode, Demo Mode and Documentation
  - [ ] 14.1 Implement scene definitions and controller
    - `src/presentation/scenes.ts` (seven scenes, captions of at most 60 words, Live or Illustrative kind, scene 5 states hop receipt is not destination processing, scene 6 uses only README facts and no test count, scene 7 lists Requirement 25.1 limitations, any Village A/B/C diagram labelled "Illustrative, planned"), `controller.ts` (`nextScene`, `previousScene`, `advanceIfDue`, pause, 15 s default auto-advance, manual-only under reduced motion)
    - _Requirements: 18.2, 18.3, 18.4, 18.5, 18.10, 18.11, 18.12, 18.13, 25.1_

  - [ ] 14.3 Implement live scene content
    - `src/presentation/liveContent.ts`: pure functions for scenes 2 to 5 returning real data or `undefined`; label "Live data" only when defined, otherwise "Illustrative" plus the action that would create data
    - _Requirements: 18.6, 18.7, 18.9_

  - [ ] 14.6 Implement Demo Mode
    - `src/demo/sampleData.ts` (frozen sample dataset with non-colliding `nodeId` values); update `AppStateProvider` to cancel polling on enable and refresh all on disable; Overview and Topology render sample data labelled "Sample data" with persistent banner "Demo Mode: sample data, not a live network"; Message Console, Lab and Queue Monitor show a disabled state; sample data never reaches the Timeline, Lab results or exports
    - _Requirements: 7.6, 19.1, 19.2, 19.3, 19.4, 19.5_

  - [ ]* 14.2 Write property test for scene navigation
    - **Property 15: Presentation scene navigation stays within bounds and respects pause**
    - **Validates: Requirements 18.2, 18.3, 18.4**

  - [ ]* 14.4 Write property test for scene labelling
    - **Property 16: A Presentation scene is labelled Illustrative whenever it has no live content**
    - **Validates: Requirements 18.6, 18.9**

  - [ ] 14.5 Implement the Presentation overlay
    - Full-viewport overlay using the Fullscreen API where available, next, previous, pause, exit, progress "n of 7", keyboard shortcuts (Right, Left, Space, Escape), copy-all-captions control, read-only (only `GET /status`, never submits); enable the TopBar Presentation_Mode control in `TopBar` and `App.tsx`
    - _Requirements: 18.1, 18.3, 18.5, 18.8, 6.3_

  - [ ] 14.7 Implement the Documentation page
    - `src/pages/Documentation.tsx`: sections for the problem, store-and-forward, architecture, core library, relay agent, SQLite storage, HTTP transport, sender and receiver flow, retry and recovery, current limitations, roadmap labelled "Planned", repository links; each section names its source README; dashboard run instructions and the static-build limitation; no-authentication notice; register route in `App.tsx`
    - _Requirements: 2.8, 14.1, 14.2, 14.3, 14.4, 14.5, 20.2, 22.3, 25.1_

  - [ ]* 14.8 Write unit tests for Demo Mode isolation and static content
    - Demo Mode never writes to Timeline, Lab results or export; indicator shows Demo Mode; Documentation and Presentation scene 7 contain every limitation from Requirement 25.1
    - _Requirements: 19.5, 25.1_

- [ ] 15. Checkpoint - S7 complete
  - Run the `@relaymesh/command-center` typecheck and tests. Ensure all tests pass, ask the user if questions arise.

- [ ] 16. S8: Verification pass
  - [ ] 16.1 Add the single Playwright smoke test
    - First add a short note to `design.md` naming the dev dependency (`@playwright/test`, version) and the reason (Requirement 1.5), then install it as a devDependency of `@relaymesh/command-center`
    - `tests/command-center/smoke.spec.ts`: exactly one test that loads the built dashboard via `vite preview` with no Agent running, asserts the shell renders and the connection indicator shows Disconnected
    - _Requirements: 1.5, 23.4_

  - [ ] 16.2 Add run instructions and manual verification record
    - `apps/command-center/README.md` and `docs/command-center-manual-verification.md`: run commands (`pnpm --filter @relaymesh/command-center dev` and `preview`), throwaway Agent setup with temporary key and database files using commands from `nodes/relay-agent/README.md`, and a checklist of the Requirement 23.5 checks with every row initially "not run"
    - _Requirements: 2.8, 16.6, 23.5, 23.6_

- [ ] 17. Final checkpoint - Repository regression
  - Run `pnpm typecheck`, `pnpm build` and `pnpm test` at the repository root, confirm pre-existing core and relay-agent tests are unchanged and passing. Leave all changes unstaged and uncommitted. Ensure all tests pass, ask the user if questions arise.
  - _Requirements: 23.1, 24.1, 24.2_

## Notes

- Tasks marked with `*` are optional and can be skipped for a faster MVP.
- Each task references specific requirements for traceability. Task numbers within a stage are not always in execution order; the dependency graph below is authoritative.
- Property tests use `fast-check`, at least 100 runs, Node environment, tagged `// Feature: relaymesh-command-center, Property N: <text>`.
- The manual two-Agent verification run (Requirement 23.5) is performed by a person; task 16.2 only prepares the record, and unrun checks stay marked "not run".
- Scope limits (scope-24h): JSON and HTTP only, no WebSocket, no CBOR, no conflict-resolution UI, one Playwright test, nothing beyond this spec.

## Task Dependency Graph

```json
{
  "waves": [
    { "id": 0, "tasks": ["1.1"] },
    { "id": 1, "tasks": ["1.2"] },
    { "id": 2, "tasks": ["1.3", "1.5"] },
    { "id": 3, "tasks": ["1.4", "1.7"] },
    { "id": 4, "tasks": ["1.6", "1.8"] },
    { "id": 5, "tasks": ["2"] },
    { "id": 6, "tasks": ["3.1", "3.4"] },
    { "id": 7, "tasks": ["3.2", "3.3", "3.5", "3.6", "3.7", "3.8", "4.1"] },
    { "id": 8, "tasks": ["3.9", "3.10", "4.2"] },
    { "id": 9, "tasks": ["4.3", "4.5"] },
    { "id": 10, "tasks": ["4.4"] },
    { "id": 11, "tasks": ["5"] },
    { "id": 12, "tasks": ["6.1"] },
    { "id": 13, "tasks": ["6.2", "6.3", "6.4"] },
    { "id": 14, "tasks": ["7"] },
    { "id": 15, "tasks": ["8.1", "8.4"] },
    { "id": 16, "tasks": ["8.2", "8.3", "8.5", "8.6"] },
    { "id": 17, "tasks": ["8.7"] },
    { "id": 18, "tasks": ["9"] },
    { "id": 19, "tasks": ["10.1"] },
    { "id": 20, "tasks": ["10.2", "10.3", "10.4"] },
    { "id": 21, "tasks": ["10.5", "10.7"] },
    { "id": 22, "tasks": ["10.6"] },
    { "id": 23, "tasks": ["11"] },
    { "id": 24, "tasks": ["12.1", "12.4"] },
    { "id": 25, "tasks": ["12.2", "12.3", "12.5", "12.6", "12.7", "12.8"] },
    { "id": 26, "tasks": ["12.9", "12.10"] },
    { "id": 27, "tasks": ["13"] },
    { "id": 28, "tasks": ["14.1", "14.3", "14.6"] },
    { "id": 29, "tasks": ["14.2", "14.4", "14.5"] },
    { "id": 30, "tasks": ["14.7", "14.8"] },
    { "id": 31, "tasks": ["15"] },
    { "id": 32, "tasks": ["16.1", "16.2"] },
    { "id": 33, "tasks": ["17"] }
  ]
}
```
