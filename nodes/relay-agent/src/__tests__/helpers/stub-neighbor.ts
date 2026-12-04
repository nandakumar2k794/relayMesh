import { createServer, type IncomingHttpHeaders, type Server, type ServerResponse } from "node:http";
import type { Socket } from "node:net";

/** One scripted response. */
export interface StubResponse {
  /** HTTP status. Default 200. */
  status?: number;
  /** String is sent as-is; any other value is JSON-encoded. Default empty body. */
  body?: unknown;
  /** Extra headers, for example `{ location: "http://127.0.0.1:1/x" }`. */
  headers?: Record<string, string>;
  /** Wait this long (real time) before answering. */
  delayMs?: number;
  /** Never answer; the connection is held open until the stub is closed or the client aborts. */
  hang?: boolean;
}

export interface RecordedRequest {
  readonly method: string;
  readonly url: string;
  readonly headers: IncomingHttpHeaders;
  readonly body: string;
}

export interface StubNeighbor {
  /** `http://127.0.0.1:<port>` */
  readonly url: string;
  readonly port: number;
  /** Requests received so far, in arrival order (recorded once the body is read). */
  readonly requests: readonly RecordedRequest[];
  /** Number of requests that arrived, including ones still being held open. */
  requestCount(): number;
  /** Replace the script. Each request consumes one entry; the last entry repeats. */
  script(...responses: StubResponse[]): void;
  /** Resolve once at least `n` requests have arrived. */
  waitForRequests(n: number, timeoutMs?: number): Promise<void>;
  /** Stop listening and destroy open connections (releases hanging requests). Idempotent. */
  close(): Promise<void>;
}

function send(res: ServerResponse, response: StubResponse): void {
  const status = response.status ?? 200;
  const raw = response.body;
  const text = raw === undefined ? "" : typeof raw === "string" ? raw : JSON.stringify(raw);
  const headers: Record<string, string> = { ...(response.headers ?? {}) };
  if (raw !== undefined && typeof raw !== "string" && !("content-type" in headers)) {
    headers["content-type"] = "application/json";
  }
  res.writeHead(status, headers);
  res.end(text);
}

/**
 * Plain `node:http` stub server on an ephemeral 127.0.0.1 port.
 * Responses are scripted; with no script every request gets an empty 200.
 */
export async function startStubNeighbor(...initial: StubResponse[]): Promise<StubNeighbor> {
  let responses: StubResponse[] = initial;
  let served = 0;
  const requests: RecordedRequest[] = [];
  const sockets = new Set<Socket>();
  const timers = new Set<NodeJS.Timeout>();
  const waiters: Array<{ n: number; resolve: () => void }> = [];
  let arrived = 0;

  const server: Server = createServer((req, res) => {
    arrived += 1;
    const index = served;
    served += 1;
    const chunks: Buffer[] = [];
    req.on("data", (chunk: Buffer) => chunks.push(chunk));
    req.on("error", () => {
      /* client aborted mid-request; nothing to answer */
    });
    req.on("end", () => {
      requests.push({
        method: req.method ?? "",
        url: req.url ?? "",
        headers: req.headers,
        body: Buffer.concat(chunks).toString("utf8"),
      });
    });
    for (const w of [...waiters]) {
      if (arrived >= w.n) {
        waiters.splice(waiters.indexOf(w), 1);
        w.resolve();
      }
    }

    const step: StubResponse =
      responses.length === 0 ? {} : (responses[Math.min(index, responses.length - 1)] ?? {});
    if (step.hang === true) return;
    const answer = (): void => {
      if (!res.writableEnded && !res.destroyed) send(res, step);
    };
    if (step.delayMs !== undefined && step.delayMs > 0) {
      const timer = setTimeout(() => {
        timers.delete(timer);
        // Answer only after the request body has been fully read.
        if (req.complete) answer();
        else req.on("end", answer);
      }, step.delayMs);
      timers.add(timer);
    } else if (req.complete) {
      answer();
    } else {
      req.on("end", answer);
    }
  });
  server.on("connection", (socket) => {
    sockets.add(socket);
    socket.on("close", () => sockets.delete(socket));
  });

  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => resolve());
  });
  const address = server.address();
  if (address === null || typeof address === "string") {
    throw new Error("stub neighbor failed to bind an ephemeral port");
  }
  const port = address.port;
  let closed: Promise<void> | undefined;

  return {
    url: `http://127.0.0.1:${port}`,
    port,
    requests,
    requestCount: () => arrived,
    script(...next: StubResponse[]) {
      responses = next;
      served = 0;
    },
    waitForRequests(n, timeoutMs = 5000) {
      if (arrived >= n) return Promise.resolve();
      return new Promise<void>((resolve, reject) => {
        const timer = setTimeout(() => {
          const i = waiters.indexOf(entry);
          if (i >= 0) waiters.splice(i, 1);
          reject(new Error(`stub neighbor: ${arrived}/${n} requests after ${timeoutMs}ms`));
        }, timeoutMs);
        const entry = {
          n,
          resolve: () => {
            clearTimeout(timer);
            resolve();
          },
        };
        waiters.push(entry);
      });
    },
    close() {
      closed ??= new Promise<void>((resolve) => {
        for (const t of timers) clearTimeout(t);
        timers.clear();
        server.close(() => resolve());
        for (const s of sockets) s.destroy();
      });
      return closed;
    },
  };
}
