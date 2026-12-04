# Requirements Document

## Introduction

The RelayMesh Command Center is a browser dashboard for operating and demonstrating the relay agents that exist in this repository today. It reads agent state, submits real messages, runs a catalogue of API-level tests, and presents the store-and-forward story. It is a client of the relay agent's public HTTP API and nothing else.

### Facts verified in the repository (the basis of every requirement)

- **Agent API.** `nodes/relay-agent/src/routes.ts` registers exactly three routes: `POST /messages`, `POST /bundles` and `GET /status`. Every non-2xx response is an Error_Envelope `{ error: { code, message, retryable, issues? } }`. The codes are in `nodes/relay-agent/src/errors.ts`. Request bodies are limited to 1 048 576 bytes and must be `application/json`.
- **`GET /status` is the only read API.** It returns `nodeId`, `neighbors[{nodeId,url}]`, outgoing counts (`pending`, `in_flight`, `done`, `failed`), outgoing `rows[{messageId, nextHopNodeId, attemptCount, nextAttemptAt, state, receipts[]}]`, and `queues.incoming.pending` as a count. It exposes no payloads, no priority, no expiry, no failure reason, no incoming message list, no completed-incoming history, no storage path or size, no uptime, and no version.
- **No event or log API.** Agent logs go to the agent's stdout and stderr. A browser cannot read them.
- **No CORS.** No `@fastify/cors` and no `Access-Control-*` header exists anywhere in the repository. An `OPTIONS` preflight reaches the agent's not-found handler and returns a 404 Error_Envelope. A browser on another origin therefore cannot read agent responses, and cannot send `POST` with `Content-Type: application/json` at all. The requirement "do not modify relay-agent behavior" rules out adding CORS to the agent. The Command Center therefore reaches agents through a same-origin forwarding proxy in the Vite dev and preview servers.
- **Agents bind to `localhost`.** The agent README shows `"host":"::1"` for a listening agent, so proxy targets use the hostname `localhost` and not `127.0.0.1`.
- **Neighbor URLs and configuration are not controllable over the API.** Neighbors are fixed at agent start (CLI or environment). The API cannot add, remove or change a neighbor, cannot stop or start an agent, and cannot inject faults.
- **`@relaymesh/core` cannot be imported at runtime in a browser.** Its `index.ts` re-exports `openStorage` (`better-sqlite3`) and identity code (`libsodium`, Node file access).
- **`apps/disaster-response` is a placeholder** (one `<h1>`). `.kiro/steering/architechture.md` reserves it for the disaster-response application. The Command Center is an operations tool, so it is built as a new workspace package, `apps/command-center` (`@relaymesh/command-center`). The existing `apps/*` workspace glob already includes it.
- **Installed dependencies.** React 19, Vite 6, `@vitejs/plugin-react`, Vitest 3 and TypeScript 5 are installed. No icon library, no router, no DOM test environment (`jsdom`, `happy-dom`, Testing Library) and no Playwright are installed.

### Not implemented in the repository (must never be shown as working)

Multi-hop forwarding, end-to-end (destination) delivery receipts, signing or encryption in the delivery flow, any consumer of incoming messages, persistent neighbor configuration (neighbor URLs live only in agent configuration), a disaster-response application, WebSocket transport, and conflict-resolution UI.

### Scope rules (from `.kiro/steering/scope-24h.md`)

24-hour build, JSON only, HTTP only, never implement more than this spec, at most one Playwright smoke test. Items in the brief that the existing API cannot support are listed as Unsupported in the requirements below and in the Out of Scope section.

## Glossary

- **Command_Center**: The `apps/command-center` browser application specified here.
- **Agent**: A running relay agent process (`nodes/relay-agent`) with its own identity, SQLite database and HTTP API.
- **Agent_Endpoint**: A Command_Center settings entry consisting of a label, a base URL and an enabled flag. It identifies one Agent.
- **Agent_Proxy**: The forwarding rules in the Vite dev server and Vite preview server that map a same-origin path prefix to an Agent's `http://localhost:<port>` address.
- **API_Client**: The single Command_Center module that performs every HTTP request to an Agent.
- **Status_Snapshot**: The validated body of one successful `GET /status` response, plus the dashboard time at which it was received and the request duration.
- **Verified**: An Agent_Endpoint is Verified when its most recent `GET /status` returned HTTP 200 with a body that passes the API_Client shape check.
- **Outgoing_Row**: One element of `queues.outgoing.rows` in a Status_Snapshot.
- **Retrying_Row**: An Outgoing_Row whose `state` is `pending` and whose `attemptCount` is greater than 0.
- **Hop_Receipt**: A delivery receipt with `receiptType` `hop`. It proves only that the next-hop Agent durably stored the Bundle.
- **Error_Envelope**: The JSON body of every non-2xx Agent response.
- **Observed_Event**: A timeline entry produced from a real API response or from a difference between two consecutive Status_Snapshots of the same Agent.
- **Annotation**: An explanatory timeline note written by the Command_Center. An Annotation is never an Observed_Event.
- **Timeline**: The in-memory, ordered collection of Observed_Events and Annotations.
- **Lab**: The Testing Laboratory page.
- **Scenario**: One test definition in the Lab. Its mode is Automatic, Operator-assisted or Unsupported.
- **Operator_Assisted_Scenario**: A Scenario in which the Command_Center asks the human operator to stop or restart an Agent process and then verifies the result through the API.
- **Writing_Scenario**: A Scenario that causes an Agent to persist new rows (outgoing or incoming). Persisted rows cannot be deleted through the API.
- **Presentation_Mode**: The full-screen guided seven-scene walkthrough.
- **Live_Content**: UI content computed from Status_Snapshots or API responses received in the current session.
- **Illustrative_Content**: UI content that is not computed from Agent data. It always carries a visible "Illustrative" label.
- **Demo_Mode**: A user-enabled mode in which the Command_Center contacts no Agent and shows labelled sample data on the Overview and Network Topology pages only.
- **Settings_Store**: Browser `localStorage` holding Command_Center settings. It never holds payloads, messages, keys or snapshots.

## Requirements

### Requirement 1: Hosting, stack and dependency constraints

**User Story:** As a maintainer, I want the dashboard to fit the existing monorepo without disturbing other packages, so that existing tests and contracts stay intact.

#### Acceptance Criteria

