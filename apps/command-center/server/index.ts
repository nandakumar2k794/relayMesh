import http from "node:http";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { createGateway } from "./gateway.js";

const here = path.dirname(fileURLToPath(import.meta.url));
const port = Number(process.env["PORT"] ?? 3000);

const server = http.createServer(
  createGateway({
    agentA: process.env["AGENT_A_URL"] ?? "http://localhost:4001",
    agentB: process.env["AGENT_B_URL"] ?? "http://localhost:4002",
    distDir: path.resolve(here, "..", "dist"),
  }),
);

server.listen(port, "0.0.0.0", () => {
  console.log(`command-center gateway listening on ${port}`);
});
