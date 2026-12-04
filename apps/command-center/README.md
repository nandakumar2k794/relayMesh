# RelayMesh Command Center

React + Vite dashboard for two relay agents (Node A, Node B). It talks to the agents only through the same-origin paths `/agents/a/*` and `/agents/b/*`. In dev, Vite proxies them. In production, `server/index.ts` (compiled to `server-dist/`) serves `dist/` and proxies them.

## Run locally

From the repository root, after `pnpm install`. Generate two key files first (`pnpm --filter @relaymesh/core make-key` writes `keys/test-node.key.json` and refuses to overwrite; for a second key, copy your own script or move the first file). Then start the agents with absolute paths:

```text
pnpm --filter @relaymesh/relay-agent dev --port 4001 --db D:/tmp/a/relay.db --key D:/keys/a.key.json
pnpm --filter @relaymesh/relay-agent dev --port 4002 --db D:/tmp/b/relay.db --key D:/keys/b.key.json
```

Add `--neighbor <nodeId>=http://localhost:4002` to agent A so its messages are sent to B (the node id is printed in the agent's startup log).

Dashboard:

```text
pnpm --filter @relaymesh/command-center dev          # http://localhost:5173
pnpm --filter @relaymesh/command-center build        # typecheck + vite build + compile gateway
pnpm --filter @relaymesh/command-center start        # node server-dist/index.js, PORT default 3000
pnpm --filter @relaymesh/command-center test
```

## Environment variables

| Variable | Used by | Default | Meaning |
| --- | --- | --- | --- |
| `PORT` | gateway | `3000` | Listen port (Railway sets it) |
| `AGENT_A_URL` | gateway, Vite dev proxy | `http://localhost:4001` | Base URL of Node A |
| `AGENT_B_URL` | gateway, Vite dev proxy | `http://localhost:4002` | Base URL of Node B |

## Gateway

Allows only `GET /agents/{a,b}/status`, `POST /agents/{a,b}/messages`, `POST /agents/{a,b}/bundles` (body limit 1 MiB, 10 s upstream timeout), plus `GET /healthz` (answers without contacting agents) and static files with SPA fallback. Unreachable agents give `502` with `{"error":{"code":"upstream_unavailable",...}}`; the Vite dev proxy returns the same envelope.

## Completed

Overview, Network Topology, Message Console, Testing Lab and Presentation Mode, all driven by real agent responses (status, `POST /messages`, hop receipts), with Illustrative scenes labelled as such. Verified against two real agent processes through the dashboard gateway.

## Limitations

- Only hop-level receipts exist. There is no end-to-end (destination) delivery and no multi-hop forwarding.
- Agent neighbor configuration is fixed at agent start (CLI/env). The dashboard cannot change it.
- Visual checks in a real browser were not performed; verification covered HTTP behaviour, typecheck, tests and build.
- No Railway deployment has been run. See [docs/railway-deployment.md](../../docs/railway-deployment.md).
