// Feature: protocol-identity-storage, Property 23: Duplicate bundle storage is idempotent
import fc from "fast-check";
import { describe, expect, it } from "vitest";
import { bundleArb, jsonValueArb, nodeIdArb } from "../../testing/arbitraries-protocol.js";
import { openStorage } from "../storage.js";

describe("Property 23: Duplicate bundle storage is idempotent", () => {
  it("**Validates: Requirements 6.6** second storeBundle with same messageId is duplicate and keeps first bundle", () => {
    fc.assert(
      fc.property(nodeIdArb, bundleArb, jsonValueArb, (localNodeId, first, otherPayload) => {
        const opened = openStorage({ path: ":memory:", localNodeId });
        if (!opened.ok) throw new Error(`openStorage failed: ${JSON.stringify(opened.error)}`);
        const storage = opened.value;
        try {
          const second = { ...first, payload: { different: otherPayload, marker: "second" } };

          const r1 = storage.storeBundle(first);
          expect(r1).toEqual({ ok: true, value: { duplicate: false } });

          const r2 = storage.storeBundle(second);
          expect(r2).toEqual({ ok: true, value: { duplicate: true } });

          const stored = storage.getBundle(first.messageId);
          expect(stored.ok).toBe(true);
          if (stored.ok) expect(stored.value).toEqual(first);
        } finally {
          storage.close();
        }
      }),
      { numRuns: 25 },
    );
  });
});
