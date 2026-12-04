# Design: Command Center Demo

Package `apps/command-center` (`@relaymesh/command-center`), React + Vite + TypeScript strict. Reuse contracts, API types, client, proxy semantics and module layout from `.kiro/specs/relaymesh-command-center/design.md`, implementing only what the five sections need.
- `src/api`: types, shape checks, client (timeouts, error classification).
- `src/state`: status polling (default 5 s), derived metrics, activity log (capped).
- `src/pages`: Overview, Topology, Console, Lab, Presentation. Hash navigation, inline SVG icons, no new UI dependencies.
- `src/lab`: test definitions and runner as pure functions over the API client.
- `src/presentation`: scene data and controller.
- `server/`: production gateway (Node, reuse Fastify already in the monorepo if suitable, otherwise node:http). Serves `dist/` with SPA fallback and proxies `/agents/a|b` to `AGENT_A_URL` / `AGENT_B_URL`, route allow-list, request size limit, `PORT`.
- Vite dev proxy mirrors the gateway.
- Railway: dashboard service public; agents separate services reachable via private networking; agents need persistent volumes and a neighbor configuration noted in the docs.
