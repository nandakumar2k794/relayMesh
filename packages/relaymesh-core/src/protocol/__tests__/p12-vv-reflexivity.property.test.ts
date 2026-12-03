// Feature: protocol-identity-storage, Property 12: Comparator reflexivity
import { describe, it, expect } from "vitest";
import fc from "fast-check";
import { compareVersionVectors } from "../version-vector.js";
import { versionVectorArb } from "../../testing/arbitraries-protocol.js";

describe("Property 12: Comparator reflexivity", () => {
  it("compare(A, A) === 'equal'", () => {
    // **Validates: Requirements 2.6**
    fc.assert(
      fc.property(versionVectorArb, (a) => {
        expect(compareVersionVectors(a, a)).toBe("equal");
      }),
      { numRuns: 100 },
    );
  });
});
