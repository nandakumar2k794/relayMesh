# Requirements: Command Center Demo (time-priority subset)


## Introduction

Reduced-scope, demo-ready subset of the `relaymesh-command-center` spec for the Kiroween submission. The contracts, honesty rules, design direction and module layout in `.kiro/specs/relaymesh-command-center/requirements.md` and `design.md` still apply. Where this document is narrower, this document wins. No production code in `packages/relaymesh-core`, `nodes/relay-agent` or `apps/disaster-response` may change.

## Requirements


### Requirement 1: Five sections only

**User Story:** As a judge, I want a focused dashboard, so that I understand RelayMesh quickly.

#### Acceptance Criteria

1. THE dashboard SHALL provide exactly these sections: Overview, Network Topology, Message Console, Testing Lab, Presentation Mode.
2. THE dashboard SHALL NOT include Queue Monitor, Event Timeline, System Health, a settings page, performance benchmarks or property tests.

### Requirement 2: Real data only

**User Story:** As a reviewer, I want truthful output, so that I can trust what I see.

#### Acceptance Criteria

1. THE dashboard SHALL read node state only from the real `GET /status` of each agent and submit messages only through the real `POST /messages`.
2. WHEN an agent is unreachable, THE dashboard SHALL show it as unreachable and SHALL NOT show invented metrics.
3. THE dashboard SHALL label hop-receipt-confirmed rows as "Hop receipt (neighbor stored)" and SHALL NOT claim end-to-end delivery or multi-hop forwarding.
4. Illustrative visuals SHALL be labelled "Illustrative"; live ones "Live data".

### Requirement 3: Overview and Topology


#### Acceptance Criteria

1. Overview SHALL show reachability, outgoing queued, incoming pending, hop-receipt completed and failed/retrying counts per the real status, recent activity derived from real API results and status differences, and quick actions that perform real operations.
2. Topology SHALL show Node A and Node B and the link only if the status lists the neighbor, with a packet animation triggered only by a real successful `POST /messages` response and a following status change.

### Requirement 4: Message Console


#### Acceptance Criteria

1. THE console SHALL validate input, call `POST /messages` on the selected agent, and show the HTTP status, the raw response, the message ID and the refreshed queue state.
2. Errors and network failures SHALL be shown as returned.

### Requirement 5: Testing Lab


#### Acceptance Criteria

1. THE lab SHALL provide executable tests: valid message, invalid request, disconnected agent, receiver response (`POST /bundles` error and acceptance behaviour as implemented) and delivery/retry observation via status polling.
2. Each test SHALL show description, expected, actual, status (Passed, Failed, Running, Unsupported), duration, and a JSON export of results.
3. Unsupported scenarios (restart recovery, fault injection, multi-hop, end-to-end ack) SHALL be shown as "Not currently supported" with no run button.
4. Tests that write messages SHALL ask for confirmation first.

### Requirement 6: Presentation Mode


#### Acceptance Criteria

1. Full-screen, seven scenes (connectivity problem, local persistence, connectivity restoration, store-and-forward delivery, hop receipt, engineering reliability, architecture and future work), with next, previous, pause, exit, progress indicator, optional auto-advance and a caption per scene suitable for voice narration.
2. Each scene SHALL be labelled Live data or Illustrative; the only network call SHALL be `GET /status`.

### Requirement 7: Visual design


#### Acceptance Criteria

1. Fonts: Jost (UI), Raleway (headings) via the specified Google Fonts import with system fallbacks; Yarndings 20 Charted only as a tiny decorative accent. Palette per the approved design. Responsive sidebar, good at 1920x1080.

### Requirement 8: Railway deployment


#### Acceptance Criteria

1. A small production server SHALL serve the built dashboard and proxy `/agents/a/*` and `/agents/b/*` to agent URLs from environment variables, forwarding only `GET /status`, `POST /messages`, `POST /bundles`.
2. No secrets in browser code; configuration via environment variables; `PORT` honoured; build and start commands documented, with Railway config files and instructions.
