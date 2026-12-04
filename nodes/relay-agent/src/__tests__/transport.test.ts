import { createServer } from "node:http";
import { afterEach, describe, expect, it, vi } from "vitest";
import { classify, resolveTransportOutcome, sendBundle, type TransportResult } from "../transport.js";
import { fakeNodeId, makeBundle, makeReceipt } from "./helpers/bundles.js";
import { startStubNeighbor, type StubNeighbor } from "./helpers/stub-neighbor.js";

const LOCAL = fakeNodeId(1);
const NEIGHBOR = fakeNodeId(2);
const bundle = makeBundle({ originNodeId: LOCAL, destinationNodeId: NEIGHBOR });
const goodReceipt = makeReceipt({ messageId: bundle.messageId, issuingNodeId: NEIGHBOR });
const goodBody = { receipt: goodReceipt, duplicate: false };

const stubs: StubNeighbor[] = [];
async function stub(...responses: Parameters<typeof startStubNeighbor>): Promise<StubNeighbor> {
  const s = await startStubNeighbor(...responses);
  stubs.push(s);
  return s;
}
afterEach(async () => {
  vi.restoreAllMocks();
  await Promise.all(stubs.splice(0).map((s) => s.close()));
});

const send = (url: string, opts: Partial<Parameters<typeof sendBundle>[3]> = {}): Promise<TransportResult> =>
  sendBundle(bundle, url, NEIGHBOR, { timeoutMs: 2000, ...opts });

describe("sendBundle success and receipt validation", () => {
  it("posts the bundle as JSON to /bundles and returns the validated receipt", async () => {
    const s = await stub({ body: { receipt: goodReceipt, duplicate: true } });
    const result = await send(s.url + "/");
    expect(result).toEqual({ ok: true, receipt: goodReceipt, duplicate: true });
    const req = s.requests[0];
    expect(req?.method).toBe("POST");
    expect(req?.url).toBe("/bundles");
    expect(req?.headers["content-type"]).toBe("application/json");
    expect(JSON.parse(req?.body ?? "")).toMatchObject({ messageId: bundle.messageId });
  });

  const wrongOther = makeReceipt({ messageId: bundle.messageId, issuingNodeId: fakeNodeId(9) });
  const wrongId = makeReceipt({ messageId: makeBundle({ originNodeId: LOCAL, destinationNodeId: NEIGHBOR }).messageId, issuingNodeId: NEIGHBOR });
  const wrongType = makeReceipt({ messageId: bundle.messageId, issuingNodeId: NEIGHBOR, receiptType: "destination" });
  const cases: Array<[string, { status?: number; body?: unknown }]> = [
    ["wrong receiptType", { body: { receipt: wrongType, duplicate: false } }],
    ["wrong messageId", { body: { receipt: wrongId, duplicate: false } }],
    ["wrong issuer", { body: { receipt: wrongOther, duplicate: false } }],
    ["bad receipt shape", { body: { receipt: { messageId: 1 }, duplicate: false } }],
    ["missing duplicate flag", { body: { receipt: goodReceipt } }],
    ["malformed JSON", { body: "{not json" }],
    ["non-JSON body", { body: "OK" }],
    ["empty body", {}],
    ["201 with valid body", { status: 201, body: goodBody }],
    ["204", { status: 204 }],
  ];
  it.each(cases)("%s is a temporary invalid_receipt", async (_name, response) => {
    const s = await stub(response);
    expect(await send(s.url)).toEqual({ ok: false, kind: "temporary", reason: "invalid_receipt" });
  });
});

