import { describe, expect, it } from "vitest";
import { validateBundle } from "@relaymesh/core";
import {
  buildBundle,
  DEFAULT_HOP_LIMIT,
  DEFAULT_TTL_MS,
  type BuildBundleResult,
} from "../message-builder.js";
import { createNeighborRegistry } from "../neighbor-registry.js";
import { fakeMessageId, fakeNodeId } from "./helpers/bundles.js";
import { createManualClock } from "./helpers/manual-clock.js";

const LOCAL = fakeNodeId(1);
const NEIGHBOR = fakeNodeId(2);
const STRANGER = fakeNodeId(3);
const neighbors = createNeighborRegistry([{ nodeId: NEIGHBOR, url: "http://127.0.0.1:9999" }]);
const clock = createManualClock();

function build(body: unknown, id: () => string = () => fakeMessageId(42)): BuildBundleResult {
  return buildBundle(LOCAL, neighbors, clock.now(), body, id);
}

function expectInvalid(result: BuildBundleResult, path: string): void {
  expect(result.ok).toBe(false);
  if (result.ok || result.code !== "invalid_request") throw new Error(`expected invalid_request, got ${JSON.stringify(result)}`);
  expect(result.issues.map((i) => i.path)).toContain(path);
}

describe("buildBundle: valid requests", () => {
  it("applies defaults and builds a full DATA Bundle", () => {
    const result = build({ destinationNodeId: NEIGHBOR, payload: { text: "help" } });
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.nextHopNodeId).toBe(NEIGHBOR);
    expect(result.bundle).toEqual({
      messageId: fakeMessageId(42),
      originNodeId: LOCAL,
      destinationNodeId: NEIGHBOR,
      priority: "NORMAL",
      createdAt: clock.now(),
      expiresAt: clock.now() + DEFAULT_TTL_MS,
      hopLimit: DEFAULT_HOP_LIMIT,
      hopCount: 0,
      payload: { text: "help" },
      kind: "DATA",
    });
    expect(validateBundle(result.bundle).ok).toBe(true);
    expect(result.bundle.ackFor).toBeUndefined();
    expect(result.bundle.signature).toBeUndefined();
  });

  it("uses explicit priority, ttlMs and hopLimit with the injected clock", () => {
    clock.set(5_000);
    const result = build({ destinationNodeId: NEIGHBOR, payload: "x", priority: "CRITICAL", ttlMs: 1, hopLimit: 1 });
    clock.set(1_700_000_000_000);
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.bundle).toMatchObject({ priority: "CRITICAL", createdAt: 5_000, expiresAt: 5_001, hopLimit: 1, hopCount: 0 });
  });

  it.each(["CRITICAL", "HIGH", "NORMAL", "LOW"] as const)("accepts priority %s", (priority) => {
    const result = build({ destinationNodeId: NEIGHBOR, payload: 1, priority });
    expect(result.ok && result.bundle.priority).toBe(priority);
  });

  it.each([null, false, 0, "", [], {}, [1, { a: null }], { nested: { deep: [true] } }])(
    "accepts JSON payload %j",
    (payload) => {
      const result = build({ destinationNodeId: NEIGHBOR, payload });
      expect(result.ok).toBe(true);
      if (result.ok) expect(result.bundle.payload).toEqual(payload);
    },
  );

  it("generates a distinct UUID per call by default", () => {
    const a = buildBundle(LOCAL, neighbors, 1, { destinationNodeId: NEIGHBOR, payload: 1 });
    const b = buildBundle(LOCAL, neighbors, 1, { destinationNodeId: NEIGHBOR, payload: 1 });
    expect(a.ok && b.ok).toBe(true);
    if (a.ok && b.ok) {
      expect(a.bundle.messageId).not.toBe(b.bundle.messageId);
      expect(validateBundle(a.bundle).ok).toBe(true);
    }
  });

  it("is deterministic for equal inputs and injected id", () => {
    const body = { destinationNodeId: NEIGHBOR, payload: { a: 1 }, ttlMs: 10 };
    expect(build(body)).toEqual(build(body));
  });

  it("does not mutate the input body", () => {
    const body = { destinationNodeId: NEIGHBOR, payload: { a: [1, 2] } };
    const snapshot = structuredClone(body);
    build(body);
    expect(body).toEqual(snapshot);
    const bad = { destinationNodeId: NEIGHBOR, payload: 1, extra: true };
    const badSnapshot = structuredClone(bad);
    build(bad);
    expect(bad).toEqual(badSnapshot);
  });
});

