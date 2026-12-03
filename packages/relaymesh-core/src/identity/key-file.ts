import { randomBytes } from "node:crypto";
import { readFile, rename, stat, unlink, writeFile } from "node:fs/promises";
import { dirname, basename, join } from "node:path";
import sodium from "libsodium-wrappers";
import { getIdentitySeed, identityFromSeed, type NodeIdentity } from "./identity.js";

/** Errors returned (never thrown) by key-file operations. */
export type IdentityError =
  | { kind: "not_found"; path: string }
  | { kind: "invalid_key_file"; path: string; reason: string }
  | { kind: "key_mismatch"; path: string }
  | { kind: "io"; path: string; cause: string };

export type SaveIdentityError =
  | { kind: "already_exists"; path: string }
  | { kind: "io"; path: string; cause: string }
  | { kind: "invalid_key_file"; path: string; reason: string };

export type SaveIdentityResult = { ok: true } | { ok: false; error: SaveIdentityError };
export type LoadIdentityResult =
  | { ok: true; value: NodeIdentity }
  | { ok: false; error: IdentityError };

const KEY_BYTES = 32;
const BASE64_RE = /^[A-Za-z0-9+/]*={0,2}$/;

function errnoCode(err: unknown): string | undefined {
  if (typeof err === "object" && err !== null && "code" in err) {
    const code = (err as { code?: unknown }).code;
    return typeof code === "string" ? code : undefined;
  }
  return undefined;
}

/** Describe an fs error without including file contents or key material. */
function describeFsError(err: unknown): string {
  const code = errnoCode(err);
  const name = err instanceof Error ? err.name : "Error";
  return code !== undefined ? `${name} (${code})` : name;
}

function decodeBase64(value: unknown, field: string): Uint8Array | string {
  if (typeof value !== "string") return `${field} must be a string`;
  if (value.length % 4 !== 0 || !BASE64_RE.test(value)) return `${field} is not valid base64`;
  return Uint8Array.from(Buffer.from(value, "base64"));
}

/**
 * Save an identity's seed and public key to a JSON key file (mode 0o600 where
 * supported). Refuses to overwrite an existing file unless `overwrite` is true.
 * The write is atomic: a temp file in the same directory is renamed over the target.
 */
export async function saveIdentity(
  identity: NodeIdentity,
  keyFilePath: string,
  options: { overwrite?: boolean } = {},
): Promise<SaveIdentityResult> {
  await sodium.ready;

  if (options.overwrite !== true) {
    try {
      await stat(keyFilePath);
      return { ok: false, error: { kind: "already_exists", path: keyFilePath } };
    } catch (err) {
      if (errnoCode(err) !== "ENOENT") {
        return { ok: false, error: { kind: "io", path: keyFilePath, cause: describeFsError(err) } };
      }
    }
  }

  const seed = await getIdentitySeed(identity);
  if (seed === undefined) {
    return {
      ok: false,
      error: {
        kind: "invalid_key_file",
        path: keyFilePath,
        reason: "identity was not created by the identity module",
      },
    };
  }

  const contents = JSON.stringify({
    nodeId: identity.nodeId,
    publicKey: Buffer.from(identity.publicKey).toString("base64"),
    seed: Buffer.from(seed).toString("base64"),
  });
  const tempPath = join(
    dirname(keyFilePath),
    `.${basename(keyFilePath)}.${randomBytes(6).toString("hex")}.tmp`,
  );

  try {
    await writeFile(tempPath, contents, { encoding: "utf8", mode: 0o600, flag: "wx" });
    await rename(tempPath, keyFilePath);
    return { ok: true };
  } catch (err) {
    try {
      await unlink(tempPath);
    } catch (cleanupErr) {
      // Temp file may not exist if writeFile failed first; nothing else to clean up.
      if (errnoCode(cleanupErr) !== "ENOENT") {
        return {
          ok: false,
          error: { kind: "io", path: keyFilePath, cause: describeFsError(err) },
        };
      }
    }
    return { ok: false, error: { kind: "io", path: keyFilePath, cause: describeFsError(err) } };
  }
}

/** Load and verify an identity from a key file. */
export async function loadIdentity(keyFilePath: string): Promise<LoadIdentityResult> {
  await sodium.ready;

  let text: string;
  try {
    text = await readFile(keyFilePath, "utf8");
  } catch (err) {
    if (errnoCode(err) === "ENOENT") {
      return { ok: false, error: { kind: "not_found", path: keyFilePath } };
    }
    return { ok: false, error: { kind: "io", path: keyFilePath, cause: describeFsError(err) } };
  }

  const invalid = (reason: string): LoadIdentityResult => ({
    ok: false,
    error: { kind: "invalid_key_file", path: keyFilePath, reason },
  });

  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    return invalid("file is not valid JSON");
  }
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
    return invalid("file must contain a JSON object");
  }
  const record = parsed as Record<string, unknown>;
  for (const field of ["nodeId", "publicKey", "seed"] as const) {
    if (!(field in record)) return invalid(`missing field: ${field}`);
  }
  if (typeof record["nodeId"] !== "string") return invalid("nodeId must be a string");

  const seed = decodeBase64(record["seed"], "seed");
  if (typeof seed === "string") return invalid(seed);
  if (seed.length !== KEY_BYTES) return invalid(`seed must be ${KEY_BYTES} bytes`);

  const publicKey = decodeBase64(record["publicKey"], "publicKey");
  if (typeof publicKey === "string") return invalid(publicKey);
  if (publicKey.length !== KEY_BYTES) return invalid(`publicKey must be ${KEY_BYTES} bytes`);

  const identity = await identityFromSeed(seed);
  if (
    !Buffer.from(identity.publicKey).equals(Buffer.from(publicKey)) ||
    identity.nodeId !== record["nodeId"]
  ) {
    return { ok: false, error: { kind: "key_mismatch", path: keyFilePath } };
  }
  return { ok: true, value: identity };
}
