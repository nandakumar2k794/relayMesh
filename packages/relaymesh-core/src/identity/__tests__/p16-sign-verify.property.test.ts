// Feature: protocol-identity-storage, Property 16: Sign/verify round trip
import { describe, it, expect } from "vitest";
import fc from "fast-check";
import sodium from "libsodium-wrappers";
import { identityFromSeed } from "../identity.js";

describe("Property 16: Sign/verify round trip", () => {
  it("verify(sign(bytes), bytes, publicKey) is true for any identity and bytes", async () => {
    // **Validates: Requirements 3.7**
    await sodium.ready;
    await fc.assert(
      fc.asyncProperty(
        fc.uint8Array({ minLength: 32, maxLength: 32 }),
        fc.uint8Array({ minLength: 0, maxLength: 512 }),
        async (seed, bytes) => {
          const identity = await identityFromSeed(seed);
          const signature = identity.sign(bytes);
          expect(sodium.crypto_sign_verify_detached(signature, bytes, identity.publicKey)).toBe(true);
        },
      ),
      { numRuns: 100 },
    );
  });
});