describe("buildBundle: invalid requests (invalid_request)", () => {
  it.each([null, undefined, 5, "text", [], [1]])("rejects non-object body %j", (body) => {
    expectInvalid(build(body), "");
  });

  it("rejects unknown fields, including protocol fields", () => {
    for (const key of ["kind", "messageId", "originNodeId", "hopCount", "ackFor", "signature", "extra", "__proto__"]) {
      const body = JSON.parse(`{"destinationNodeId":"${NEIGHBOR}","payload":1,"${key}":"x"}`) as unknown;
      expectInvalid(build(body), key);
    }
  });

  it("requires destinationNodeId and payload", () => {
    expectInvalid(build({ payload: 1 }), "destinationNodeId");
    expectInvalid(build({ destinationNodeId: NEIGHBOR }), "payload");
    expectInvalid(build({ destinationNodeId: NEIGHBOR, payload: undefined }), "payload");
  });

  it.each([
    ["NaN", Number.NaN],
    ["Infinity", Number.POSITIVE_INFINITY],
    ["function", () => 1],
    ["bigint", 10n],
    ["symbol", Symbol("s")],
    ["nested NaN", { a: [Number.NaN] }],
    ["nested undefined", { a: undefined }],
  ])("rejects non-JSON payload (%s) as invalid_request on payload", (_label, payload) => {
    expectInvalid(build({ destinationNodeId: NEIGHBOR, payload }), "payload");
  });

  it.each(["", "ABC", fakeNodeId(0xab).toUpperCase(), "00", 5, null])("rejects destinationNodeId %j", (destinationNodeId) => {
    expectInvalid(build({ destinationNodeId, payload: 1 }), "destinationNodeId");
  });

  it.each(["normal", "URGENT", "", 1, null])("rejects priority %j", (priority) => {
    expectInvalid(build({ destinationNodeId: NEIGHBOR, payload: 1, priority }), "priority");
  });

  it.each([0, -1, 1.5, NaN, Infinity, "10", null, true, Number.MAX_SAFE_INTEGER + 1, Number.MAX_SAFE_INTEGER])(
    "rejects ttlMs %j",
    (ttlMs) => {
      expectInvalid(build({ destinationNodeId: NEIGHBOR, payload: 1, ttlMs }), "ttlMs");
    },
  );

  it.each([0, -1, 1.5, NaN, "8", null, false])("rejects hopLimit %j", (hopLimit) => {
    expectInvalid(build({ destinationNodeId: NEIGHBOR, payload: 1, hopLimit }), "hopLimit");
  });

  it("accepts the boundaries hopLimit 1 and ttlMs 1", () => {
    expect(build({ destinationNodeId: NEIGHBOR, payload: 1, hopLimit: 1, ttlMs: 1 }).ok).toBe(true);
  });

  it("reports issues for several bad fields at once", () => {
    const result = build({ destinationNodeId: "bad", payload: 1, ttlMs: 0, hopLimit: 0, priority: "x", extra: 1 });
    expect(result.ok).toBe(false);
    if (result.ok || result.code !== "invalid_request") return;
    const paths = result.issues.map((i) => i.path);
    expect(paths).toEqual(expect.arrayContaining(["extra", "ttlMs", "hopLimit", "destinationNodeId", "priority"]));
  });

  it("never echoes payload content in issues", () => {
    const secret = "TOP-SECRET-PAYLOAD-xyz";
    const result = build({ destinationNodeId: "bad", payload: { secret }, ttlMs: -1 });
    expect(JSON.stringify(result)).not.toContain(secret);
    const result2 = build({ destinationNodeId: NEIGHBOR, payload: { secret }, bogus: 1 });
    expect(JSON.stringify(result2)).not.toContain(secret);
  });
});

describe("buildBundle: neighbor check", () => {
  it("returns no_direct_neighbor for a shape-valid non-neighbor destination", () => {
    expect(build({ destinationNodeId: STRANGER, payload: 1 })).toEqual({ ok: false, code: "no_direct_neighbor" });
  });

  it("returns no_direct_neighbor when the destination is the local node", () => {
    expect(build({ destinationNodeId: LOCAL, payload: 1 })).toEqual({ ok: false, code: "no_direct_neighbor" });
  });

  it("reports invalid_request before no_direct_neighbor", () => {
    expectInvalid(build({ destinationNodeId: STRANGER, payload: 1, ttlMs: 0 }), "ttlMs");
    expectInvalid(build({ destinationNodeId: STRANGER, payload: 1, extra: 1 }), "extra");
  });
});
