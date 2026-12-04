import { describe, expect, it } from "vitest";
import { createClient } from "../api/client.js";
import type { StatusOutgoingRow } from "../api/types.js";
import { buildReport, runAll, runTest } from "./runner.js";
import { LAB_TESTS } from "./tests.js";
import type { LabEnv, LabTest } from "./types.js";
import { UNSUPPORTED } from "./unsupported.js";

const A = "a".repeat(64);
const B = "b".repeat(64);
const MSG = "22222222-2222-4222-8222-222222222222";

interface Call {
  method: string;
  path: string;
  body: string | undefined;
  contentType: string | undefined;
}
type Handler = (call: Call) => Response;

const json = (body: unknown, status = 200): Response =>
  new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
const envelope = (status: number, code: string, issues?: unknown[]): Response =>
  json({ error: { code, message: "x", retryable: false, ...(issues ? { issues } : {}) } }, status);

function statusBody(rows: StatusOutgoingRow[] = []): unknown {
  return {
    nodeId: A,
    neighbors: [{ nodeId: B, url: "http://b" }],
    queues: { outgoing: { pending: 0, in_flight: 0, done: 0, failed: 0, rows }, incoming: { pending: 0 } },
  };
}
const row = (over: Partial<StatusOutgoingRow>): StatusOutgoingRow => ({
  messageId: MSG,
  nextHopNodeId: B,
  attemptCount: 0,
  nextAttemptAt: 5000,
  state: "pending",
  receipts: [],
  ...over,
});

function makeEnv(handler: Handler, over: Partial<LabEnv> = {}): { env: LabEnv; calls: Call[] } {
  const calls: Call[] = [];
  const fetchImpl = (async (url: string, init?: RequestInit) => {
    const call: Call = {
      method: init?.method ?? "GET",
      path: String(url).replace(/^.*\/agents\/[ab]/, ""),
      body: typeof init?.body === "string" ? init.body : undefined,
      contentType: (init?.headers as Record<string, string> | undefined)?.["content-type"],
    };
    calls.push(call);
    return handler(call);
  }) as unknown as typeof fetch;
  let t = 1000;
  const env: LabEnv = {
    agent: "a",
    client: createClient({ fetchImpl, timeoutMs: 200 }),
    fetchImpl,
    baseUrl: "",
    timeoutMs: 200,
    unreachableBase: "http://127.0.0.1:65500",
    now: () => t,
    sleep: async (ms) => {
      t += ms;
    },
    pollIntervalMs: 1000,
    pollTimeoutMs: 5000,
    confirm: async () => true,
    randomHex: (n) => "cd".repeat(n),
    uuid: () => "11111111-1111-4111-8111-111111111111",
    ...over,
  };
  return { env, calls };
}

const test = (id: string): LabTest => {
  const t = LAB_TESTS.find((x) => x.id === id);
  if (t === undefined) throw new Error(`no test ${id}`);
  return t;
};
const posts = (calls: Call[]): Call[] => calls.filter((c) => c.method === "POST");

/** Mimics the real agent's documented rejections. */
const agentHandler =
  (rows: () => StatusOutgoingRow[] = () => []): Handler =>
  (c) => {
    if (c.method === "GET" && c.path === "/status") return json(statusBody(rows()));
    if (c.contentType !== "application/json") return envelope(415, "unsupported_media_type");
    let body: unknown;
    try {
      body = JSON.parse(c.body ?? "");
    } catch {
      return envelope(400, "invalid_json");
    }
    if (c.path === "/messages") {
      const b = body as Record<string, unknown>;
      if (b["destinationNodeId"] === B && b["payload"] !== undefined) return json({ messageId: MSG, state: "queued", nextHopNodeId: B }, 201);
      return envelope(400, "invalid_request", [{ path: "payload", message: "required" }]);
    }
    const b = body as Record<string, unknown>;
    if (typeof b["messageId"] !== "string" || b["messageId"].length !== 36) return envelope(400, "invalid_bundle", [{ path: "messageId", message: "bad" }]);
    if (b["destinationNodeId"] !== A) return envelope(422, "not_destination");
    return json({ receipt: { messageId: b["messageId"], receiptType: "hop", issuingNodeId: A, receiptTime: 1 }, duplicate: seen.has(b["messageId"]) ? true : (seen.add(b["messageId"]), false) });
  };