1. THE Command_Center SHALL be a new workspace package at `apps/command-center` named `@relaymesh/command-center`, using React, TypeScript in strict mode and Vite at the versions already installed in the repository.
2. THE Command_Center SHALL leave `apps/disaster-response`, `nodes/relay-agent` and `packages/relaymesh-core` unmodified.
3. THE Command_Center SHALL provide the scripts `dev`, `build` (type check, then Vite build), `typecheck` and `test`, and a `vitest.config.ts` with a project `name`, so that the root commands `pnpm test`, `pnpm typecheck` and `pnpm build` include the package.
4. THE Command_Center SHALL add no third-party runtime dependency beyond React and React DOM. Icons SHALL be inline SVG components, and navigation SHALL use component state with a URL hash and no router library.
5. WHERE a development dependency is added for testing (a DOM test environment or Playwright), THE design document SHALL state the package, its version and the reason before the dependency is installed.
6. THE Command_Center SHALL define its own TypeScript types and runtime shape checks for the Agent HTTP contract, and SHALL import no runtime value from `@relaymesh/core`. A type-only import from `@relaymesh/core` is permitted.
7. THE Command_Center SHALL organize its source into separate modules for UI components, the API_Client, Agent_Endpoint configuration, application state, Lab scenario definitions and runner, the Presentation_Mode controller, Observed_Event formatting, and styles.
8. THE Command_Center SHALL contain no routing, queueing or protocol logic of an Agent. Its only Agent interaction SHALL be the three public HTTP routes.

### Requirement 2: Same-origin access to Agents without changing Agent behavior

**User Story:** As an operator, I want the browser to talk to my local agents, so that the dashboard shows real data without weakening agent security.

#### Acceptance Criteria

1. THE Agent_Proxy SHALL forward requests under the path prefix `/agents/a` to `http://localhost:4001` and under `/agents/b` to `http://localhost:4002` by default, in both `vite` (dev) and `vite preview`.
2. WHERE the environment variables `COMMAND_CENTER_AGENT_A_URL` or `COMMAND_CENTER_AGENT_B_URL` are set when Vite starts, THE Agent_Proxy SHALL use their values as the proxy targets instead of the defaults.
3. THE Agent_Proxy SHALL strip the path prefix before forwarding, so that `/agents/a/status` reaches the Agent as `/status`.
4. THE Command_Center SHALL default its two Agent_Endpoints to the base URLs `/agents/a` and `/agents/b`, labelled "Agent A" and "Agent B".
5. WHEN a user enters an Agent_Endpoint base URL whose origin differs from the dashboard origin, THE Command_Center SHALL show a warning that browsers block responses from the current Agent because it sends no CORS headers.
6. IF a request fails with a network-level error that the browser does not distinguish from a CORS block, THEN THE API_Client SHALL report an error message that names both causes: Agent not running or not reachable, and cross-origin request blocked.
7. THE Command_Center SHALL NOT disable browser security features, and SHALL NOT require any change to Agent responses or headers.
8. THE project documentation SHALL state that a static production build served without the Agent_Proxy cannot reach Agents, and that the supported ways to run the dashboard are `pnpm --filter @relaymesh/command-center dev` and `... preview`.

### Requirement 3: Agent API client

**User Story:** As a developer, I want one centralized, well-behaved HTTP client, so that every page handles timeouts, errors and cancellation the same way.

#### Acceptance Criteria

1. THE API_Client SHALL expose operations for `GET /status`, `POST /messages` and `POST /bundles`, and a raw-request operation used only by the Lab.
2. THE API_Client SHALL send every request without credentials and without cookies.
3. WHEN a request exceeds the configured timeout, THE API_Client SHALL abort the request and return an error of kind `timeout`. The default timeout SHALL be 5 000 ms and the configurable range SHALL be 1 000 ms to 60 000 ms.
4. THE API_Client SHALL support cancellation through an `AbortSignal`, and SHALL return an error of kind `aborted` for a cancelled request.
5. WHEN a non-2xx response carries a valid Error_Envelope, THE API_Client SHALL return its `code`, `message`, `retryable`, `issues` and the HTTP status.
6. IF a non-2xx response body is not a valid Error_Envelope, THEN THE API_Client SHALL return an error of kind `invalid_response` that includes the HTTP status.
7. IF a 2xx response body does not pass the shape check for its route, THEN THE API_Client SHALL return an error of kind `invalid_response`, and the Command_Center SHALL NOT treat the Agent as Verified.
8. THE API_Client SHALL classify errors into exactly these kinds: `network`, `timeout`, `aborted`, `http_error`, `invalid_response`.
9. THE API_Client SHALL NOT retry `POST /messages` or `POST /bundles` automatically.
10. IF a `POST /messages` request ends with `network` or `timeout`, THEN THE Command_Center SHALL report that the outcome is unknown and that the message may or may not have been stored, and SHALL direct the user to the Queue Monitor.
11. THE API_Client SHALL NOT write request or response payloads to the browser console.
12. FOR ALL values accepted by the `GET /status` shape check, serializing the value to JSON and checking it again SHALL succeed (round-trip property of the shape check on generated Status_Snapshots).

### Requirement 4: Settings and Agent_Endpoint configuration

**User Story:** As an operator, I want to configure which agents the dashboard watches, so that I can point it at any local setup.

#### Acceptance Criteria

1. THE Command_Center SHALL provide a settings panel, reachable from the sidebar and the top bar, containing: the list of Agent_Endpoints (label, base URL, enabled), the request timeout, the auto-refresh interval, the Demo_Mode toggle and a reset-to-defaults action.
2. THE Command_Center SHALL allow 1 to 8 Agent_Endpoints and SHALL require each label to be 1 to 40 characters and unique.
3. IF a base URL is not a same-origin path starting with `/` or an absolute `http:` or `https:` URL, THEN THE Command_Center SHALL reject the entry with a message naming the field.
4. WHEN settings change, THE Command_Center SHALL persist them to the Settings_Store and apply them without a page reload.
5. WHEN the Settings_Store holds data that fails runtime validation, THE Command_Center SHALL fall back to the defaults and show a notice.
6. THE Settings_Store SHALL hold no payload, no message identifier history, no Status_Snapshot and no key material.

### Requirement 5: Status polling and refresh

**User Story:** As an operator, I want fresh data without hammering the agents, so that the dashboard is accurate and light.

#### Acceptance Criteria

