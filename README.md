# RelayMesh

An offline-first, store-and-forward messaging foundation for networks that are not always connected.

> Status: early development. A relay agent runs and exchanges messages between two local processes over HTTP. The project has not been field-tested or deployed anywhere. See [Current limitations](#current-limitations-and-out-of-scope) for what does not exist yet.

## Problem statement

Most applications assume a working internet connection and a central server. That assumption fails in disaster-affected areas, remote communities and field operations, where links are slow, expensive, intermittent or down for days. When the connection drops, the application stops exchanging information.

RelayMesh targets the case where nodes are often disconnected from each other and no single server can be relied on. A node must keep accepting and storing information while offline, and pass it on whenever a neighbor becomes reachable.

## What RelayMesh borrows from UUCP and FidoNet

UUCP (Unix-to-Unix Copy) and FidoNet were networks from the 1980s and 1990s. Their machines were not permanently connected. Each machine queued mail and files locally and, at scheduled times, dialed a neighbor over a phone line to hand over whatever was waiting. Messages reached distant machines by being passed along from neighbor to neighbor over several such calls.

RelayMesh keeps the principles and drops the specifics:

| Principle | Meaning in RelayMesh |
| --- | --- |
| Store-and-forward | A message is written to durable storage first and sent later. A node can create messages with no link available. |
| Independent nodes | Each node has its own identity, database, queues and API. No node needs another node's database or a central server to operate. |
| Opportunistic exchange | Delivery happens when a link to a neighbor works. Failed sends are retried with backoff instead of being treated as errors that stop the node. |

RelayMesh modernizes these principles with HTTP, JSON and SQLite. It does not reproduce the UUCP or FidoNet protocols.

## Solution overview

Each RelayMesh node runs a relay agent. An application on that node submits a message to its local agent. The agent persists it in a SQLite queue and acknowledges local storage at once. A background sender loop then posts the message to a configured neighbor agent. The neighbor stores the message and answers with a hop receipt, which lets the sender mark its queue row done.

Today this works between directly connected neighbors. Passing a message across several intermediate nodes is the planned next step and is not implemented.

## Key capabilities

| Capability | Status | Notes |
| --- | --- | --- |
| Store-and-forward messaging, direct neighbor only | Implemented | `POST /messages` queues; sender loop posts to the neighbor. Destination must be a configured direct neighbor. |
| Offline-first persistence | Implemented in the relay agent | Messages, queues and receipts live in SQLite and survive restarts. Browser-side storage is not implemented. |
| SQLite-backed queues | Implemented | Outgoing and incoming queues, receipts and forwarding history, one database file per node. |
| Priority-ordered outgoing delivery | Implemented | Pending rows are sent in order CRITICAL, HIGH, NORMAL, LOW, then by next attempt time. Starvation avoidance is not implemented. |
| Retry with exponential backoff | Implemented | Delay `min(1000 * 2^(n-1), 60000)` ms by default, `failed` after 8 attempts. |
| Duplicate-safe receiving | Implemented | The same Bundle posted twice yields one stored copy, one receipt, and `duplicate: true` on the repeat. |
| Protected settlement and restart recovery | Implemented | A send that already has a stored hop receipt is settled, not re-sent, after a crash. Other interrupted sends are reset and retried. |
| Two-agent HTTP communication | Implemented | Verified by integration tests and by running two agent processes. |
| Multi-hop forwarding | Planned | Not implemented. |
| Signing, encryption, peer authentication | Planned | Not used in the delivery flow. |
| WebSocket transport | Planned | HTTP only today. |
| Disaster-response application | Planned | `apps/disaster-response` is a placeholder. |
| Network simulator and dashboard | Planned | Not implemented. |

## Architecture overview

```mermaid
flowchart LR
  APPCLIENT["Local application or curl"]
  PEER["Neighbor relay agent"]
  subgraph AGENT["Relay agent process, nodes/relay-agent"]
    CLI["index.ts CLI entry"]
    APP["app.ts composition root"]
    ROUTES["routes.ts HTTP routes"]
    BUILDER["message-builder.ts"]
    RECEIVE["receive-pipeline.ts"]
    STATUS["status.ts"]
    SENDER["sender-loop.ts"]
    LEDGER["outcome-ledger.ts"]
    RECOVERY["recovery.ts"]
    TRANSPORT["transport.ts HTTP send"]
    SHUTDOWN["shutdown.ts coordinator"]
  end
  subgraph CORE["packages/relaymesh-core, @relaymesh/core"]
    STORAGE["storage"]
    PROTOCOL["protocol schemas and validators"]
    IDENTITY["identity and key file"]
  end
  DB[("SQLite database file")]

  CLI --> APP
  APP --> ROUTES
  APP --> SENDER
  APP --> RECOVERY
  APP --> SHUTDOWN
  APPCLIENT -->|"POST /messages, GET /status"| ROUTES
  PEER -->|"POST /bundles"| ROUTES
  ROUTES --> BUILDER
  ROUTES --> RECEIVE
  ROUTES --> STATUS
  SENDER --> LEDGER
  SENDER --> TRANSPORT
  RECOVERY --> LEDGER
  SHUTDOWN --> SENDER
  TRANSPORT -->|"POST /bundles"| PEER
  BUILDER --> PROTOCOL
  RECEIVE --> PROTOCOL
  BUILDER --> STORAGE
  RECEIVE --> STORAGE
  STATUS --> STORAGE
  SENDER --> STORAGE
  RECOVERY --> STORAGE
  APP --> IDENTITY
  APP --> STORAGE
  STORAGE --> DB
```

`apps/disaster-response` is a placeholder. It is a Vite and React shell whose page renders only a heading, and it does not use the relay agent.

## Component responsibilities

| Component | File | Responsibility |
| --- | --- | --- |
| CLI entry | `nodes/relay-agent/src/index.ts` | Reads flags and environment, installs signal handlers, maps outcomes to exit codes 0, 1 and 2. |
| Configuration | `src/config.ts` | Parses and validates flags, environment and defaults. Pure function, no I/O. |
| Composition root | `src/app.ts` | Loads identity, opens storage, registers neighbors, builds the server and sender, runs start and stop in order. |
| Routes | `src/routes.ts` | `POST /messages`, `POST /bundles`, `GET /status`, and the error envelope for every failure. |
| Message builder | `src/message-builder.ts` | Validates a `POST /messages` body and builds the Bundle. |
| Receive pipeline | `src/receive-pipeline.ts` | Validates and stores an incoming Bundle, detects duplicates, issues the hop receipt. |
| Status reader | `src/status.ts` | Builds `GET /status` from storage. |
| Sender loop | `src/sender-loop.ts` | Picks pending rows by priority, sends, classifies failures, applies backoff, settles outcomes. |
| Outcome ledger | `src/outcome-ledger.ts` | In-memory record of a send outcome until its storage writes complete. |
| Recovery | `src/recovery.ts` | Startup scan for already-receipted sends, and guarded reset of interrupted rows. |
| Transport | `src/transport.ts` | One HTTP send with a timeout. Classifies the response as success, temporary or permanent failure. |
| Shutdown coordinator | `src/shutdown.ts` | Ordered shutdown with a time budget. |
| Core library | `packages/relaymesh-core` | Protocol schemas and validators, version-vector comparison helpers, Ed25519 node identity and key files, SQLite storage. |

## Message lifecycle

```mermaid
sequenceDiagram
  participant App as Local application
  participant A as Agent A
  participant B as Agent B
  App->>A: POST /messages
  A->>A: store Bundle and outgoing row, state pending
  A-->>App: 201 queued
  Note over A: sender pass picks the row, state in_flight
  A->>B: POST /bundles
  B->>B: validate, store Bundle, incoming row pending
  B->>B: issue hop receipt
  B-->>A: 200 receipt, duplicate false
  A->>A: store receipt and forwarding history
  A->>A: set row state done
```

The `201` from `POST /messages` confirms only that the message is stored on the local node.

**Hop receipt versus end-to-end delivery.** A hop receipt means the next hop stored the Bundle. A row in state `done` on the sender means exactly that and no more. It is not proof that the destination application read or processed the message. End-to-end delivery confirmation is not implemented: no destination receipt is produced, and the receiving agent leaves the incoming row in state `pending` for a future local consumer.

Delivery is at-least-once transmission with idempotent receipt. A send can be repeated after a timeout or crash, and the receiver answers a repeat with the original receipt instead of storing a second copy.

## Technology stack

| Technology | Use |
| --- | --- |
| TypeScript | All packages, strict mode |
| Node.js | Runtime, built-in `fetch` for the HTTP transport. See [prerequisites](#prerequisites-and-installation) |
| pnpm workspace | Monorepo (`apps/*`, `packages/*`, `nodes/*`) |
| Fastify | HTTP server of the relay agent |
| SQLite through `better-sqlite3` | Node storage, in `@relaymesh/core` |
| zod | Runtime validation of protocol objects, in `@relaymesh/core` |
| libsodium (`libsodium-wrappers`) | Ed25519 key generation and NodeId derivation for node identity. A signing method exists on the identity object, but the delivery flow does not sign, verify or encrypt anything. |
| Vitest, fast-check | Tests. fast-check is used in the core package |
| tsx | Runs TypeScript directly, no build step for the agent |
| Vite, React | Placeholder disaster-response app |

## Prerequisites and installation

- Node.js. The repository declares no `engines` field and has no `.nvmrc`. It was verified with Node.js 26.13.1. Other versions are untested.
- pnpm 12.26.0, as set in the `packageManager` field of the root `package.json`.

```sh
pnpm install
```

`pnpm-workspace.yaml` allows the install scripts of `better-sqlite3` and `esbuild`.

## Repository structure

```text
apps/disaster-response/      Vite and React placeholder app
packages/relaymesh-core/     Protocol, identity, storage (@relaymesh/core)
  scripts/make-key.ts        Key generation script
nodes/relay-agent/           Relay agent (@relaymesh/relay-agent), see its README
docs/                        Empty
tests/                       Empty
keys/                        Local key files, git-ignored
.kiro/                       Specs, steering documents, hooks, agents
LICENSE
```

## Configuration and environment variables

| Setting | CLI flag | Environment variable | Required | Default |
| --- | --- | --- | --- | --- |
| Listen port, 1 to 65535 | `--port` | `RELAY_PORT` | yes | none |
| SQLite database file | `--db` | `RELAY_DB_PATH` | yes | none |
| Node key file | `--key` | `RELAY_KEY_FILE` | yes | none |
| Direct neighbors, `<nodeId>=<url>` | `--neighbor`, repeatable | `RELAY_NEIGHBORS`, comma-separated | no | none |

A CLI value wins over the environment. If any `--neighbor` is given, `RELAY_NEIGHBORS` is ignored.

Tuning values have fixed defaults and **no CLI flag or environment variable**: `sendTimeoutMs` 5000, `pollIntervalMs` 1000, `backoffBaseMs` 1000, `backoffMaxMs` 60000, `maxAttempts` 8, `shutdownTimeoutMs` 5000. They are defined in `CONFIG_DEFAULTS` in `nodes/relay-agent/src/config.ts`.

## Run a relay agent

```text
pnpm --filter @relaymesh/relay-agent dev --port 4001 --db <db-file> --key <key-file> --neighbor <nodeId>=<url>
```

pnpm 12 forwards the flags after the script name, so do not add `--`. The script runs with `nodes/relay-agent` as its working directory, so relative `--db` and `--key` paths resolve from there. `start` is an alias with the same command as `dev`. Invalid configuration exits with code 1 and a message naming the setting. Full details, including shutdown and exit codes, are in [nodes/relay-agent/README.md](nodes/relay-agent/README.md).

## API reference

Summary only. Request and response examples, every error code and the delivery rules are in [nodes/relay-agent/README.md](nodes/relay-agent/README.md).

| Route | Purpose | Success |
| --- | --- | --- |
| `POST /messages` | Create a message for a direct neighbor and queue it. | `201` with `messageId`, `state` `queued`, `nextHopNodeId` |
| `POST /bundles` | Receive a Bundle from another agent. | `200` with `receipt` and `duplicate` |
| `GET /status` | Node id, neighbors, queue counts and outgoing rows with receipts. | `200` |

`POST /messages` body fields: `destinationNodeId` (required, a configured neighbor), `payload` (required, any JSON), `priority` (`CRITICAL`, `HIGH`, `NORMAL` default, `LOW`), `ttlMs` (positive integer, default 86400000), `hopLimit` (integer of at least 1, default 8). Other fields are rejected. The body of `POST /bundles` is a complete Bundle. Bodies are limited to 1 048 576 bytes and must be `application/json`.

Every non-2xx response is an Error_Envelope:

```json
{ "error": { "code": "invalid_request", "message": "request body is invalid", "retryable": false, "issues": [{ "path": "destinationNodeId", "message": "..." }] } }
```

| Status | Codes |
| --- | --- |
| 400 | `invalid_json`, `invalid_request`, `invalid_bundle` |
| 404 | `not_found` |
| 409 | `message_id_conflict` |
| 410 | `expired` |
| 413 | `payload_too_large` |
| 415 | `unsupported_media_type` |
| 422 | `no_direct_neighbor`, `not_destination`, `unsupported_kind`, `hop_limit_exceeded` |
| 500 | `storage_error`, `internal_error` |

## Two-agent local demonstration

Run from the repository root. Two agents, A on port 4001 and B on port 4002, each listing the other as its neighbor.

**Generate two keys.** `make-key` takes no arguments, always writes `keys/test-node.key.json`, prints the file path and the `nodeId`, and refuses to overwrite an existing file. Rename the file after each run. If `keys/test-node.key.json` already exists, move it away first.

```sh
pnpm --filter @relaymesh/core make-key
mv keys/test-node.key.json keys/node-a.key.json
pnpm --filter @relaymesh/core make-key
mv keys/test-node.key.json keys/node-b.key.json
```

PowerShell: use `Move-Item keys\test-node.key.json keys\node-a.key.json` and likewise for B. Note the two `nodeId` values (64 hex characters) as `<A_ID>` and `<B_ID>`. The `nodeId` field of each key file holds the same value. The other fields of a key file are secret.

**Start the agents**, one terminal each:

```text
pnpm --filter @relaymesh/relay-agent dev --port 4001 --db ../../node-a.db --key ../../keys/node-a.key.json --neighbor <B_ID>=http://localhost:4002
pnpm --filter @relaymesh/relay-agent dev --port 4002 --db ../../node-b.db --key ../../keys/node-b.key.json --neighbor <A_ID>=http://localhost:4001
```

**Create a message on A for B.** POSIX shell:

```sh
curl -s -X POST http://localhost:4001/messages \
  -H "content-type: application/json" \
  -d '{"destinationNodeId":"<B_ID>","payload":{"text":"Need boat at north bridge"},"priority":"CRITICAL"}'
```

PowerShell:

```powershell
$body = @{ destinationNodeId = "<B_ID>"; payload = @{ text = "Need boat at north bridge" }; priority = "CRITICAL" } | ConvertTo-Json -Depth 5
Invoke-RestMethod -Method Post -Uri http://localhost:4001/messages -ContentType "application/json" -Body $body
```

**Observe.** `GET http://localhost:4001/status` shows `queues.outgoing.done` equal to 1 within about a second, with one hop receipt issued by B in the row's `receipts`. `GET http://localhost:4002/status` shows `queues.incoming.pending` equal to 1. The message on B stays pending because nothing consumes it yet. Stop each agent with Ctrl+C.

## Testing and validation

From the repository root:

| Command | Runs |
| --- | --- |
| `pnpm test` | `vitest run` over all workspace projects |
| `pnpm typecheck` | `pnpm -r typecheck` |
| `pnpm build` | `pnpm -r build` |
| `pnpm --filter @relaymesh/relay-agent test` | Relay agent tests only |
| `pnpm --filter @relaymesh/relay-agent typecheck` | Relay agent type check only |
| `pnpm --filter @relaymesh/core test` | Core library tests only |

Relay agent integration tests, in `nodes/relay-agent/src/__tests__/`, start real agents with their own key, SQLite file and port:

- `two-agent-smoke.test.ts`: one message from A stored at B, A's row settled from B's hop receipt.
- `two-agent-delivery.test.ts`: retry with backoff while B is down, duplicate posts, send timeout.
- `two-agent-reliability.test.ts`: storage failures during receipt and settlement.
- `restart-recovery.test.ts`: recovery of pending, in-flight and receipted rows after a restart.

## Current limitations and out of scope

- HTTP with JSON only. No WebSocket, no CBOR.
- Direct neighbors only. Multi-hop forwarding is not implemented, and an agent never forwards a received Bundle.
- No end-to-end delivery guarantee and no destination receipt. `done` means the next hop stored the Bundle.
- No signing, encryption or peer authentication in the delivery flow. Any client that can reach an agent's port can call its routes. The `signature` field of a Bundle is accepted but not verified.
- Incoming messages stay `pending` for a future consumer.
- Neighbor URLs live only in configuration. The database stores neighbor NodeIds only.
- No starvation protection in the sender: a continuous stream of higher-priority messages is sent first.
- The version-vector helpers in the core library are not used by the relay agent. There is no conflict-resolution interface.
- The disaster-response application and the network simulator are not implemented.

## Security considerations

- Key files hold node secrets. `keys/` and `*.key.json` are in `.gitignore`, as are `*.db` files and `.env` files. Do not commit or share a key file.
- The agent never prints the key file path, the database path or key material. Logs contain message ids, node ids, states and error kinds, and never payloads.
- There is no authentication of peers in this phase. `POST /bundles` accepts any well-formed Bundle addressed to the node. Treat the port as trusted-network only.
- Agents bind to `localhost` (Fastify default). They are not reachable from other machines unless the code is changed to bind elsewhere, and there is currently no flag for that.
- Request bodies are limited to 1 048 576 bytes, and every input is validated against the protocol schemas.

## Roadmap

Planned work, taken from the development strategy in `.kiro/steering/architechture.md` and the stretch goals in `.kiro/steering/scope-24h.md`. No dates.

- Multi-hop store-and-forward and routing.
- Priority scheduler with starvation avoidance.
- Security: signed and encrypted Bundles, authenticated nodes, replay protection.
- Disaster-response application.
- Network simulator and dashboard.
- WebSocket transport.

## License and contribution

Licensed under the MIT License. See [LICENSE](LICENSE).

There is no CONTRIBUTING file.