const seen = new Set<string>();

describe("runner classification", () => {
  it("passes a valid submission accepted with 201 and records the real response", async () => {
    const { env, calls } = makeEnv(agentHandler());
    const r = await runTest(test("valid-message"), env);
    expect(r.status).toBe("passed");
    expect(posts(calls)).toHaveLength(1);
    expect(r.output.join("\n")).toContain(MSG);
  });

  it("fails a valid submission when the agent rejects it", async () => {
    const { env } = makeEnv((c) => (c.method === "GET" ? json(statusBody()) : envelope(422, "no_direct_neighbor")));
    const r = await runTest(test("valid-message"), env);
    expect(r.status).toBe("failed");
    expect(r.checks[0]?.actual).toContain("no_direct_neighbor");
  });

  it("skips a write test without sending anything when confirmation is declined", async () => {
    const { env, calls } = makeEnv(agentHandler(), { confirm: async () => false });
    const r = await runTest(test("valid-message"), env);
    expect(r.status).toBe("skipped");
    expect(calls).toHaveLength(0);
  });

  it("skips (not fails) when the agent status is unavailable", async () => {
    const { env } = makeEnv(() => new Response("down", { status: 502 }));
    expect((await runTest(test("valid-message"), env)).status).toBe("skipped");
  });

  it("passes invalid-request when every case gets its documented status and code", async () => {
    const { env, calls } = makeEnv(agentHandler());
    const r = await runTest(test("invalid-request"), env);
    expect(r.status).toBe("passed");
    expect(r.checks.length).toBeGreaterThanOrEqual(15);
    expect(posts(calls)).toHaveLength(5);
  });

  it("fails invalid-request if the agent accepts a request it should reject", async () => {
    const { env } = makeEnv((c) => (c.contentType === "text/plain" ? json({ messageId: MSG, state: "queued", nextHopNodeId: B }, 201) : agentHandler()(c)));
    const r = await runTest(test("invalid-request"), env);
    expect(r.status).toBe("failed");
    expect(r.actual).toContain("unsupported content type");
  });

  it("passes disconnected-agent when the request fails with a network error", async () => {
    const { env, calls } = makeEnv(() => {
      throw new TypeError("Failed to fetch");
    });
    const r = await runTest(test("disconnected-agent"), env);
    expect(r.status).toBe("passed");
    expect(calls.every((c) => c.method === "GET")).toBe(true);
  });

  it("passes disconnected-agent on a gateway 502 and fails if the endpoint answers", async () => {
    const bad = makeEnv(() => envelope(502, "upstream_unavailable"));
    expect((await runTest(test("disconnected-agent"), bad.env)).status).toBe("passed");
    const live = makeEnv(() => json(statusBody()));
    expect((await runTest(test("disconnected-agent"), live.env)).status).toBe("failed");
  });

  it("classifies receiver rejections and a valid acceptance with its duplicate repeat", async () => {
    seen.clear();
    const { env } = makeEnv(agentHandler());
    expect((await runTest(test("receiver-rejects"), env)).status).toBe("passed");
    expect((await runTest(test("receiver-accepts"), env)).status).toBe("passed");
  });

  it("fails receiver-accepts when the repeat is not reported as a duplicate", async () => {
    const { env } = makeEnv((c) => {
      if (c.method === "GET") return json(statusBody());
      const b = JSON.parse(c.body ?? "{}") as Record<string, unknown>;
      return json({ receipt: { messageId: b["messageId"], receiptType: "hop", issuingNodeId: A, receiptTime: 1 }, duplicate: false });
    });
    const r = await runTest(test("receiver-accepts"), env);
    expect(r.status).toBe("failed");
    expect(r.actual).toContain("repeat POST: duplicate");
  });
});

