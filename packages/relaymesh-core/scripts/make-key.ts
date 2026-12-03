import { mkdir } from "node:fs/promises";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { generateIdentity } from "../src/identity/identity.js";
import { saveIdentity } from "../src/identity/key-file.js";

// scripts/ -> relaymesh-core/ -> packages/ -> repo root
const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), "..", "..", "..");
const keyPath = resolve(repoRoot, "keys", "test-node.key.json");

async function main(): Promise<number> {
  try {
    await mkdir(dirname(keyPath), { recursive: true });
  } catch (err) {
    const code = err instanceof Error ? err.message : String(err);
    console.error(`Could not create directory ${dirname(keyPath)}: ${code}`);
    return 1;
  }

  const identity = await generateIdentity();
  const result = await saveIdentity(identity, keyPath);
  if (!result.ok) {
    const e = result.error;
    if (e.kind === "already_exists") {
      console.error(
        `Refusing to overwrite existing key file: ${e.path}\n` +
          "Delete it manually if you really want a new identity.",
      );
    } else if (e.kind === "io") {
      console.error(`Failed to write key file ${e.path}: ${e.cause}`);
    } else {
      console.error(`Failed to write key file ${e.path}: ${e.reason}`);
    }
    return 1;
  }

  console.log(`Key file: ${keyPath}`);
  console.log(`nodeId:   ${identity.nodeId}`);
  return 0;
}

main().then(
  (code) => {
    process.exitCode = code;
  },
  (err: unknown) => {
    console.error(`make-key failed: ${err instanceof Error ? err.name : "unknown error"}`);
    process.exitCode = 1;
  },
);