1. WHEN the Command_Center starts, THE Command_Center SHALL request `GET /status` once from every enabled Agent_Endpoint.
2. WHEN the user activates a refresh control, THE Command_Center SHALL request `GET /status` from every enabled Agent_Endpoint and cancel any `GET /status` request still pending for the same Agent.
3. THE auto-refresh interval options SHALL be Off, 2 s, 5 s, 10 s and 30 s, with 5 s as the default.
4. WHILE a `GET /status` request to an Agent is pending, THE Command_Center SHALL NOT start another `GET /status` request to that Agent from the auto-refresh timer.
5. WHILE the browser tab is hidden, THE Command_Center SHALL suspend auto-refresh, and WHEN the tab becomes visible, THE Command_Center SHALL refresh immediately.
6. WHEN a `GET /status` request fails, THE Command_Center SHALL keep the last successful Status_Snapshot, mark it stale with its age, and mark the Agent not Verified.
7. THE Command_Center SHALL keep, per Agent, the latest Status_Snapshot and the last 60 samples of queue counts (`pending`, `in_flight`, `done`, `failed`, incoming `pending`) in memory only.

### Requirement 6: Application shell, theme and typography

**User Story:** As an operator, I want a polished dark network-operations interface, so that the dashboard is comfortable to use and to present.

#### Acceptance Criteria

1. THE Command_Center SHALL provide a collapsible sidebar with the brand "RELAYMESH", the subtitle "OFFLINE-FIRST NETWORK", and navigation entries in this order: Overview, Network Topology, Message Console, Queue Monitor, Testing Laboratory, Event Timeline, System Health, Documentation.
2. THE sidebar SHALL show at its bottom: a connection status, the dashboard version (read from the package version at build time), a link to the Documentation page, and a settings control.
3. THE Command_Center SHALL provide a top bar with the current page title, the global connection indicator, a refresh control, a Presentation_Mode control and a settings control.
4. THE Command_Center SHALL use the palette: background `#080D16`, secondary background `#0D1421`, card `#111C2C`, elevated `#172438`, cyan `#35D6E8`, teal `#16B8A6`, green `#35D07F`, amber `#F4B860`, red `#F16B73`, primary text `#EAF2FC`, secondary text `#91A2B8`, with subtle borders.
5. THE Command_Center SHALL load the fonts Jost (interface and body), Raleway (headings and metrics) and Yarndings 20 Charted through the Google Fonts import supplied in the project brief, and SHALL define system fallback font stacks for all three.
6. THE Command_Center SHALL remain fully usable when the font import fails, because the dashboard is intended for networks that may be offline.
7. THE Command_Center SHALL use Yarndings 20 Charted only on decorative elements marked `aria-hidden`, at most one per page view, and SHALL NOT use it for text, labels, status indicators or any icon that carries meaning.
8. WHEN the viewport is 1920x1080 or 1366x768, THE Command_Center SHALL display every page without horizontal page scrolling and without clipped content.
9. WHILE the viewport width is below 900 px, THE Command_Center SHALL present the sidebar as an off-canvas drawer opened from the top bar, and every page SHALL remain usable down to a width of 360 px.
10. WHEN the user collapses the sidebar, THE Command_Center SHALL show icons with accessible names and tooltips, and SHALL remember the choice in the Settings_Store.

### Requirement 7: Global connection indicator

**User Story:** As an operator, I want an honest connection status, so that I never believe the network is up when it is not.

#### Acceptance Criteria

1. THE top bar SHALL show exactly one of: Checking, Connected, Partially Connected, Disconnected, Demo Mode.
2. WHILE no `GET /status` has completed for any enabled Agent_Endpoint since startup, THE indicator SHALL show Checking.
3. WHILE every enabled Agent_Endpoint is Verified, THE indicator SHALL show Connected.
4. WHILE at least one and not all enabled Agent_Endpoints are Verified, THE indicator SHALL show Partially Connected.
5. WHILE no enabled Agent_Endpoint is Verified and at least one check has completed, THE indicator SHALL show Disconnected.
6. WHILE Demo_Mode is enabled, THE indicator SHALL show Demo Mode and SHALL NOT show Connected.
7. THE indicator SHALL pair each state with a distinct icon and text label so that the state is not conveyed by colour alone, and its tooltip SHALL list each Agent_Endpoint with its Verified state and the age of its last check.
8. THE Command_Center SHALL use the word "Connected" only for the dashboard-to-Agent API connection and SHALL NOT use it for Agent-to-Agent link state.

### Requirement 8: Overview page

**User Story:** As an operator, I want a one-screen summary of the network, so that I can judge its state at a glance.

#### Acceptance Criteria

1. THE Overview SHALL show metric cards for: configured nodes, reachable nodes, outgoing queued, incoming pending, completed (hop receipt), and failed and retrying.
2. THE "configured nodes" card SHALL show the count of enabled Agent_Endpoints, and the "reachable nodes" card SHALL show the count of Verified Agent_Endpoints.
3. THE "outgoing queued" card SHALL show the sum of `pending` and `in_flight` across Verified Agents, THE "incoming pending" card SHALL show the sum of `queues.incoming.pending`, THE "completed (hop receipt)" card SHALL show the sum of `done`, and THE "failed and retrying" card SHALL show the sum of `failed` and, separately, the count of Retrying_Rows.
4. THE "completed (hop receipt)" card SHALL carry a tooltip stating that `done` means the next-hop Agent stored the message and does not mean end-to-end delivery.
5. WHILE no Agent_Endpoint is Verified, THE queue metric cards SHALL show "Unavailable" and SHALL NOT show 0.
6. WHILE some but not all Agent_Endpoints are Verified, THE queue metric cards SHALL sum only Verified Agents and SHALL show "n of m agents reporting".
7. THE Overview SHALL show a network activity panel plotting the retained queue-count samples per Agent as an inline SVG chart, and WHEN fewer than 2 samples exist, THE panel SHALL show an empty state instead of a chart.
8. THE Overview SHALL show the 10 most recent Observed_Events and a delivery summary with the totals per outgoing state and per Agent.
9. THE Overview SHALL provide quick actions: Refresh all Agents, Run connectivity check (Lab scenario B1), Send test message, and Open Message Console.
10. WHEN the user activates Send test message, THE Command_Center SHALL show a confirmation naming the sender Agent and the destination, and ON confirmation THE Command_Center SHALL send a real `POST /messages` from the first Verified Agent that lists at least one neighbor, to its first neighbor, with a payload that identifies the message as a dashboard test.
11. IF no Verified Agent lists a neighbor, THEN THE Send test message action SHALL be disabled with a tooltip stating the reason.

