import type { ServerResponse } from "node:http";
import react from "@vitejs/plugin-react";
import { defineConfig, type ProxyOptions } from "vite";
const agentA = process.env["AGENT_A_URL"] ?? "http://localhost:4001";
const agentB = process.env["AGENT_B_URL"] ?? "http://localhost:4002";

/** Dev proxy: when an agent is down, answer with the same 502 envelope as the production gateway. */
function proxyTo(target: string, prefix: RegExp): ProxyOptions {
  return {
    target,
    changeOrigin: true,
    rewrite: (p) => p.replace(prefix, ""),
    configure: (proxy) => {
      proxy.on("error", (_err, _req, res) => {
        const out = res as ServerResponse;
        if (typeof out.writeHead !== "function" || out.headersSent) return;
        out.writeHead(502, { "content-type": "application/json; charset=utf-8" });
        out.end(JSON.stringify({ error: { code: "upstream_unavailable", message: "agent is unreachable", retryable: true } }));
      });
    },
  };
}

export default defineConfig({
  plugins: [react()],
  server: {
    proxy: {
      "/agents/a": proxyTo(agentA, /^\/agents\/a/),
      "/agents/b": proxyTo(agentB, /^\/agents\/b/),
    },
  },
});