describe("HTTP status classification", () => {
  it.each([408, 429, 500, 503])("%i is temporary", async (status) => {
    const s = await stub({ status, body: { error: { code: "x_code", message: "m", retryable: false } } });
    expect(await send(s.url)).toEqual({ ok: false, kind: "temporary", reason: `http_${status}`, code: "x_code" });
  });

  it.each([400, 401, 404, 409, 410, 413, 422])("%i is permanent", async (status) => {
    const s = await stub({ status, body: { error: { code: "y_code", message: "m", retryable: true } } });
    expect(await send(s.url)).toEqual({ ok: false, kind: "permanent", reason: `http_${status}`, code: "y_code" });
  });

  it("classify table: 3xx, 408, 429, 5xx, other 4xx, 2xx and the status 0 guard", () => {
    const table: Array<[number, "temporary" | "permanent"]> = [
      [0, "permanent"], [301, "permanent"], [302, "permanent"], [303, "permanent"], [307, "permanent"], [308, "permanent"],
      [400, "permanent"], [404, "permanent"], [408, "temporary"], [429, "temporary"], [500, "temporary"], [503, "temporary"], [599, "temporary"],
      [200, "temporary"], [201, "temporary"], [204, "temporary"],
    ];
    for (const [status, kind] of table) {
      const reason = status >= 200 && status < 300 ? "invalid_receipt" : `http_${status}`;
      for (const body of [undefined, "not json", null, {}, { error: "x" }]) {
        expect(classify(status, body)).toEqual({ ok: false, kind, reason });
      }
    }
  });

  it("ignores a body-supplied retryable flag", () => {
    const body = { error: { code: "c", message: "m", retryable: true } };
    expect(classify(400, body).kind).toBe("permanent");
    expect(classify(503, { error: { ...body.error, retryable: false } }).kind).toBe("temporary");
  });

  it("omits the code when the body is not an Error_Envelope", async () => {
    const s = await stub({ status: 404, body: "<html>nope</html>" });
    expect(await send(s.url)).toEqual({ ok: false, kind: "permanent", reason: "http_404" });
  });

  it.each([301, 302, 303, 307, 308])("%i is permanent and the redirect target is never contacted", async (status) => {
    const target = await stub({ body: goodBody });
    const s = await stub({ status, headers: { location: `${target.url}/bundles` } });
    const getSpy = vi.spyOn(Headers.prototype, "get");
    expect(await send(s.url)).toEqual({ ok: false, kind: "permanent", reason: `http_${status}` });
    expect(target.requestCount()).toBe(0);
    expect(s.requestCount()).toBe(1);
    expect(getSpy.mock.calls.some(([name]) => String(name).toLowerCase() === "location")).toBe(false);
  });
});