### Requirement 9: Network Topology page

**User Story:** As an operator, I want to see how the agents are connected and what is happening on each link, so that I can explain the network truthfully.

#### Acceptance Criteria

1. THE Topology SHALL draw one node per enabled Agent_Endpoint, labelled with its label and, once known, its `nodeId` (shortened, with a control to copy the full value).
2. WHEN a Status_Snapshot lists a neighbor `nodeId` that matches no monitored Agent, THE Topology SHALL draw that neighbor as a node marked "Not monitored" with reachability "Unknown".
3. THE Topology SHALL draw a link from Agent X to Agent Y only when the latest Status_Snapshot of X lists the `nodeId` of Y in `neighbors`, and SHALL NOT draw any other link.
4. THE Topology SHALL NOT draw, animate or describe any path that crosses more than one link, and SHALL state on the page that multi-hop forwarding is not implemented.
5. THE Topology SHALL colour and label each node by reachability (Verified, Unreachable, Unknown) and each link by a state derived from its data: "Both ends Verified", "One end unreachable", "Both ends unreachable", "Retrying" (the sender has at least one Retrying_Row for that next hop), or "Unknown". THE link tooltip SHALL state that the Agent does not report link health and that the state is derived from reachability and queue rows.
6. WHEN a poll observes an Outgoing_Row on Agent X to next hop Y change to `done` with a Hop_Receipt, THE Topology SHALL animate one packet from X to Y along that link.
7. WHEN a poll observes the `attemptCount` of an Outgoing_Row increase, THE Topology SHALL show a retry indicator on that link.
8. WHEN a `POST /messages` response with HTTP 201 is received, THE Topology SHALL show a queued indicator on the sender node and SHALL NOT animate a packet along a link.
9. WHILE the user's system setting prefers reduced motion, THE Topology SHALL replace animations with static indicators.
10. WHEN the user selects a node by pointer or keyboard, THE Topology SHALL show a details panel with: label, `nodeId`, base URL host and port, reachability, queue summary (`pending`, `in_flight`, `done`, `failed`, incoming `pending`), the time of the last successful status check, the Agent's configured neighbors with their URLs, and the node's recent Observed_Events.
11. THE Topology SHALL NOT support dragging nodes, editing links or starting and stopping Agents.

### Requirement 10: Message Console

**User Story:** As an operator, I want to submit real messages to a chosen agent and see exactly what it answered, so that I can verify submission and delivery.

#### Acceptance Criteria

1. THE Message Console SHALL provide: a sender selector listing enabled Agent_Endpoints, a destination selector listing the neighbors in the sender's latest Status_Snapshot plus a manual entry field, a payload editor, a priority selector, a `ttlMs` field and a `hopLimit` field.
2. THE Message Console SHALL offer exactly the fields of `POST /messages`: `destinationNodeId`, `payload`, `priority`, `ttlMs`, `hopLimit`. THE Message Console SHALL offer no message kind field, because the Agent always sets `kind` to `DATA`.
3. THE priority selector SHALL offer `CRITICAL`, `HIGH`, `NORMAL` and `LOW`, with `NORMAL` as the default. THE `ttlMs` field SHALL default to 86400000 and THE `hopLimit` field SHALL default to 8.
4. THE Message Console SHALL show a tooltip on `hopLimit` stating that the value is stored in the Bundle and that no forwarding exists to use it.
5. THE Message Console SHALL validate before sending: `destinationNodeId` matches 64 lowercase hexadecimal characters, the payload text parses as JSON, `ttlMs` is a positive safe integer, `hopLimit` is an integer of at least 1, and the serialized request body is at most 1 048 576 bytes. IF a check fails, THEN THE Message Console SHALL show the field error and SHALL NOT send the request.
6. THE Message Console SHALL show the exact request body that will be sent, in a JSON inspector, before submission.
7. WHEN the user submits, THE Message Console SHALL send a real `POST /messages` to the selected sender through the API_Client and SHALL disable the submit control until the response or error arrives.
8. WHEN a response arrives, THE Message Console SHALL show the HTTP status, the request duration, the response JSON, and, for HTTP 201, the `messageId`, `state` and `nextHopNodeId`.
9. WHEN a response with HTTP 201 arrives, THE Message Console SHALL label the result "Queued locally on the sender" and SHALL state that this confirms local persistence only.
10. WHEN an Error_Envelope arrives, THE Message Console SHALL show its `code`, `message`, `retryable` and each `issue` with its `path`, and SHALL NOT show a success state.
11. WHEN a message is accepted, THE Message Console SHALL follow that `messageId` in subsequent Status_Snapshots and show its Outgoing_Row `state`, `attemptCount` and receipts, and SHALL show "Hop receipt from <issuingNodeId>" only after a receipt of type `hop` appears. THE Message Console SHALL NOT use the words "delivered to destination" for this state.
12. THE Message Console SHALL keep, in memory only, the last 50 submissions of the current session (request body, response, duration), and the Queue Monitor MAY show the stored request body for a matching `messageId` labelled "Submitted by this dashboard session".
13. IF the sender is not Verified, THEN THE Message Console SHALL disable submission and show the reason.

### Requirement 11: Queue Monitor

**User Story:** As an operator, I want to inspect the queues of each agent, so that I can see what is waiting, retrying, done or failed.

#### Acceptance Criteria

1. THE Queue Monitor SHALL show, for a selected Agent, the Outgoing_Rows from its latest Status_Snapshot with the columns `messageId`, next-hop `nodeId`, `state`, `attemptCount`, `nextAttemptAt` and receipt count.
2. THE Queue Monitor SHALL offer these views: All outgoing, Pending (state `pending` and `attemptCount` 0), Retrying (Retrying_Rows), In flight (`in_flight`), Completed with Hop_Receipt (`done`), Failed (`failed`), and Incoming pending.
3. THE Incoming pending view SHALL show only the count from `queues.incoming.pending` and SHALL state that individual incoming messages are not exposed by `GET /status`.
4. THE Queue Monitor SHALL support search by substring of `messageId` or next-hop `nodeId`, sorting by any column, a manual refresh, and paging at 50 rows per page.
5. WHEN the user selects a row, THE Queue Monitor SHALL open a details drawer with the row's fields, its receipts, a raw JSON view, and, when available, the request body from Requirement 10.12 labelled "Submitted by this dashboard session".
6. THE Queue Monitor SHALL display `nextAttemptAt` and receipt times as Agent-clock timestamps converted to local time, and SHALL label them "Agent clock".
7. THE Queue Monitor SHALL NOT show payload, priority, expiry, failure reason or any field absent from `GET /status`, and the drawer SHALL state "Not exposed by the Agent" for these.
8. WHILE the selected Agent is not Verified, THE Queue Monitor SHALL show the last Status_Snapshot marked stale with its age, or an empty state when no snapshot exists.

