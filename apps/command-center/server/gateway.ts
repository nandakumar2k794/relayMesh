import { createReadStream, existsSync, statSync } from "node:fs";
import http from "node:http";
import path from "node:path";

export interface GatewayOptions {
  agentA: string;
  agentB: string;
  distDir: string;
  maxBodyBytes?: number;
  upstreamTimeoutMs?: number;
}

export const DEFAULT_MAX_BODY_BYTES = 1_048_576;

const ALLOWED: ReadonlySet<string> = new Set(["GET /status", "POST /messages", "POST /bundles"]);

/** True only for GET /status, POST /messages and POST /bundles (query strings are not forwarded). */
export function isAllowed(method: string, subPath: string): boolean {
  return ALLOWED.has(`${method} ${subPath}`);
}

const MIME: Record<string, string> = {
  ".html": "text/html; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".svg": "image/svg+xml",
  ".json": "application/json; charset=utf-8",
  ".png": "image/png",
  ".ico": "image/x-icon",
  ".map": "application/json",
};

function sendError(res: http.ServerResponse, status: number, code: string, message: string, retryable = false): void {
  if (res.headersSent) {
    res.destroy();
    return;
  }
  res.writeHead(status, { "content-type": "application/json; charset=utf-8" });
  res.end(JSON.stringify({ error: { code, message, retryable } }));
}

function serveStatic(opts: GatewayOptions, urlPath: string, res: http.ServerResponse): void {
  let rel: string;
  try {
    rel = decodeURIComponent(urlPath);
  } catch {
    rel = "/";
  }
  const root = path.resolve(opts.distDir);
  let file = path.resolve(root, "." + rel);
  const inside = file === root || file.startsWith(root + path.sep);
  if (!inside || !existsSync(file) || !statSync(file).isFile()) {
    // SPA fallback
    file = path.join(root, "index.html");
  }
  if (!existsSync(file)) {
    sendError(res, 404, "not_found", "not found");
    return;
  }
  res.writeHead(200, { "content-type": MIME[path.extname(file)] ?? "application/octet-stream" });
  createReadStream(file).pipe(res);
}

function proxy(
  opts: GatewayOptions,
  target: string,
  subPath: string,
  req: http.IncomingMessage,
  res: http.ServerResponse,
): void {
  const max = opts.maxBodyBytes ?? DEFAULT_MAX_BODY_BYTES;
  const declared = Number(req.headers["content-length"] ?? 0);
  if (declared > max) {
    sendError(res, 413, "payload_too_large", "request body exceeds the size limit");
    req.resume();
    return;
  }
  const chunks: Buffer[] = [];
  let size = 0;
  let aborted = false;
  req.on("data", (c: Buffer) => {
    if (aborted) return;
    size += c.length;
    if (size > max) {
      aborted = true;
      sendError(res, 413, "payload_too_large", "request body exceeds the size limit");
      return;
    }
    chunks.push(c);
  });
  req.on("error", () => {
    aborted = true;
  });
  req.on("end", () => {
    if (aborted) return;
    const body = Buffer.concat(chunks);
    const url = new URL(subPath, target);
    const headers: Record<string, string> = {};
    if (req.method === "POST") {
      headers["content-type"] = String(req.headers["content-type"] ?? "application/json");
      headers["content-length"] = String(body.length);
    }
    const up = http.request(
      url,
      { method: req.method ?? "GET", headers, timeout: opts.upstreamTimeoutMs ?? 10_000 },
      (upRes) => {
        const out: Record<string, string> = {};
        const ct = upRes.headers["content-type"];
        if (ct) out["content-type"] = ct;
        res.writeHead(upRes.statusCode ?? 502, out);
        upRes.pipe(res);
      },
    );
    up.on("timeout", () => up.destroy(new Error("upstream timeout")));
    up.on("error", () => sendError(res, 502, "upstream_unavailable", "agent is unreachable", true));
    up.end(body);
  });
}

export function createGateway(opts: GatewayOptions): http.RequestListener {
  return (req, res) => {
    const method = req.method ?? "GET";
    const pathname = (req.url ?? "/").split("?")[0] ?? "/";
    if (pathname === "/healthz" && (method === "GET" || method === "HEAD")) {
      res.writeHead(200, { "content-type": "application/json; charset=utf-8" });
      res.end(method === "HEAD" ? undefined : JSON.stringify({ ok: true }));
      return;
    }
    const m = /^\/agents\/(a|b)(\/.*)?$/.exec(pathname);
    if (m) {
      const sub = m[2] ?? "/";
      if (!isAllowed(method, sub)) {
        sendError(res, 404, "not_found", "route not found");
        req.resume();
        return;
      }
      proxy(opts, m[1] === "a" ? opts.agentA : opts.agentB, sub, req, res);
      return;
    }
    if (method !== "GET" && method !== "HEAD") {
      sendError(res, 405, "method_not_allowed", "method not allowed");
      req.resume();
      return;
    }
    serveStatic(opts, pathname, res);
  };
}