describe("timeout, abort and network failures", () => {
  it("times out on a held-open response", async () => {
    const s = await stub({ hang: true });
    const shutdown = new AbortController();
    expect(await send(s.url, { timeoutMs: 50, shutdownSignal: shutdown.signal })).toEqual({
      ok: false,
      kind: "temporary",
      reason: "timeout",
    });
  });

  it("returns temporary aborted when the caller signal fires", async () => {
    const s = await stub({ hang: true });
    const caller = new AbortController();
    const shutdown = new AbortController();
    const pending = send(s.url, { signal: caller.signal, shutdownSignal: shutdown.signal });
    await s.waitForRequests(1);
    caller.abort();
    expect(await pending).toEqual({ ok: false, kind: "temporary", reason: "aborted" });
  });

  it("returns aborted_by_shutdown when the shutdown signal fires first", async () => {
    const s = await stub({ hang: true });
    const shutdown = new AbortController();
    const pending = send(s.url, { shutdownSignal: shutdown.signal });
    await s.waitForRequests(1);
    shutdown.abort();
    expect(await pending).toEqual({ ok: false, kind: "aborted_by_shutdown" });
  });

  it("first cause wins: a timeout before shutdown stays a timeout", async () => {
    const s = await stub({ hang: true });
    const shutdown = new AbortController();
    // The Send_Timeout timer starts before the connection is made, so a tight timeout can fire before the stub
    // sees the request; waiting for that request would then hang. The timeout is generous and the test awaits
    // only the outcome: the shutdown abort strictly follows the timeout because it happens after the result.
    const pending = send(s.url, { timeoutMs: 300, shutdownSignal: shutdown.signal });
    expect(await pending).toEqual({ ok: false, kind: "temporary", reason: "timeout" });
    expect(shutdown.signal.aborted).toBe(false);
    shutdown.abort();
  });

  it("first cause wins: caller abort before shutdown stays aborted", async () => {
    const s = await stub({ hang: true });
    const caller = new AbortController();
    const shutdown = new AbortController();
    const pending = send(s.url, { signal: caller.signal, shutdownSignal: shutdown.signal });
    await s.waitForRequests(1);
    caller.abort();
    shutdown.abort();
    expect(await pending).toEqual({ ok: false, kind: "temporary", reason: "aborted" });
  });

  it("a complete valid response before a later abort is a success", async () => {
    const s = await stub({ body: goodBody });
    const shutdown = new AbortController();
    const result = await send(s.url, { shutdownSignal: shutdown.signal });
    shutdown.abort();
    expect(result.ok).toBe(true);
  });

  it("an abort during the body read yields the abort outcome, not a partial response", async () => {
    const shutdown = new AbortController();
    const server = createServer((req, res) => {
      req.resume();
      req.on("end", () => {
        res.writeHead(200, { "content-type": "application/json", "content-length": "1000" });
        res.write("{");
        setTimeout(() => shutdown.abort(), 20);
      });
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const address = server.address();
    const port = typeof address === "object" && address !== null ? address.port : 0;
    try {
      const result = await send(`http://127.0.0.1:${port}`, { shutdownSignal: shutdown.signal });
      expect(result).toEqual({ ok: false, kind: "aborted_by_shutdown" });
    } finally {
      server.closeAllConnections();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });

  it("an already-aborted shutdown signal sends no successful outcome", async () => {
    const s = await stub({ body: goodBody });
    const shutdown = new AbortController();
    shutdown.abort();
    expect(await send(s.url, { shutdownSignal: shutdown.signal })).toEqual({ ok: false, kind: "aborted_by_shutdown" });
  });

  it("connection refused is a temporary connection_error", async () => {
    const s = await stub();
    const url = s.url;
    await s.close();
    expect(await send(url)).toEqual({ ok: false, kind: "temporary", reason: "connection_error" });
  });

  it("connection reset is a temporary connection_error", async () => {
    const server = createServer((req) => {
      req.resume();
      req.on("end", () => req.socket.destroy());
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const address = server.address();
    const port = typeof address === "object" && address !== null ? address.port : 0;
    try {
      expect(await send(`http://127.0.0.1:${port}`)).toEqual({ ok: false, kind: "temporary", reason: "connection_error" });
    } finally {
      server.closeAllConnections();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });

  it("connection refused is a connection_error while a Shutdown_Signal exists but has not fired", async () => {
    const s = await stub();
    const url = s.url;
    await s.close();
    const shutdown = new AbortController();
    expect(await send(url, { shutdownSignal: shutdown.signal })).toEqual({ ok: false, kind: "temporary", reason: "connection_error" });
  });

  it("never throws, even for an invalid URL", async () => {
    expect(await send("not a url")).toEqual({ ok: false, kind: "temporary", reason: "connection_error" });
  });
});

describe("peer-supplied error codes", () => {
  const envelope = (code: unknown): unknown => ({ error: { code, message: "m", retryable: false } });
  const valid = ["ok", "a_b-c.D9", "A".repeat(64)];
  it.each(valid)("accepts %s", (code) => {
    expect(classify(409, envelope(code)).code).toBe(code);
  });
  const invalid: Array<[string, unknown]> = [
    ["65 characters", "A".repeat(65)],
    ["empty", ""],
    ["space", "a b"],
    ["slash", "a/b"],
    ["newline", "abc\n"],
    ["embedded newline", "a\nb"],
    ["unicode", "caf\u00e9"],
    ["control char", "a\u0007b"],
    ["NUL", "a\u0000b"],
    ["number", 42],
    ["null", null],
    ["object", { a: 1 }],
  ];
  it.each(invalid)("%s falls back to http_<status> without changing classification", (_n, code) => {
    for (const [status, kind] of [[400, "permanent"], [302, "permanent"], [408, "temporary"], [503, "temporary"]] as const) {
      expect(classify(status, envelope(code))).toEqual({ ok: false, kind, reason: `http_${status}`, code: `http_${status}` });
    }
  });
  it("classification is identical for valid and invalid codes", () => {
    for (const status of [200, 301, 400, 404, 408, 429, 500, 599]) {
      const a = classify(status, envelope("fine"));
      const b = classify(status, envelope("bad code!"));
      expect([b.kind, b.reason]).toEqual([a.kind, a.reason]);
    }
  });
});

describe("abort precedence at start: shutdown > caller > timeout", () => {
  const aborted = (): AbortSignal => {
    const c = new AbortController();
    c.abort();
    return c.signal;
  };
  it("shutdown and caller both pre-aborted gives aborted_by_shutdown", async () => {
    const s = await stub({ body: goodBody });
    expect(await send(s.url, { signal: aborted(), shutdownSignal: aborted() })).toEqual({ ok: false, kind: "aborted_by_shutdown" });
  });
  it("caller pre-aborted only gives aborted", async () => {
    const s = await stub({ body: goodBody });
    expect(await send(s.url, { signal: aborted() })).toEqual({ ok: false, kind: "temporary", reason: "aborted" });
  });
  it.each([0, -1])("timeoutMs %i cannot beat a pre-aborted caller", async (timeoutMs) => {
    const s = await stub({ body: goodBody });
    expect(await send(s.url, { timeoutMs, signal: aborted() })).toEqual({ ok: false, kind: "temporary", reason: "aborted" });
  });
  it.each([0, -1])("timeoutMs %i cannot beat a pre-aborted shutdown", async (timeoutMs) => {
    const s = await stub({ body: goodBody });
    expect(await send(s.url, { timeoutMs, signal: aborted(), shutdownSignal: aborted() })).toEqual({
      ok: false,
      kind: "aborted_by_shutdown",
    });
  });
  it("timeoutMs 0 with no pre-aborted signal is a timeout", async () => {
    const s = await stub({ hang: true });
    expect(await send(s.url, { timeoutMs: 0 })).toEqual({ ok: false, kind: "temporary", reason: "timeout" });
  });
  it("sendBundle never throws, whatever the signals and timeout", async () => {
    for (const timeoutMs of [0, 1, 50]) {
      const combos: string[][] = [[], ["caller"], ["shutdown"], ["caller", "shutdown"]];
      for (const pre of combos) {
        const opts: Partial<Parameters<typeof sendBundle>[3]> = { timeoutMs };
        if (pre.includes("caller")) opts.signal = aborted();
        if (pre.includes("shutdown")) opts.shutdownSignal = aborted();
        await expect(send("http://127.0.0.1:1", opts)).resolves.toMatchObject({ ok: false });
      }
    }
  });
});

describe("resolveTransportOutcome", () => {
  it("evaluates a completed response whatever the abort cause", () => {
    for (const cause of [undefined, "timeout", "caller", "shutdown"] as const) {
      expect(resolveTransportOutcome({ responseCompleted: true, abortCause: cause })).toEqual({ evaluate: true });
    }
  });

  it("maps the first abort cause when no complete response exists", () => {
    const run = (abortCause: "timeout" | "caller" | "shutdown" | undefined) =>
      resolveTransportOutcome({ responseCompleted: false, abortCause });
    expect(run("timeout")).toEqual({ evaluate: false, result: { ok: false, kind: "temporary", reason: "timeout" } });
    expect(run("caller")).toEqual({ evaluate: false, result: { ok: false, kind: "temporary", reason: "aborted" } });
    expect(run("shutdown")).toEqual({ evaluate: false, result: { ok: false, kind: "aborted_by_shutdown" } });
    expect(run(undefined)).toEqual({
      evaluate: false,
      result: { ok: false, kind: "temporary", reason: "connection_error" },
    });
  });
});