### Requirement 12: Event Timeline

**User Story:** As an operator, I want a trustworthy history of what the dashboard actually observed, so that I can follow a message through the system.

#### Acceptance Criteria

1. THE Timeline SHALL contain only Observed_Events derived from API_Client results and Status_Snapshot differences, and Annotations.
2. THE Timeline SHALL produce Observed_Events for: Agent became Verified, Agent became not Verified, submission accepted, submission rejected, outgoing row first seen after the baseline, outgoing row state change, `attemptCount` increase, receipt appeared, incoming pending count change, Lab run started, and Lab run finished.
3. WHEN the first Status_Snapshot of an Agent is received, THE Timeline SHALL record one baseline event with the queue counts and SHALL NOT create row events for rows that already exist.
4. THE Timeline SHALL record, for each Observed_Event: a unique id, the dashboard observation time, severity (`info`, `success`, `warning`, `error`), category (`connectivity`, `submission`, `delivery`, `retry`, `receiver`, `lab`, `system`), the Agent label and `nodeId` when known, the `messageId` when known, a one-line summary, and expandable JSON details.
5. THE Timeline SHALL label each time as "observed at" and SHALL show Agent-clock times (for example `receiptTime`) separately and labelled "Agent clock".
6. THE Timeline SHALL display Annotations with a distinct style and label "Note", and SHALL provide a toggle to hide them.
7. THE Timeline SHALL support filtering by Agent, `messageId` substring, category and severity.
8. THE Timeline SHALL retain at most 1 000 entries in memory and discard the oldest first, and SHALL NOT persist entries across page reloads.
9. THE Timeline SHALL state that events occurring between two polls can be missed and that Agent logs are not available to the browser.

### Requirement 13: System Health

**User Story:** As an operator, I want per-agent health details, so that I can diagnose connectivity and queue problems.

#### Acceptance Criteria

1. THE System Health page SHALL show, for each Agent_Endpoint: Verified state, base URL, `nodeId`, last check time and age, last `GET /status` duration, queue counts, the neighbor list with URLs, and the last error kind and message.
2. THE System Health page SHALL show a recent failures list containing the last 20 failed API_Client requests and the count of Outgoing_Rows in state `failed` per Agent.
3. THE System Health page SHALL show "Not exposed by the Agent" for storage information, uptime and Agent version.
4. THE System Health page SHALL provide a manual refresh and an auto-refresh interval selector with the options from Requirement 5.3, and the selected interval SHALL be the same setting as in the settings panel.
5. THE System Health page SHALL show the time of the last completed refresh.

### Requirement 14: Documentation page

**User Story:** As a viewer, I want accurate in-app documentation, so that I understand what RelayMesh does and does not do today.

#### Acceptance Criteria

1. THE Documentation page SHALL present sections for: the problem, store-and-forward, architecture, the core library, the relay agent, SQLite storage, the HTTP transport, the sender and receiver flow, retry and recovery, current limitations, roadmap, and repository links.
2. THE Documentation page SHALL take every statement from `README.md` or `nodes/relay-agent/README.md`, and each section SHALL name its source file.
3. THE Documentation page SHALL list the current limitations stated in Requirement 25.1 and SHALL label the roadmap items "Planned".
4. THE Documentation page SHALL link to the repository `https://github.com/nandakumar2k794/relayMesh` and to the documents `README.md` and `nodes/relay-agent/README.md`.
5. THE Documentation page SHALL include the dashboard run instructions from Requirement 2.8.

### Requirement 15: Testing Laboratory framework

**User Story:** As an engineer, I want to run real API-level tests against my agents from the dashboard, so that I can show evidence rather than claims.

#### Acceptance Criteria

1. THE Lab SHALL list Scenarios grouped in categories A Basic messaging, B Connectivity, C Delivery and retry, D Persistence and recovery, E Receiver API, F System reliability, G Performance, as defined in Appendix A.
2. THE Lab SHALL show, for each Scenario: name, description, preconditions, what the Scenario verifies, its mode, whether it is Read-only or a Writing_Scenario, a run control, and a running indicator while running.
3. THE Lab SHALL report each Scenario with exactly one of the statuses Passed, Failed, Running, Skipped, Unsupported, plus an initial "Not run" state.
4. WHEN a Scenario finishes, THE Lab SHALL show its duration, a result, an assertion list with expected value and actual value for each assertion, and the underlying request and response details.
5. THE Lab SHALL mark a Scenario Skipped, with the unmet precondition named, WHEN a precondition is not met (for example fewer than two Verified Agents, or an operator prompt declined or timed out).
6. THE Lab SHALL mark Scenarios that the API cannot support with the label "Requires isolated test harness" or "Not currently supported", SHALL state the reason, and SHALL provide no run control that pretends to execute them.
7. THE Lab SHALL let the user run one Scenario, run all Scenarios of one category, or run the supported suite, where the supported suite means all Automatic Scenarios.
8. THE Lab SHALL run Operator_Assisted_Scenarios only when the user starts them individually.
9. WHEN running an Operator_Assisted_Scenario, THE Lab SHALL display each instruction (for example "Stop Agent B now") with an explicit "Done" control and a timeout of 120 s, and SHALL verify each step through the API before continuing.
10. THE Lab SHALL provide a clear-results control that removes all results from memory after a confirmation dialog.
11. THE Lab SHALL record Lab run started and Lab run finished Observed_Events in the Timeline.
12. THE Lab SHALL base every Passed or Failed result on real API responses, and SHALL NOT compute a result from assumed values.
13. THE Lab SHALL NOT change production code, Agent configuration or Agent processes to produce a result.

### Requirement 16: Lab safety

**User Story:** As an operator, I want to be warned before tests touch real data, so that I do not pollute a live node by accident.

#### Acceptance Criteria

