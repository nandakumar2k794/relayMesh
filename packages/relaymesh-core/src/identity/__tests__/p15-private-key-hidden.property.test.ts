// Feature: protocol-identity-storage, Property 15: Private key never serializes
import { inspect } from "node:util";
import fc from "fast-check";
import sodium from "libsodium-wrappers";
import { beforeAll, describe, expect, it } from "vitest";
import { getIdentitySeed, identityFromSeed } from "../identity.js";

describe("Property 15: Private key never serializes", () => {
  beforeAll(async () => {
    await sodium.ready;
  });

  it("JSON.stringify, Object.keys and inspect never expose the private key or seed", async () => {
    await fc.assert(
      fc.asyncProperty(fc.uint8Array({ minLength: 32, maxLength: 32 }), async (seed) => {
        const identity = await identityFromSeed(seed);
        const storedSeed = await getIdentitySeed(identity);
        expect(storedSeed).toBeDefined();
        const privateKey = sodium.crypto_sign_seed_keypair(storedSeed as Uint8Array).privateKey;

        const buf = (b: Uint8Array): Buffer => Buffer.from(b);
        // Full private key (64 bytes) and the seed (32 bytes) in every common encoding.
        const secretEncodings = [privateKey, storedSeed as Uint8Array].flatMap((b) => [
          buf(b).toString("hex"),
          buf(b).toString("base64"),
          buf(b).toString("base64url"),
          JSON.stringify(Array.from(b)),
        ]);

        const json = JSON.stringify(identity);
        const keys = Object.keys(identity);
        const ownNames = Object.getOwnPropertyNames(identity);
        const inspected = inspect(identity, { showHidden: true, depth: 5 });

        for (const encoded of secretEncodings) {
          expect(json).not.toContain(encoded);
          expect(inspected).not.toContain(encoded);
          for (const key of [...keys, ...ownNames]) {
            expect(key).not.toBe(encoded);
          }
        }
        for (const key of [...keys, ...ownNames]) {
          expect(key.toLowerCase()).not.toMatch(/private|secret|seed/);
        }
        // Public data is still serialized.
        expect(JSON.parse(json)).toEqual({
          nodeId: identity.nodeId,
          publicKey: buf(identity.publicKey).toString("base64"),
        });
      }),
      { numRuns: 100 },
    );
  });
});
