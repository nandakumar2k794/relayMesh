// Feature: protocol-identity-storage, Property 6: Bundle JSON round trip
import { describe, expect, it } from "vitest";
import fc from "fast-check";
import { validateBundle } from "../validator";
import { bundleArb } from "../../testing/arbitraries-protocol";

describe("Property 6: Bundle JSON round trip", () => {
  it("JSON.parse(JSON.stringify(bundle)) re-validates to a deep-equal Bundle", () => {
    // **Validates: Requirements 1.10**
    fc.assert(
      fc.property(bundleArb, (bundle) => {
        const result = validateBundle(JSON.parse(JSON.stringify(bundle)));
        expect(result.ok).toBe(true);
        if (result.ok) {
          expect(result.value).toEqual(bundle);
        }
      }),
      { numRuns: 100 },
    );
  });
});
