import { describe, expect, it } from "vitest";
import { createClient } from "./client.js";
import { ApiError } from "./types.js";

const status = {
  nodeId: "a",
  neighbors: [{ nodeId: "b", url: "http://b" }],
  queues: { outgoing: { pending: 0, in_flight: 0, done: 0, failed: 0, rows: [] }, incoming: { pending: 0 } },
};
const json = (body: unknown, code = 200): Response =>
  new Response(JSON.stringify(body), { status: code, headers: { "content-type": "application/json" } });

async function failure(p: Promise<unknown>): Promise<ApiError> {
  try {
    await p;
  } catch (e) {
    return e as ApiError;
  }
  throw new Error("expected failure");
}

describe("api client", () => {
  it("returns a valid status", async () => {
    const c = createClient({ fetchImpl: async () => json(status) });
    expect((await c.getStatus("a")).nodeId).toBe("a");
  });

  it("classifies envelope errors", async () => {
    const env = { error: { code: "no_direct_neighbor", message: "x", retryable: false } };
    const c = createClient({ fetchImpl: async () => json(env, 422) });
    const e = await failure(c.createMessage("a", { destinationNodeId: "z", payload: 1 }));
    expect([e.kind, e.code, e.status, e.retryable]).toEqual(["http", "no_direct_neighbor", 422, false]);
  });

  it("classifies shape, network and timeout errors", async () => {
    expect((await failure(createClient({ fetchImpl: async () => json({ x: 1 }) }).getStatus("a"))).kind).toBe("shape");
    const net = createClient({
      fetchImpl: async () => {
        throw new TypeError("fail");
      },
    });
    expect((await failure(net.getStatus("a"))).kind).toBe("network");
    const slow = createClient({
      timeoutMs: 20,
      fetchImpl: (_u, init) =>
        new Promise((_r, rej) => init?.signal?.addEventListener("abort", () => rej(new Error("aborted")))),
    });
    expect((await failure(slow.getStatus("b"))).kind).toBe("timeout");
  });
});
