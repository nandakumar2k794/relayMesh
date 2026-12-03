import { describe, expect, it } from "vitest";
import { validateBundle, validateNodeId, type ValidationIssue } from "../validator";

const ORIGIN = "a".repeat(64);
const DEST = "b".repeat(64);
const MSG_ID = "123e4567-e89b-42d3-a456-426614174000";
const OTHER_ID = "223e4567-e89b-42d3-a456-426614174001";

function dataBundle(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    messageId: MSG_ID,
    originNodeId: ORIGIN,
    destinationNodeId: DEST,
    priority: "NORMAL",
    createdAt: 1000,
    expiresAt: 2000,
    hopLimit: 5,
    hopCount: 0,
    payload: { text: "help", nested: [1, null, true] },
    kind: "DATA",
    ...overrides,
  };
}

function issuesOf(input: unknown): ValidationIssue[] {
  const result = validateBundle(input);
  if (result.ok) {
    throw new Error("expected validation failure");
  }
  return result.error.issues;
}

describe("validateBundle: valid bundles", () => {
  it.each(["CRITICAL", "HIGH", "NORMAL", "LOW"])("accepts a DATA bundle with priority %s", (priority) => {
    const result = validateBundle(dataBundle({ priority }));
    expect(result.ok).toBe(true);
    if (result.ok) {
      expect(result.value.priority).toBe(priority);
      expect(result.value.kind).toBe("DATA");
    }
  });

  it.each(["CRITICAL", "HIGH", "NORMAL", "LOW"])("accepts an ACK bundle with priority %s", (priority) => {
    const result = validateBundle(dataBundle({ priority, kind: "ACK", ackFor: OTHER_ID }));
    expect(result.ok).toBe(true);
    if (result.ok) {
      expect(result.value.kind).toBe("ACK");
      expect(result.value.ackFor).toBe(OTHER_ID);
    }
  });

  it("defaults kind to DATA when omitted", () => {
    const input = dataBundle();
    delete input.kind;
    const result = validateBundle(input);
    expect(result.ok).toBe(true);
    if (result.ok) {
      expect(result.value.kind).toBe("DATA");
    }
  });

  it("accepts hopCount equal to hopLimit", () => {
    expect(validateBundle(dataBundle({ hopCount: 5, hopLimit: 5 })).ok).toBe(true);
  });
});

describe("validateBundle: invalid bundles", () => {
  it("rejects an expired bundle (expiresAt <= createdAt) at expiresAt", () => {
    const issues = issuesOf(dataBundle({ createdAt: 2000, expiresAt: 1000 }));
    expect(issues.map((i) => i.path)).toContain("expiresAt");
    expect(issuesOf(dataBundle({ createdAt: 1000, expiresAt: 1000 })).map((i) => i.path)).toContain("expiresAt");
  });

  it("rejects hopCount above hopLimit at hopCount", () => {
    const issues = issuesOf(dataBundle({ hopCount: 6, hopLimit: 5 }));
    expect(issues.map((i) => i.path)).toEqual(["hopCount"]);
  });

  it("rejects an unknown field and names it", () => {
    const issues = issuesOf(dataBundle({ extra: 1 }));
    expect(issues.map((i) => i.path)).toEqual(["extra"]);
    expect(issues[0]?.message).toContain("extra");
  });

  it("reports one issue per unknown field, each with its own path", () => {
    const issues = issuesOf(dataBundle({ extra: 1, other: 2 }));
    expect(issues.map((i) => i.path).sort()).toEqual(["extra", "other"]);
  });

  it.each([
    ["uppercase hex", "A".repeat(64)],
    ["too short", "a".repeat(63)],
    ["non-hex", "g".repeat(64)],
    ["not a string", 42],
  ])("rejects malformed originNodeId (%s)", (_label, bad) => {
    expect(issuesOf(dataBundle({ originNodeId: bad })).map((i) => i.path)).toEqual(["originNodeId"]);
  });

  it("rejects malformed destinationNodeId at destinationNodeId", () => {
    expect(issuesOf(dataBundle({ destinationNodeId: "xyz" })).map((i) => i.path)).toEqual(["destinationNodeId"]);
  });

  it("rejects an ACK without ackFor at ackFor", () => {
    expect(issuesOf(dataBundle({ kind: "ACK" })).map((i) => i.path)).toEqual(["ackFor"]);
  });

  it("rejects a DATA bundle with ackFor at ackFor", () => {
    expect(issuesOf(dataBundle({ kind: "DATA", ackFor: OTHER_ID })).map((i) => i.path)).toEqual(["ackFor"]);
    const noKind = dataBundle({ ackFor: OTHER_ID });
    delete noKind.kind;
    expect(issuesOf(noKind).map((i) => i.path)).toEqual(["ackFor"]);
  });

  it.each([
    ["undefined", undefined],
    ["function", () => 1],
    ["NaN", Number.NaN],
    ["Infinity", Number.POSITIVE_INFINITY],
    ["bigint", BigInt(1)],
    ["nested undefined", { a: undefined }],
    ["nested NaN", { a: [1, Number.NaN] }],
  ])("rejects a non-JSON payload (%s)", (_label, payload) => {
    const issues = issuesOf(dataBundle({ payload }));
    expect(issues.length).toBeGreaterThan(0);
    expect(issues.every((i) => i.path === "payload" || i.path.startsWith("payload."))).toBe(true);
  });

  it("lists every failing field path when several fields are invalid", () => {
    const issues = issuesOf(
      dataBundle({ originNodeId: "bad", priority: "URGENT", hopCount: 9, hopLimit: 1, createdAt: 5, expiresAt: 5 }),
    );
    const paths = issues.map((i) => i.path);
    expect(paths).toContain("originNodeId");
    expect(paths).toContain("priority");
  });

  it("reports cross-field issues together when base fields are valid", () => {
    const issues = issuesOf(dataBundle({ createdAt: 5, expiresAt: 5, hopCount: 9, hopLimit: 1, kind: "ACK" }));
    expect(issues.map((i) => i.path).sort()).toEqual(["ackFor", "expiresAt", "hopCount"]);
  });

  it.each([null, undefined, 42, "text", []])("rejects a non-object input (%j) without throwing", (input) => {
    expect(validateBundle(input).ok).toBe(false);
  });
});

describe("validateNodeId", () => {
  it("accepts 64 lowercase hex characters", () => {
    expect(validateNodeId(ORIGIN).ok).toBe(true);
  });

  it("rejects malformed ids", () => {
    expect(validateNodeId("ABC").ok).toBe(false);
    expect(validateNodeId(undefined).ok).toBe(false);
  });
});