1. WHEN the user starts one or more Writing_Scenarios, THE Lab SHALL show a confirmation dialog that names the target Agents, states that the Scenario creates rows that cannot be deleted through the API, and states the number of messages it will create.
2. THE Lab SHALL start a Writing_Scenario only after the user confirms, and SHALL cancel the run when the user declines.
3. THE Lab SHALL run Read-only Scenarios without a confirmation dialog.
4. THE Lab SHALL display the label and base URL of every target Agent on the Lab page before any run.
5. THE Lab SHALL NOT include any Scenario that deletes data, sends a malformed request that could alter stored data, or posts to an Agent other than the Agent the Scenario names.
6. THE project documentation SHALL describe how to start two throwaway Agents with temporary key and database files for Lab use, using the commands from `nodes/relay-agent/README.md`.

### Requirement 17: Lab report export and performance Scenarios

**User Story:** As an engineer, I want exportable results and honest performance numbers, so that I can share evidence without invented benchmarks.

#### Acceptance Criteria

1. WHEN the user activates Export report, THE Lab SHALL download a JSON file containing: the dashboard version, the export time, each Agent label, base URL and `nodeId`, and, for each Scenario with a result, its id, status, duration, assertions with expected and actual values, and request and response summaries.
2. THE exported report SHALL contain no key material, because the Command_Center has no access to key material.
3. THE Lab SHALL disable Export report while no Scenario has a result.
4. THE performance Scenarios SHALL let the user configure the message count (1 to 200, default 20) and the concurrency (1 to 20, default 5).
5. WHEN a performance Scenario finishes, THE Lab SHALL display the total count, the success count, the failure count, the average, minimum and maximum request duration, and the throughput in requests per second, all computed from measured requests.
6. THE performance Scenarios SHALL label every figure "Measured from this browser through the dev proxy. Not a benchmark of the Agent." and SHALL show no predefined or comparison numbers.
7. FOR ALL non-empty lists of measured durations, THE Lab SHALL compute minimum less than or equal to average less than or equal to maximum, and the success count plus the failure count SHALL equal the total count (invariant property of the statistics function).

### Requirement 18: Presentation Mode

**User Story:** As a presenter, I want a guided full-screen walkthrough, so that I can explain RelayMesh with real data where it exists.

#### Acceptance Criteria

1. WHEN the user activates the Presentation_Mode control, THE Command_Center SHALL open a full-screen view, using the browser Fullscreen API where available and a full-viewport overlay otherwise.
2. THE Presentation_Mode SHALL contain seven scenes in this order: 1 The connectivity problem, 2 Local persistence, 3 Connectivity restoration, 4 Store-and-forward delivery, 5 Hop receipt, 6 Engineering reliability, 7 Architecture and future work.
3. THE Presentation_Mode SHALL provide next, previous, pause and exit controls, a progress indicator showing the current scene out of seven, and keyboard shortcuts: Right Arrow (next), Left Arrow (previous), Space (pause or resume), Escape (exit).
4. WHERE auto-advance is enabled, THE Presentation_Mode SHALL advance to the next scene after a per-scene duration of 15 s by default, and WHILE paused SHALL NOT advance.
5. THE Presentation_Mode SHALL show for each scene a caption text of at most 60 words, written as a narration script, and SHALL provide a control that copies all seven captions as plain text.
6. THE Presentation_Mode SHALL label each scene "Live data" or "Illustrative", and WHEN a scene normally uses Live_Content but no Verified Agent exists, THE scene SHALL show the Illustrative label.
7. THE scenes SHALL use Live_Content as follows: scene 2 shows the Outgoing_Rows of a Verified Agent, scene 3 shows the current Verified state of each Agent and any Retrying_Rows, scene 4 shows an Outgoing_Row in state `done` and its receiving Agent's incoming pending count, scene 5 shows a real Hop_Receipt (`issuingNodeId`, `receiptTime`). Scenes 1, 6 and 7 SHALL be Illustrative or documentation-derived and SHALL be labelled accordingly.
8. THE Presentation_Mode SHALL be read-only toward Agents. It SHALL send only `GET /status` and SHALL NOT submit messages.
9. IF no Live_Content exists for a Live scene (for example no `done` row), THEN THE scene SHALL say so and name the action that would create such data (for example "Send a message from the Message Console").
10. THE scene about store-and-forward SHALL depict one direct link between two neighbors, SHALL state that multi-hop forwarding is not implemented, and any Village A, B and C diagram SHALL be labelled "Illustrative, planned".
11. THE scene about hop receipt SHALL state that a hop receipt means the next hop stored the Bundle and does not mean the destination application processed it.
12. THE scene about engineering reliability SHALL state only facts from `README.md`: SQLite persistence, retry with exponential backoff, idempotent receipt, and restart recovery. THE scene SHALL NOT state a test count that was not read from a test run.
13. WHILE the user's system setting prefers reduced motion, THE Presentation_Mode SHALL disable scene transition animations and auto-advance SHALL remain user-controlled.

### Requirement 19: Demo Mode

**User Story:** As a presenter without running agents, I want a clearly labelled sample view, so that I can show the layout without implying a live network.

#### Acceptance Criteria

1. WHEN the user enables Demo_Mode, THE Command_Center SHALL stop all requests to Agents and SHALL show a persistent banner "Demo Mode: sample data, not a live network".
2. WHILE Demo_Mode is enabled, THE Overview and Network Topology SHALL render a fixed sample dataset labelled "Sample data".
3. WHILE Demo_Mode is enabled, THE Message Console, Lab and Queue Monitor SHALL be disabled with a message that they require live Agents.
4. WHEN the user disables Demo_Mode, THE Command_Center SHALL discard the sample data and request `GET /status` from every enabled Agent_Endpoint.
5. THE sample data SHALL never be written to the Timeline, to Lab results or to an exported report.

### Requirement 20: Honest capability labelling

**User Story:** As a reviewer, I want the dashboard to never overstate the system, so that demonstrations stay truthful.

#### Acceptance Criteria

1. THE Command_Center SHALL NOT show, label or imply as working: multi-hop forwarding, end-to-end or destination delivery, signing, encryption or peer authentication, consumption of incoming messages, persistent neighbor URLs, or the disaster-response application.
2. THE Command_Center SHALL present each unsupported or planned capability only in a context that carries the label "Not implemented" or "Planned".
3. THE Command_Center SHALL show "Unavailable" or "Not exposed by the Agent" wherever a requested value is absent from the API, and SHALL NOT substitute a default, zero or estimate.
4. THE Command_Center SHALL NOT simulate an API success, and every success state SHALL follow a real 2xx response.
5. THE Command_Center SHALL show no chart or number that is not computed from a real response or a measured value.
6. WHERE a feature in the project brief cannot be provided because the API does not expose its data, THE Command_Center SHALL show the feature with an Unsupported label and the reason, and SHALL NOT omit it silently.

