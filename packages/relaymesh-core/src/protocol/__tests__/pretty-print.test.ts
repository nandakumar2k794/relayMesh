import { describe, expect, it } from "vitest";
import { canonicalJson, printBundle, signableBytes } from "../pretty-print.js";
import type { Bundle, JsonValue } from "../schemas.js";

const ORIGIN = "a".repeat(64);
const DEST = "b".repeat(64);
const MESSAGE_ID = "123e4567-e89b-42d3-a456-426614174000";

function makeBundle(overrides: Partial<Bundle> = {}): Bundle {
  return {
    messageId: MESSAGE_ID,
    originNodeId: ORIGIN,
    destinationNodeId: DEST,
    priority: "HIGH",
    createdAt: 1000,
    expiresAt: 2000,
    hopLimit: 5,
    hopCount: 2,
    payload: { z: 1, a: { y: [3, { b: 2, a: 1 }], x: null }, s: "hi" },
    kind: "DATA",
    signature: "c2ln",
    ...overrides,
  };
}

describe("canonicalJson", () => {
  it("sorts keys at every depth and keeps array order", () => {
    const value: JsonValue = { z: 1, a: { y: [3, { b: 2, a: 1 }], x: null }, s: "hi" };
    expect(canonicalJson(value)).toBe('{"a":{"x":null,"y":[3,{"a":1,"b":2}]},"s":"hi","z":1}');
  });
});

describe("printBundle", () => {
  it("prints the exact canonical string for a bundle with a nested payload", () => {
    expect(printBundle(makeBundle())).toBe(
      '{"createdAt":1000,' +
        `"destinationNodeId":"${DEST}",` +
        '"expiresAt":2000,' +
        '"hopCount":2,' +
        '"hopLimit":5,' +
        '"kind":"DATA",' +
        `"messageId":"${MESSAGE_ID}",` +
        `"originNodeId":"${ORIGIN}",` +
        '"payload":{"a":{"x":null,"y":[3,{"a":1,"b":2}]},"s":"hi","z":1},' +
        '"priority":"HIGH",' +
        '"signature":"c2ln"}',
    );
  });

  it("omits absent optional fields", () => {
    const { signature: _signature, ...unsigned } = makeBundle();
    expect(printBundle(unsigned)).not.toContain("signature");
    expect(printBundle(unsigned)).not.toContain("ackFor");
  });
});

describe("signableBytes", () => {
  it("excludes signature and hopCount and is UTF-8 canonical JSON of the rest", () => {
    const text = new TextDecoder().decode(signableBytes(makeBundle()));
    expect(text).toBe(
      '{"createdAt":1000,' +
        `"destinationNodeId":"${DEST}",` +
        '"expiresAt":2000,' +
        '"hopLimit":5,' +
        '"kind":"DATA",' +
        `"messageId":"${MESSAGE_ID}",` +
        `"originNodeId":"${ORIGIN}",` +
        '"payload":{"a":{"x":null,"y":[3,{"a":1,"b":2}]},"s":"hi","z":1},' +
        '"priority":"HIGH"}',
    );
  });

  it("is unchanged by different signature and hopCount values", () => {
    const a = signableBytes(makeBundle({ hopCount: 0, signature: "AAAA" }));
    const b = signableBytes(makeBundle({ hopCount: 5, signature: undefined }));
    expect(Array.from(a)).toEqual(Array.from(b));
  });

  it("changes when a covered field changes", () => {
    const a = signableBytes(makeBundle());
    const b = signableBytes(makeBundle({ priority: "LOW" }));
    expect(Array.from(a)).not.toEqual(Array.from(b));
  });
});
