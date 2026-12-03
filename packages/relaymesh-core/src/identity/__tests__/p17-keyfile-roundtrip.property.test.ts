// Feature: protocol-identity-storage, Property 17: Key file save/load round trip
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import fc from "fast-check";
import sodium from "libsodium-wrappers";
import { beforeAll, describe, expect, it } from "vitest";
import { identityFromSeed } from "../identity.js";
import { loadIdentity, saveIdentity } from "../key-file.js";

describe("Property 17: Key file save/load round trip", () => {
  beforeAll(async () => {
    await sodium.ready;
  });

  /** **Validates: Requirements 4.7** */
  it("saveIdentity then loadIdentity returns equal nodeId and publicKey", async () => {
    await fc.assert(
      fc.asyncProperty(fc.uint8Array({ minLength: 32, maxLength: 32 }), async (seed) => {
        const identity = await identityFromSeed(seed);
        const dir = await mkdtemp(join(tmpdir(), "relaymesh-p17-"));
        try {
          const path = join(dir, "node.key.json");
          const saved = await saveIdentity(identity, path);
          expect(saved.ok).toBe(true);
          const loaded = await loadIdentity(path);
          expect(loaded.ok).toBe(true);
          if (loaded.ok) {
            expect(loaded.value.nodeId).toBe(identity.nodeId);
            expect(Array.from(loaded.value.publicKey)).toEqual(Array.from(identity.publicKey));
          }
        } finally {
          await rm(dir, { recursive: true, force: true });
        }
      }),
      { numRuns: 25 },
    );
  });
});