### Requirement 21: Usability, accessibility and resilience

**User Story:** As any user, I want a responsive, accessible and robust interface, so that every control works and failures are understandable.

#### Acceptance Criteria

1. THE Command_Center SHALL make every interactive control operable by keyboard with a visible focus indicator.
2. THE Command_Center SHALL meet a contrast ratio of at least 4.5:1 for body text and at least 3:1 for large text and control boundaries against their backgrounds.
3. THE Command_Center SHALL provide an accessible name for every icon-only control, and a tooltip that is available on keyboard focus.
4. THE Command_Center SHALL show a skeleton placeholder while the first `GET /status` for a view is pending, and an empty state with a stated cause for every list or panel without data.
5. IF a React component throws while rendering, THEN THE Command_Center SHALL show an error boundary panel for that page section with a retry control, and the rest of the application SHALL continue to work.
6. THE Command_Center SHALL show a toast for each completed user action and each failed user action, and SHALL provide a confirmation dialog before any action that writes data to an Agent or clears results.
7. THE Command_Center SHALL contain no control without a function. A feature that cannot be implemented under this spec SHALL be absent or shown as Unsupported with no active control.
8. THE Command_Center SHALL render all Agent-supplied text and JSON as text and SHALL NOT use `dangerouslySetInnerHTML` or evaluate Agent-supplied content.
9. THE Command_Center SHALL show a reduced-motion variant of every animation WHILE the system setting prefers reduced motion.

### Requirement 22: Security and privacy

**User Story:** As a security-minded maintainer, I want the dashboard to leak nothing and expand no attack surface, so that it is safe to run next to real agents.

#### Acceptance Criteria

1. THE Command_Center SHALL NOT read, request, display or store key files, private keys or Agent database paths.
2. THE Command_Center SHALL NOT disable Fastify, browser or Vite security settings globally, and the Agent_Proxy SHALL forward only paths under the configured Agent prefixes.
3. THE Command_Center SHALL show a notice on the Documentation page and in System Health that Agents perform no peer or client authentication and that the dashboard inherits that limitation.
4. THE Command_Center SHALL keep payloads and responses in memory only, and SHALL include payload content only in the exported Lab report that the user explicitly downloads.
5. THE Command_Center SHALL build every request URL from a validated Agent_Endpoint base URL and fixed route paths, and SHALL NOT interpolate user-entered text into the path.

### Requirement 23: Verification

**User Story:** As a maintainer, I want evidence that the dashboard works against real agents and breaks nothing, so that I can trust the delivery.

#### Acceptance Criteria

1. THE delivery SHALL include passing runs of the existing core and relay-agent tests, `pnpm typecheck` and `pnpm build` at the repository root, with the pre-existing tests unchanged.
2. THE delivery SHALL include Vitest tests, in a Node environment, for: the `GET /status` shape check, the API_Client error classification, Error_Envelope parsing, `POST /messages` request validation, Status_Snapshot diffing into Observed_Events, queue view filtering and sorting, connection indicator derivation, Overview aggregation, link derivation in the Topology, Lab statistics, the Lab assertion engine, settings validation, and Presentation_Mode scene sequencing.
3. THE tests for the pure functions in Requirements 3.12 and 17.7 SHALL be property-based tests using `fast-check`, which is already a dependency of the repository, WHERE `fast-check` can be added to the package as a development dependency with its use stated in the design.
4. WHERE a Playwright smoke test is included, THE delivery SHALL include exactly one such test, which loads the dashboard with no Agent running and asserts that the shell renders and the connection indicator shows Disconnected.
5. THE delivery SHALL include a manual verification record from a run against two real Agent processes, covering: message submission, receiver storage and Hop_Receipt, a stopped Agent shown as not Verified, rejected invalid requests with the Error_Envelope shown, Lab Automatic Scenarios, Presentation_Mode scenes with Live_Content, and layout at 1920x1080, 1366x768 and 360 px width.
6. THE manual verification record SHALL list each check as passed, failed or not run, and SHALL state any check that was not run.

### Requirement 24: Staged delivery

**User Story:** As a maintainer, I want small verifiable stages, so that progress is reviewable and nothing is left half-built.

#### Acceptance Criteria

1. THE implementation tasks SHALL be organized in stages, each ending with the type check and the tests of the touched module passing: S1 package scaffold, Agent_Proxy and API_Client; S2 shell, settings, status polling and Overview; S3 Network Topology; S4 Message Console and Queue Monitor; S5 Event Timeline and System Health; S6 Testing Laboratory; S7 Presentation_Mode, Demo_Mode and Documentation; S8 verification pass.
2. THE implementation SHALL leave all changes unstaged and uncommitted in the working tree.
3. THE implementation SHALL implement only what this specification states.

### Requirement 25: Known limitations shown to users

**User Story:** As a viewer, I want the real limits stated in the product, so that no one mistakes the prototype for a finished system.

#### Acceptance Criteria

1. THE Documentation page and the Presentation_Mode scene 7 SHALL state: HTTP and JSON only; direct neighbors only; multi-hop forwarding not implemented; no destination receipt, so `done` means hop-level storage only; no signing, encryption or peer authentication in the delivery flow; incoming messages remain `pending` with no consumer; neighbor URLs exist only in Agent configuration; no starvation protection in the sender; the disaster-response application is a placeholder.
2. THE Command_Center SHALL state in the Lab that Scenarios C3, C4, D2, E16 and F4 in Appendix A are covered by the relay-agent Vitest suite and cannot be run from the browser.

## Appendix A: Lab Scenario catalogue

Mode: **Auto** runs without operator action, **Operator** needs an operator to stop or restart an Agent process, **Unsupported** has no run control. Type: **R** read-only, **W** writes rows to a live Agent.

