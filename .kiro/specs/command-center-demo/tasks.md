# Implementation Plan: Command Center Demo


## Overview

Time-priority subset of `relaymesh-command-center`. Implement in `apps/command-center`. Do not modify core, relay-agent or disaster-response. Do not stage or commit. Skip optional property tests.

## Tasks

- [x] 1. Scaffold package, API client and production gateway
  - Create `apps/command-center` (strict TS, Vite, React, vitest), API types, shape checks and client with timeouts and error classification from the real agent contracts (inspect `nodes/relay-agent/src`)
  - Create Vite dev proxy for `/agents/a` and `/agents/b` and a production server in `server/` that serves `dist/` and proxies the same paths using env vars `AGENT_A_URL`, `AGENT_B_URL`, `PORT`, allowing only the three agent routes
  - Add scripts `dev`, `build`, `start`, `typecheck`, `test` and a small unit test for the client and gateway route allow-list
  - _Requirements: 2.1, 8.1, 8.2_

- [x] 2. App shell, design system and Overview
  - Global styles with the approved fonts and palette, responsive collapsible sidebar with five nav items, top bar with real connection indicator, status polling state, activity log, Overview page with real metrics, recent activity and working quick actions
  - _Requirements: 1.1, 2.1, 2.2, 3.1, 7.1_

- [x] 3. Network Topology page
  - Animated Node A and Node B diagram driven by real status and real POST results, node detail panel, honest labelling with no multi-hop implication
  - _Requirements: 2.3, 3.2_

- [x] 4. Message Console page
  - Validated composer, real `POST /messages`, payload and response inspector, message ID, refreshed queue state
  - _Requirements: 4.1, 4.2_

- [x] 5. Testing Lab page
  - Executable tests (valid message, invalid request, disconnected agent, receiver response, delivery/retry observation), unsupported scenarios labelled, confirmation before writes, JSON export
  - _Requirements: 5.1, 5.2, 5.3, 5.4_

- [x] 6. Presentation Mode
  - Full-screen seven-scene guided mode with captions, controls, progress, auto-advance, Live data vs Illustrative labels, using real status where available
  - _Requirements: 6.1, 6.2_

- [x] 7. Integration verification
  - Start two real relay-agent processes with temporary data, run the dashboard against them, verify status, message submission, hop receipt display, disconnected agent behaviour and invalid request handling through the dashboard gateway and production build; run root typecheck, tests and build; fix genuine regressions in the new package only
  - _Requirements: 2.1, 2.2, 8.1_

- [x] 8. Railway deployment files and documentation
  - Add Railway config (`railway.json` or equivalent), env var documentation, exact build and start commands, deployment instructions covering agents as private services with volumes and neighbor configuration, and a README with run commands, completed features and limitations
  - _Requirements: 8.1, 8.2_

- [ ] 9. Relay agent RELAY_HOST for Railway
  - Add optional `RELAY_HOST` env var to relay-agent config (default `localhost`), pass it as `host` to the Fastify listen call, add one focused test, add `RELAY_HOST=0.0.0.0` to docs/railway-deployment.md, touching nothing else
  - _Requirements: 8.1_

## Notes

- Demo subset of `relaymesh-command-center`; contracts and honesty rules come from that spec.
- Tasks run in order because they edit shared files (`App.tsx`, state).
- Scope limits (scope-24h): JSON and HTTP only, no WebSocket, no CBOR.

## Task Dependency Graph


```json
{
  "waves": [
    { "id": 0, "tasks": ["1"] },
    { "id": 1, "tasks": ["2"] },
    { "id": 2, "tasks": ["3"] },
    { "id": 3, "tasks": ["4"] },
    { "id": 4, "tasks": ["5"] },
    { "id": 5, "tasks": ["6"] },
    { "id": 6, "tasks": ["7"] },
    { "id": 7, "tasks": ["8"] },
    { "id": 8, "tasks": ["9"] }
  ]
}
```