describe("delivery observation", () => {
  const withRows = (states: StatusOutgoingRow[]): ReturnType<typeof makeEnv> => {
    let i = 0;
    return makeEnv(agentHandler(() => [states[Math.min(i++, states.length - 1)] as StatusOutgoingRow]));
  };

  it("passes only when a done row with a hop receipt is observed", async () => {
    const hop = { messageId: MSG, receiptType: "hop" };
    const { env } = withRows([row({}), row({ attemptCount: 1, state: "in_flight" }), row({ state: "done", attemptCount: 1, receipts: [hop] })]);
    const r = await runTest(test("delivery-retry"), env);
    expect(r.status).toBe("passed");
    expect(r.actual).toContain("Final delivery was not observed");
  });

  it("reports inconclusive, not success, when the row stays pending until the time limit", async () => {
    const { env } = withRows([row({ attemptCount: 2 })]);
    const r = await runTest(test("delivery-retry"), env);
    expect(r.status).toBe("inconclusive");
    expect(r.actual).toContain("attempted sending 2 time(s)");
    expect(r.output.some((l) => l.includes("attemptCount=2"))).toBe(true);
  });

  it("fails when the agent marks the row failed", async () => {
    const { env } = withRows([row({ state: "failed", attemptCount: 8 })]);
    expect((await runTest(test("delivery-retry"), env)).status).toBe("failed");
  });

  it("fails when done is reported without a hop receipt", async () => {
    const { env } = withRows([row({ state: "done" })]);
    expect((await runTest(test("delivery-retry"), env)).status).toBe("failed");
  });

  it("is inconclusive when the row never appears in /status", async () => {
    const { env } = makeEnv(agentHandler(() => []));
    expect((await runTest(test("delivery-retry"), env)).status).toBe("inconclusive");
  });

  it("stays within the polling bound", async () => {
    const { env, calls } = withRows([row({})]);
    await runTest(test("delivery-retry"), env);
    expect(calls.filter((c) => c.path === "/status").length).toBeLessThanOrEqual(1 + 1 + 5000 / 1000 + 1);
  });
});

describe("runAll, errors and report", () => {
  it("asks once, skips write tests when declined and still runs the rest", async () => {
    let asked = 0;
    const { env, calls } = makeEnv(agentHandler(), {
      confirm: async (req) => {
        asked += 1;
        expect(req.items.length).toBe(LAB_TESTS.filter((t) => t.writes).length);
        return false;
      },
    });
    const results = await runAll(env);
    expect(asked).toBe(1);
    const byId = new Map(results.map((r) => [r.id, r.status]));
    expect(byId.get("valid-message")).toBe("skipped");
    expect(byId.get("delivery-retry")).toBe("skipped");
    expect(byId.get("receiver-accepts")).toBe("skipped");
    expect(byId.get("invalid-request")).toBe("passed");
    expect(posts(calls).some((c) => c.path === "/messages" && c.contentType === "application/json" && c.body?.includes("testing-lab"))).toBe(false);
  });

  it("reports an unexpected exception as failed with its message", async () => {
    const boom: LabTest = { ...test("invalid-request"), run: async () => { throw new Error("kaboom"); } };
    const { env } = makeEnv(agentHandler());
    const r = await runTest(boom, env);
    expect(r.status).toBe("failed");
    expect(r.actual).toContain("kaboom");
  });

  it("builds a report from real results and lists unsupported scenarios", async () => {
    const { env } = makeEnv(agentHandler());
    const r = await runTest(test("invalid-request"), env);
    const report = buildReport(new Map([[r.id, r]]), env, 0);
    expect(report.results.map((x) => x.id)).toEqual(["invalid-request"]);
    expect(report.summary).toEqual({ passed: 1 });
    expect(report.notRun.filter((x) => x.status === "unsupported")).toHaveLength(UNSUPPORTED.length);
    expect(report.notRun.some((x) => x.id === "valid-message" && x.status === "not run")).toBe(true);
  });
});
