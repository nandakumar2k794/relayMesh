import { mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { generateIdentity } from "../identity.js";
import { loadIdentity, saveIdentity } from "../key-file.js";

let dir: string;
let keyPath: string;

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), "relaymesh-identity-"));
  keyPath = join(dir, "node.key.json");
});

afterEach(async () => {
  await rm(dir, { recursive: true, force: true });
});

const b64 = (n: number, fill = 1): string => Buffer.alloc(n, fill).toString("base64");

async function writeKeyFile(fields: Record<string, unknown>): Promise<void> {
  await writeFile(keyPath, JSON.stringify(fields), "utf8");
}

describe("saveIdentity", () => {
  it("stores a 32-byte seed and no 64-byte secret key", async () => {
    const id = await generateIdentity();
    expect((await saveIdentity(id, keyPath)).ok).toBe(true);

    const parsed = JSON.parse(await readFile(keyPath, "utf8")) as Record<string, string>;
    expect(Buffer.from(parsed["seed"] as string, "base64")).toHaveLength(32);
    expect(Buffer.from(parsed["publicKey"] as string, "base64")).toHaveLength(32);
    for (const value of Object.values(parsed)) {
      expect(Buffer.from(value, "base64").length).not.toBe(64);
    }
    expect(Object.keys(parsed).sort()).toEqual(["nodeId", "publicKey", "seed"]);
  });

  it("round-trips through loadIdentity", async () => {
    const id = await generateIdentity();
    await saveIdentity(id, keyPath);
    const loaded = await loadIdentity(keyPath);
    expect(loaded.ok).toBe(true);
    if (loaded.ok) {
      expect(loaded.value.nodeId).toBe(id.nodeId);
      expect(Buffer.from(loaded.value.publicKey).equals(Buffer.from(id.publicKey))).toBe(true);
    }
  });
});

describe("loadIdentity errors", () => {
  it("returns not_found for a missing file and creates nothing", async () => {
    const result = await loadIdentity(keyPath);
    expect(result).toEqual({ ok: false, error: { kind: "not_found", path: keyPath } });
    expect(await readdir(dir)).toEqual([]);
  });

  it("returns invalid_key_file for malformed JSON", async () => {
    await writeFile(keyPath, "{not json", "utf8");
    const result = await loadIdentity(keyPath);
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.error.kind).toBe("invalid_key_file");
  });

  it.each([31, 33])("returns invalid_key_file for a %i-byte seed", async (len) => {
    const id = await generateIdentity();
    await writeKeyFile({ nodeId: id.nodeId, publicKey: b64(32), seed: b64(len) });
    const result = await loadIdentity(keyPath);
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.error.kind).toBe("invalid_key_file");
  });

  it.each([31, 33, 64])("returns invalid_key_file for a %i-byte public key", async (len) => {
    const id = await generateIdentity();
    await saveIdentity(id, keyPath);
    const parsed = JSON.parse(await readFile(keyPath, "utf8")) as Record<string, string>;
    await writeKeyFile({ ...parsed, publicKey: b64(len) });
    const result = await loadIdentity(keyPath);
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.error.kind).toBe("invalid_key_file");
  });

  it("returns key_mismatch when the seed does not match the public key", async () => {
    const a = await generateIdentity();
    const b = await generateIdentity();
    const aPath = join(dir, "a.json");
    const bPath = join(dir, "b.json");
    await saveIdentity(a, aPath);
    await saveIdentity(b, bPath);
    const aFile = JSON.parse(await readFile(aPath, "utf8")) as Record<string, string>;
    const bFile = JSON.parse(await readFile(bPath, "utf8")) as Record<string, string>;
    await writeKeyFile({ ...aFile, seed: bFile["seed"] });
    const result = await loadIdentity(keyPath);
    expect(result).toEqual({ ok: false, error: { kind: "key_mismatch", path: keyPath } });
  });

  it("returns key_mismatch when the stored nodeId differs from the one derived from the key", async () => {
    const id = await generateIdentity();
    const srcPath = join(dir, "src.json");
    await saveIdentity(id, srcPath);
    const file = JSON.parse(await readFile(srcPath, "utf8")) as Record<string, string>;
    await writeKeyFile({ ...file, nodeId: "0".repeat(64) });
    const result = await loadIdentity(keyPath);
    expect(result).toEqual({ ok: false, error: { kind: "key_mismatch", path: keyPath } });
  });
});
