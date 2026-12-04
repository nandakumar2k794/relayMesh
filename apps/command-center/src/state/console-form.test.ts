import { describe, expect, it } from "vitest";
import { buildRequest, defaultDestination, initialForm, rowLabel, type FormValues } from "./console-form.js";

const NODE = "ab".repeat(32);
const base = (over: Partial<FormValues> = {}): FormValues => ({ ...initialForm(NODE), ...over });

describe("console form", () => {
  it("builds a request omitting blank optional fields", () => {
    const r = buildRequest(base({ payloadText: '{"a":1}' }));
    expect(r).toEqual({ ok: true, request: { destinationNodeId: NODE, payload: { a: 1 }, priority: "NORMAL" } });
  });

  it("includes valid ttl and hop limit", () => {
    const r = buildRequest(base({ payloadText: "1", ttlMs: "5000", hopLimit: "3", priority: "CRITICAL" }));
    expect(r).toEqual({
      ok: true,
      request: { destinationNodeId: NODE, payload: 1, priority: "CRITICAL", ttlMs: 5000, hopLimit: 3 },
    });
  });

  it("reports every invalid field", () => {
    const r = buildRequest(base({ destinationNodeId: "xyz", payloadText: "{bad", ttlMs: "0", hopLimit: "1.5" }));
    expect(r.ok).toBe(false);
    if (!r.ok) expect(Object.keys(r.errors).sort()).toEqual(["destinationNodeId", "hopLimit", "payloadText", "ttlMs"]);
  });

  it("defaults destination to first neighbor", () => {
    expect(defaultDestination(null)).toBe("");
    const st = { neighbors: [{ nodeId: NODE, url: "u" }] } as never;
    expect(defaultDestination(st)).toBe(NODE);
  });

  it("labels done rows as hop receipt only when one exists", () => {
    const row = { messageId: "m", nextHopNodeId: NODE, attemptCount: 1, nextAttemptAt: 0, state: "done" as const };
    expect(rowLabel({ ...row, receipts: [{ messageId: "m", receiptType: "hop" }] }).text).toBe("Hop receipt (neighbor stored)");
    expect(rowLabel({ ...row, receipts: [] }).tone).toBe("warn");
    expect(rowLabel({ ...row, state: "pending", attemptCount: 0, receipts: [] }).text).toBe("Queued locally");
  });
});
