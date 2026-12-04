import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { generateIdentity, saveIdentity, type NodeIdentity } from "@relaymesh/core";

/** A real temporary directory. Call `cleanup` (idempotent) when the test is done. */
export interface TempDir {
  readonly path: string;
  /** Join path segments under the temp directory. */
  file(...segments: string[]): string;
  cleanup(): Promise<void>;
}

/** Create a fresh temp directory on the real file system. */
export async function createTempDir(prefix = "relay-agent-test-"): Promise<TempDir> {
  const path = await mkdtemp(join(tmpdir(), prefix));
  return {
    path,
    file: (...segments: string[]) => join(path, ...segments),
    cleanup: () => rm(path, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }),
  };
}

export interface TempIdentity {
  readonly identity: NodeIdentity;
  readonly keyFilePath: string;
}

/**
 * Generate an identity and save it as a key file inside `dir`.
 * Throws if the key file cannot be written (a test setup failure).
 */
export async function createTempIdentity(dir: TempDir, fileName = "node.key.json"): Promise<TempIdentity> {
  const identity = await generateIdentity();
  const keyFilePath = dir.file(fileName);
  const saved = await saveIdentity(identity, keyFilePath);
  if (!saved.ok) {
    throw new Error(`createTempIdentity failed: ${saved.error.kind}`);
  }
  return { identity, keyFilePath };
}
