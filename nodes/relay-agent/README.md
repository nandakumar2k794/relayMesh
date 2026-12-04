# @relaymesh/relay-agent

Independent relay node for RelayMesh. Each agent has its own identity, its own SQLite database and an HTTP API. It accepts messages from a local application, stores them durably, and sends them over HTTP to a directly configured neighbor, which stores them and answers with a hop receipt.

This README describes what the code does today. Read [Scope and limits](#scope-and-limits) before relying on it.

## Scope and limits

- Transport is HTTP with JSON bodies only. There is no WebSocket and no CBOR.
- A message can only be sent to a node that is configured as a direct neighbor. **Multi-hop forwarding is not implemented.** An agent never forwards a Bundle it received.
- A row in state `done` means **the next hop stored the Bundle and returned a hop receipt** (hop-level receipt only). It does not mean the destination application read or processed the message.
- **No Destination_Receipt is produced in this phase.** Every receipt the agent issues has `receiptType` `"hop"`. A peer response that carries `"destination"` is rejected as an invalid receipt.
- Received Bundles are stored in the incoming queue and stay in state `pending`. Nothing in this package consumes them yet.
- Bundles are not signed, encrypted or authenticated in this phase. Any client that can reach the port can call the routes. The default bind address is `localhost` (Fastify default).

## Run from the repository root

Requires `pnpm install` once at the repository root. Scripts in `nodes/relay-agent/package.json`:

| Script | Command | Purpose |
| --- | --- | --- |
| `dev` | `tsx src/index.ts` | Run the agent with `tsx`, no build step |
| `start` | `tsx src/index.ts` | Same command as `dev` |
| `build` | `tsc -p tsconfig.json` | Compile to `dist/` |
| `typecheck` | `tsc -p tsconfig.json --noEmit` | Type check only |
| `test` | `vitest run` | Run this package's tests |

```text
pnpm --filter @relaymesh/relay-agent dev --port 4001 --db <db-file> --key <key-file> --neighbor <nodeId>=<url>
```

pnpm 12 passes the flags after the script name to the script, so no `--` separator is needed. `pnpm --filter` runs the script with `nodes/relay-agent` as the working directory, so a relative `--db` or `--key` path is resolved from `nodes/relay-agent`. Absolute paths avoid confusion.

## Configuration

Settings come from CLI flags and environment variables. A CLI value wins over the environment variable for the same setting. Flags accept `--flag value` and `--flag=value`. An unknown `--flag` is a configuration error.

| Setting | CLI flag | Environment variable | Required | Default |
| --- | --- | --- | --- | --- |
| Listen port (integer 1 to 65535) | `--port` | `RELAY_PORT` | yes | none |
| SQLite database file | `--db` | `RELAY_DB_PATH` | yes | none |
| Node key file | `--key` | `RELAY_KEY_FILE` | yes | none |
| Direct neighbors, entries of the form `<nodeId>=<url>` | `--neighbor` (repeatable) | `RELAY_NEIGHBORS` (comma-separated) | no | no neighbors |

- If at least one `--neighbor` flag is given, `RELAY_NEIGHBORS` is ignored entirely.
- `<nodeId>` is 64 lowercase hexadecimal characters. `<url>` must use `http:` or `https:` and is the neighbor's base URL, for example `http://localhost:4002`.
- A neighbor listed twice, or a neighbor equal to this node's own NodeId, is a configuration error.

Numeric tuning values have defaults and **no CLI flag or environment variable**. They are fixed in `CONFIG_DEFAULTS` in `src/config.ts`:

| Setting | Default | Meaning |
| --- | --- | --- |
| `sendTimeoutMs` | 5000 | Time limit for one send to a neighbor, including reading the response |
| `pollIntervalMs` | 1000 | Interval between sender passes |
| `backoffBaseMs` | 1000 | Base retry delay |
| `backoffMaxMs` | 60000 | Maximum retry delay |
| `maxAttempts` | 8 | Failed attempts before a row becomes `failed` |
| `shutdownTimeoutMs` | 5000 | Time budget for draining the sender during shutdown |

Retry delay after the n-th failed attempt is `min(backoffBaseMs * 2^(n-1), backoffMaxMs)`.

Invalid configuration, an unreadable key file or an unopenable database stops the agent with exit code 1. Example:

```text
pnpm --filter @relaymesh/relay-agent dev --port 70000 --bogus
```

```text
{"level":"error","message":"unknown option --bogus","field":"argv"}
{"level":"error","message":"port must be an integer from 1 to 65535","field":"port"}
{"level":"error","message":"dbPath is required","field":"dbPath"}
{"level":"error","message":"keyFilePath is required","field":"keyFilePath"}
```

Logs are one JSON object per line. `info` goes to stdout, `warn` and `error` to stderr. Logs carry message ids, node ids, states, counts and error kinds. They never contain payloads, key material, the key file path or the database path.

## Start two agents locally

Run these from the repository root. `keys/` and `*.db` are in `.gitignore`.

### 1. Generate two keys

The core `make-key` script (`packages/relaymesh-core/package.json`: `tsx scripts/make-key.ts`) takes no arguments. It always writes `keys/test-node.key.json` at the repository root and refuses to overwrite an existing file (exit code 1). Rename the file after each run.

```text
pnpm --filter @relaymesh/core make-key
```

```text
Key file: <repo>/keys/test-node.key.json
nodeId:   6080cf9f5b6044eff2786978c398dc65e8e3537ad67212054eeb4ea333a1d97d
```

POSIX shell:

```sh
pnpm --filter @relaymesh/core make-key
mv keys/test-node.key.json keys/node-a.key.json
pnpm --filter @relaymesh/core make-key
mv keys/test-node.key.json keys/node-b.key.json
```

PowerShell:

```powershell
pnpm --filter @relaymesh/core make-key
Move-Item keys\test-node.key.json keys\node-a.key.json
pnpm --filter @relaymesh/core make-key
Move-Item keys\test-node.key.json keys\node-b.key.json
```

If `keys/test-node.key.json` already exists, move or rename it first. Each key file has a `nodeId` field. The other fields are secret: do not print or share the file.

### 2. Start agent A and agent B

Replace `<A_ID>` and `<B_ID>` with the two `nodeId` values (the script prints them, or read the `nodeId` field of each key file). Use one terminal per agent. The relative paths below are resolved from `nodes/relay-agent`.

Terminal 1, agent A:

```text
pnpm --filter @relaymesh/relay-agent dev --port 4001 --db ../../node-a.db --key ../../keys/node-a.key.json --neighbor <B_ID>=http://localhost:4002
```

Terminal 2, agent B:

```text
pnpm --filter @relaymesh/relay-agent dev --port 4002 --db ../../node-b.db --key ../../keys/node-b.key.json --neighbor <A_ID>=http://localhost:4001
```

Each agent prints a line like `{"level":"info","message":"relay agent listening","nodeId":"...","host":"::1","port":4001}`.

The same configuration through environment variables (PowerShell syntax; use `export` in a POSIX shell):

```powershell
$env:RELAY_PORT = "4001"
$env:RELAY_DB_PATH = "../../node-a.db"
$env:RELAY_KEY_FILE = "../../keys/node-a.key.json"
$env:RELAY_NEIGHBORS = "<B_ID>=http://localhost:4002"
pnpm --filter @relaymesh/relay-agent dev
```

### 3. Send a message from A to B

POSIX shell:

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

### 4. Observe

`GET http://localhost:4001/status` shows the row on A. Within about a second its `state` becomes `done` and `receipts` holds one hop receipt issued by B. `GET http://localhost:4002/status` shows `queues.incoming.pending` equal to 1. Stop an agent with Ctrl+C.

## Routes

All request and response bodies are JSON. Request bodies are limited to 1 048 576 bytes. Only `Content-Type: application/json` is accepted.

### POST /messages

Creates a DATA Bundle from the local application and queues it for a direct neighbor. The response confirms **local persistence only**, whether or not the neighbor is reachable.

Request body (no other fields allowed):

| Field | Required | Constraint | Default |
| --- | --- | --- | --- |
| `destinationNodeId` | yes | NodeId of a configured neighbor | none |
| `payload` | yes | any JSON value | none |
| `priority` | no | `CRITICAL`, `HIGH`, `NORMAL` or `LOW` | `NORMAL` |
| `ttlMs` | no | positive integer, lifetime in ms | 86400000 |
| `hopLimit` | no | integer of at least 1 | 8 |

The agent sets `messageId` (random UUID), `originNodeId` (this node), `createdAt` (current time in epoch ms), `expiresAt` (`createdAt + ttlMs`), `hopCount` 0 and `kind` `DATA`.

```json
{
  "destinationNodeId": "eb2e8957047f5a3df4e9ee32082b7faa49af1d33195fd7daae0da69cf84125d9",
  "payload": { "text": "Need boat at north bridge" },
  "priority": "CRITICAL"
}
```

Response `201`:

```json
{
  "messageId": "c553797a-cc0f-4b72-bafc-dc353795e154",
  "state": "queued",
  "nextHopNodeId": "eb2e8957047f5a3df4e9ee32082b7faa49af1d33195fd7daae0da69cf84125d9"
}
```

| Status | Code | Cause |
| --- | --- | --- |
| 400 | `invalid_request` | Body is not an object, has an unknown field, or a field is invalid. `issues` lists them. Nothing is written. |
| 422 | `no_direct_neighbor` | `destinationNodeId` is not a configured neighbor. Nothing is written. |
| 500 | `storage_error` | The queue write failed. `retryable` is `true`. |
| 500 | `internal_error` | Unexpected condition. |

### POST /bundles

Receiving side of the HTTP transport. Another agent posts a complete Bundle here. The body is the Bundle as printed by the core library:

```json
{
  "messageId": "c553797a-cc0f-4b72-bafc-dc353795e154",
  "originNodeId": "6080cf9f5b6044eff2786978c398dc65e8e3537ad67212054eeb4ea333a1d97d",
  "destinationNodeId": "eb2e8957047f5a3df4e9ee32082b7faa49af1d33195fd7daae0da69cf84125d9",
  "priority": "CRITICAL",
  "createdAt": 1796408194312,
  "expiresAt": 1796494594312,
  "hopLimit": 8,
  "hopCount": 0,
  "payload": { "text": "Need boat at north bridge" },
  "kind": "DATA"
}
```

The agent checks, in this order: schema, that this node is the destination, whether the `messageId` is already stored, then (for a new `messageId` only) kind, expiry and hop limit. It stores the Bundle in the incoming queue and only then issues a hop receipt.

Response `200`:

```json
{
  "receipt": {
    "messageId": "c553797a-cc0f-4b72-bafc-dc353795e154",
    "receiptType": "hop",
    "issuingNodeId": "eb2e8957047f5a3df4e9ee32082b7faa49af1d33195fd7daae0da69cf84125d9",
    "receiptTime": 1796408195019
  },
  "duplicate": false
}
```

`duplicate` is `true` when the same Bundle was already stored. The response then carries the original receipt, and nothing new is stored.

| Status | Code | Cause |
| --- | --- | --- |
| 400 | `invalid_bundle` | Body failed schema validation. `issues` lists them. |
| 409 | `message_id_conflict` | The `messageId` is stored with different content. |
| 410 | `expired` | New Bundle with `expiresAt` not after the current time. |
| 422 | `not_destination` | `destinationNodeId` is not this node. |
| 422 | `unsupported_kind` | New Bundle with `kind` `ACK`. |
| 422 | `hop_limit_exceeded` | New Bundle with `hopCount` not below `hopLimit`. |
| 500 | `storage_error` | A storage call failed. `retryable` is `true`. The sender will retry. |
| 500 | `internal_error` | Unexpected condition. `retryable` is `true`. |

### GET /status

Reads persistent storage only. Response `200`:

```json
{
  "nodeId": "6080cf9f5b6044eff2786978c398dc65e8e3537ad67212054eeb4ea333a1d97d",
  "neighbors": [{ "nodeId": "eb2e8957047f5a3df4e9ee32082b7faa49af1d33195fd7daae0da69cf84125d9", "url": "http://localhost:4002" }],
  "queues": {
    "outgoing": {
      "pending": 0,
      "in_flight": 0,
      "done": 1,
      "failed": 0,
      "rows": [
        {
          "messageId": "c553797a-cc0f-4b72-bafc-dc353795e154",
          "nextHopNodeId": "eb2e8957047f5a3df4e9ee32082b7faa49af1d33195fd7daae0da69cf84125d9",
          "attemptCount": 0,
          "nextAttemptAt": 1796408194312,
          "state": "done",
          "receipts": [
            {
              "messageId": "c553797a-cc0f-4b72-bafc-dc353795e154",
              "receiptType": "hop",
              "issuingNodeId": "eb2e8957047f5a3df4e9ee32082b7faa49af1d33195fd7daae0da69cf84125d9",
              "receiptTime": 1796408195019
            }
          ]
        }
      ]
    },
    "incoming": { "pending": 0 }
  }
}
```

A storage failure gives `500` with code `storage_error`.

### Error_Envelope

Every non-2xx response has this shape:

```json
{
  "error": {
    "code": "invalid_request",
    "message": "request body is invalid",
    "retryable": false,
    "issues": [{ "path": "destinationNodeId", "message": "must be 64 lowercase hexadecimal characters" }]
  }
}
```

`issues` appears only for validation errors. `message` is short text that never quotes request content.

Codes that apply to every route, in addition to the per-route tables above:

| Status | Code | Cause |
| --- | --- | --- |
| 400 | `invalid_json` | Body is not valid JSON, or is empty. |
| 413 | `payload_too_large` | Body exceeds 1 048 576 bytes. |
| 415 | `unsupported_media_type` | Content type is not `application/json`. |
| 404 | `not_found` | No such route. |
| 4xx | `invalid_request` | Another request-level error that Fastify reports. |
| 500 | `internal_error` | Unexpected error. `retryable` is `true`. |

## Delivery semantics

Delivery between neighbors is **at-least-once transmission with idempotent receipt**. The agent does not claim exactly-once delivery.

1. `POST /messages` stores the Bundle and an outgoing row in state `pending` in one atomic storage operation before it responds.
2. The sender loop runs every `pollIntervalMs`. It reads pending rows ordered by priority (`CRITICAL`, `HIGH`, `NORMAL`, `LOW`), then by `nextAttemptAt`. Rows whose `nextAttemptAt` is in the future wait. A row whose Bundle has expired, or whose next hop is not a configured neighbor, is marked `failed` without a send.
3. The sender marks the row `in_flight` and posts the Bundle to `<neighbor url>/bundles` with a timeout of `sendTimeoutMs`.
4. The receiver stores the Bundle, appends a hop receipt and answers `200`. If the same `messageId` arrives again with identical content, it answers `200` with `duplicate: true` and the original receipt, so a retry never creates a second record.
5. On a valid hop receipt from that neighbor, the sender stores the receipt, records a forwarding history entry and sets the row to `done`. These are separate storage calls. If one fails, the sender keeps the outcome in memory and retries the settlement on later passes without sending again.

Failure handling by the sender:

| Outcome | Result |
| --- | --- |
| Timeout, connection error, HTTP 408, 429 or 5xx, or a 200 without a valid hop receipt | Temporary: row returns to `pending` with exponential backoff, until `maxAttempts` is reached, then `failed` |
| Any other HTTP status (for example 400, 409, 410, 422, and redirects) | Permanent: row becomes `failed` |
| Shutdown aborts a send | Not counted as an attempt |

`done` is hop-level only. No Destination_Receipt exists, so the sender never learns whether the destination application consumed a message.

### Neighbor URLs are not persisted

The database stores each neighbor's NodeId (through `upsertNeighbor`) but not its URL. The core library's neighbor record has only `nodeId` and an optional `lastSeenAt`, and this phase does not change `packages/relaymesh-core` schemas. The URL exists only in the agent configuration, so it is read from `--neighbor` or `RELAY_NEIGHBORS` on every start. A neighbor URL can therefore change between restarts without a database change. A queued row whose next hop is no longer configured as a neighbor when the sender reaches it is marked `failed` without a send.

## Startup recovery

On every start, before listening and before the sender loop runs:

1. The agent scans outgoing rows in state `in_flight`. A row whose next hop already issued a stored, valid hop receipt is treated as delivered to that hop and is settled without being sent again.
2. It retries any unfinished settlement once, with no network call.
3. If a receipt-protected row is still unsettled, the reset in step 4 is deferred, so no protected row is sent again.
4. Otherwise every remaining `in_flight` row (a send interrupted by a crash or kill) is reset to `pending`. It may be sent again, which is safe because the receiver is idempotent.
5. The agent starts listening, then starts the sender loop.

Pending messages, attempt counts and receipts survive a restart because they are in SQLite. A storage failure during startup recovery is a startup failure (exit code 1).

## Shutdown and exit codes

`SIGINT` and `SIGTERM` start a graceful shutdown: stop scheduling new sends, close the HTTP server, let the active send finish within `shutdownTimeoutMs` (abort it after that), retry unfinished settlement once, and close the database. A forced kill (for example `taskkill /F`) bypasses this. The next start recovers as described above.

| Exit code | Meaning |
| --- | --- |
| 0 | Clean shutdown |
| 1 | Invalid configuration, identity could not be loaded, storage could not be opened, listen failed (for example port in use), startup recovery failed, or an unexpected error before the agent was running. Output names the failing setting or error kind, never the key or database path. |
| 2 | Shutdown was forced or incomplete (a send had to be aborted at the timeout, a settlement stayed unfinished, or storage failed to close), a second signal arrived during shutdown (immediate exit), or an unexpected error occurred while running or shutting down |

## Tests

```text
pnpm --filter @relaymesh/relay-agent test
pnpm --filter @relaymesh/relay-agent typecheck
```

Integration tests start real agents with their own key, SQLite file and port, in `src/__tests__/`: `two-agent-smoke.test.ts`, `two-agent-delivery.test.ts`, `two-agent-reliability.test.ts`, `restart-recovery.test.ts`.