| ID | Scenario | Mode | Type | Verification (expected) |
| --- | --- | --- | --- | --- |
| A1 | Submit a minimal message | Auto | W | `POST /messages` with `destinationNodeId` and `payload` returns 201, a UUID `messageId`, `state` `queued`, and `nextHopNodeId` equal to the destination |
| A2 | Submit with each priority | Auto | W | Four submissions with `CRITICAL`, `HIGH`, `NORMAL`, `LOW` each return 201 |
| A3 | Submit with custom `ttlMs` and `hopLimit` | Auto | W | Returns 201 |
| A4 | Submit payload types | Auto | W | Object, array, string, number, boolean and `null` payloads each return 201 |
| A5 | Row reaches `done` with a hop receipt | Auto | W | The sender's Outgoing_Row for the `messageId` reaches `done` within 15 s, and holds a receipt of type `hop` issued by the destination `nodeId` |
| A6 | Receiver stores the message | Auto | W | The destination's `queues.incoming.pending` increases by 1 after A5 (precondition: no other traffic to that Agent) |
| B1 | Agents answer `GET /status` | Auto | R | Every enabled Agent returns 200 with a valid body and a 64-hex `nodeId` |
| B2 | Neighbor configuration visible | Auto | R | The sender's `neighbors` lists the destination `nodeId` with an `http:` or `https:` URL |
| B3 | Loss and return of an Agent | Operator | R | After the operator stops an Agent, the Command_Center marks it not Verified within two refresh cycles. After the operator restarts it, the Command_Center marks it Verified again |
| C1 | Retry while the neighbor is down | Operator | W | With the destination stopped, a submitted row is not `done`, and its `attemptCount` reaches at least 1 with `nextAttemptAt` later than the observation time. After the destination restarts, the row reaches `done` with a hop receipt |
| C2 | Expired message becomes failed | Auto | W | A submission with `ttlMs` 1 reaches state `failed` within 15 s and has no receipt |
| C3 | Priority send order | Unsupported | - | Not currently supported: `GET /status` exposes neither priority nor send order |
| C4 | `maxAttempts` exhaustion | Unsupported | - | Requires isolated test harness: tuning values are not configurable and exhaustion takes minutes of backoff |
| D1 | Rows survive an Agent restart | Operator | R | The Lab snapshots all Outgoing_Rows, the operator restarts the Agent, and afterwards every earlier `messageId` is present and no `done` row has lost its receipts |
| D2 | In-flight reset and receipt-protected settlement | Unsupported | - | Requires isolated test harness (crash injection) |
| E1 | Invalid JSON body | Auto | R | `POST /messages` with a malformed JSON body returns 400 `invalid_json` |
| E2 | Wrong content type | Auto | R | `POST /messages` with `text/plain` returns 415 `unsupported_media_type` |
| E3 | Unknown field | Auto | R | Returns 400 `invalid_request` with an `issue` whose `path` is the unknown field |
| E4 | Missing payload | Auto | R | Returns 400 `invalid_request` with an `issue` whose `path` is `payload` |
| E5 | Invalid `priority`, `ttlMs`, `hopLimit` | Auto | R | Each returns 400 `invalid_request` with an `issue` for the field |
| E6 | Destination is not a direct neighbor | Auto | R | Returns 422 `no_direct_neighbor`, and the outgoing row count is unchanged |
| E7 | Body over the size limit | Auto | R | A body larger than 1 048 576 bytes returns 413 `payload_too_large` |
| E8 | Unknown route | Auto | R | `GET /does-not-exist` returns 404 `not_found` |
| E9 | Invalid Bundle | Auto | R | `POST /bundles` with an invalid Bundle returns 400 `invalid_bundle` with `issues` |
| E10 | Bundle for another node | Auto | R | A valid Bundle addressed to a different `nodeId` returns 422 `not_destination` |
| E11 | ACK Bundle | Auto | R | A new valid ACK Bundle returns 422 `unsupported_kind` |
| E12 | Expired Bundle | Auto | R | A new Bundle with `expiresAt` in the past returns 410 `expired` |
| E13 | Hop limit reached | Auto | R | A new Bundle with `hopCount` equal to `hopLimit` returns 422 `hop_limit_exceeded` |
| E14 | Accept, duplicate and conflict | Auto | W | A valid Bundle returns 200, a `hop` receipt issued by the receiver and `duplicate` false. The identical Bundle returns 200 with `duplicate` true, the same receipt and an unchanged incoming pending count. The same `messageId` with changed content returns 409 `message_id_conflict` |
| E15 | Error_Envelope shape | Auto | R | Every non-2xx response in E1 to E13 has string `code` and `message` and boolean `retryable` |
| E16 | `storage_error` and `internal_error` | Unsupported | - | Requires isolated test harness (fault injection) |
| F1 | Concurrent submissions | Auto | W | 10 parallel `POST /messages` return 10 distinct `messageId` values, and 10 new rows appear |
| F2 | Status consistency | Auto | R | Each outgoing count equals the number of rows in that state, and every `done` row has a `hop` receipt and no `destination` receipt |
| F3 | Repeated status reads | Auto | R | 20 sequential `GET /status` calls return 200 with the same `nodeId` |
| F4 | Storage failure, graceful shutdown, forced kill | Unsupported | - | Requires isolated test harness |
| G1 | Submission batch | Auto | W | Configurable batch of `POST /messages`, with statistics per Requirement 17.5 |
| G2 | Time to hop receipt | Auto | W | Configurable batch, with time from submission to the first poll that shows `done`, with statistics. The resolution equals the refresh interval |
| G3 | Status read latency | Auto | R | Configurable batch of `GET /status`, with statistics |

## Out of Scope

The following are not part of this specification:

- Any change to `nodes/relay-agent`, `packages/relaymesh-core` or `apps/disaster-response`, including adding CORS, new routes, list endpoints, a logs or events endpoint, or a payload read endpoint.
- Starting, stopping or killing Agent processes, spawning temporary Agents, or creating keys and databases from the browser.
- Fault injection, crash injection, clock control and any Scenario that needs an isolated harness (Appendix A rows marked Unsupported).
- Multi-hop routing, forwarding, destination receipts, signing, encryption, authentication, WebSocket transport, CBOR, version-vector conflict resolution UI.
- Persisting messages, timeline, queue history or Lab results across page reloads, and any server-side component or database for the dashboard.
- Server-sent events or WebSocket push from Agents (Agents offer none).
- Text-to-speech inside the dashboard (the captions are scripts for an external narrator).
- Editing neighbors, dragging topology nodes, and editing or deleting queue rows.
- Playwright tests beyond the single smoke test, visual regression tests, and cross-browser support beyond current Chromium-based browsers and current Firefox.
- A production deployment of the dashboard and hosting without the Agent_Proxy.
