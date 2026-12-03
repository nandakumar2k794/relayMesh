// Feature: protocol-identity-storage, Property 11: Comparator antisymmetry
import { describe, it, expect } from "vitest";
import fc from "fast-check";
import { compareVersionVectors } from "../version-vector.js";
import { versionVectorArb } from "../../testing/arbitraries-protocol.js";

describe("Property 11: Comparator antisymmetry", () => {
  it("compare(A, B) === 'before' iff compare(B, A) === 'after'", () => {
    // **Validates: Requirements 2.5**
    fc.assert(
      fc.property(versionVectorArb, versionVectorArb, (a, b) => {
        const ab = compareVersionVectors(a, b);
        const ba = compareVersionVectors(b, a);
        expect(ab === "before").toBe(ba === "after");
      }),
      { numRuns: 100 },
    );
  });
});
