import http from "node:http";
import type { AddressInfo } from "node:net";
import { afterEach, describe, expect, it } from "vitest";
import { createGateway, isAllowed } from "./gateway.js";

const servers: http.Server[] = [];
afterEach(() => {
  for (const s of servers.splice(0)) s.close();
});

function listen(handler: http.RequestListener): Promise<string> {
  return new Promise((resolve) => {
    const s = http.createServer(handler).listen(0, "127.0.0.1", () => {
      servers.push(s);
      resolve(`http://127.0.0.1:${(s.address() as AddressInfo).port}`);
    });
  });
}

describe("gateway allow-list", () => {
  it("allows only the three agent routes", () => {
    expect(isAllowed("GET", "/status")).toBe(true);
    expect(isAllowed("POST", "/messages")).toBe(true);
    expect(isAllowed("POST", "/bundles")).toBe(true);
    expect(isAllowed("POST", "/status")).toBe(false);
    expect(isAllowed("GET", "/messages")).toBe(false);
    expect(isAllowed("DELETE", "/bundles")).toBe(false);
    expect(isAllowed("GET", "/status/x")).toBe(false);
  });

  it("serves /healthz without contacting agents and keeps other routes closed", async () => {
    const gw = await listen(createGateway({ agentA: "http://127.0.0.1:1", agentB: "http://127.0.0.1:1", distDir: "/nonexistent" }));
    const ok = await fetch(`${gw}/healthz`);
    expect(ok.status).toBe(200);
    expect(await ok.json()).toEqual({ ok: true });
    expect((await fetch(`${gw}/healthz`, { method: "POST", body: "{}" })).status).toBe(405);
    expect((await fetch(`${gw}/agents/a/healthz`)).status).toBe(404);
    expect((await fetch(`${gw}/agents/a/status`)).status).toBe(502);
  });

  it("proxies allowed routes, blocks others and limits body size", async () => {
    const agent = await listen((req, res) => {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ path: req.url }));
    });
    const gw = await listen(createGateway({ agentA: agent, agentB: agent, distDir: "/nonexistent", maxBodyBytes: 10 }));
    const ok = await fetch(`${gw}/agents/a/status`);
    expect(await ok.json()).toEqual({ path: "/status" });
    expect((await fetch(`${gw}/agents/b/other`)).status).toBe(404);
    expect((await fetch(`${gw}/agents/a/status`, { method: "POST", body: "{}" })).status).toBe(404);
    const big = await fetch(`${gw}/agents/a/messages`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ padding: "x".repeat(100) }),
    });
    expect(big.status).toBe(413);
  });
});
