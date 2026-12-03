import { readdirSync, readFileSync } from "node:fs";
import { dirname, join, relative, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import * as api from "../index.js";

const srcDir = resolve(dirname(fileURLToPath(import.meta.url)), "..");

function listTsFiles(dir: string): string[] {
  const out: string[] = [];
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = join(dir, entry.name);
    if (entry.isDirectory()) out.push(...listTsFiles(full));
    else if (/\.tsx?$/.test(entry.name)) out.push(full);
  }
  return out;
}

/** True when the source has an import/require/dynamic import of `pkg` or a subpath of it. */
function importsPackage(source: string, pkg: string): boolean {
  const escaped = pkg.replace(/[.*+?^${}()|[\]\\/-]/g, "\\$&");
  const spec = `["']${escaped}(?:/[^"']*)?["']`;
  const patterns = [
    new RegExp(`\\bfrom\\s*${spec}`),
    new RegExp(`\\bimport\\s*${spec}`),
    new RegExp(`\\bimport\\s*\\(\\s*${spec}`),
    new RegExp(`\\brequire\\s*\\(\\s*${spec}`),
  ];
  return patterns.some((p) => p.test(source));
}

describe("public entry point", () => {
  it("exposes schemas", () => {
    for (const name of [
      "PrioritySchema",
      "NodeIdSchema",
      "MessageIdSchema",
      "VersionVectorSchema",
      "JsonValueSchema",
      "BundleKindSchema",
      "BundleSchema",
      "DeliveryReceiptSchema",
      "NeighborRecordSchema",
      "ApplicationEventSchema",
      "ForwardingHistoryEntrySchema",
    ]) {
      expect(api, name).toHaveProperty(name);
    }
  });

  it("exposes validators, printing helpers, and the version vector comparator", () => {
    for (const name of [
      "validateBundle",
      "validateNodeId",
      "validateDeliveryReceipt",
      "validateNeighborRecord",
      "validateApplicationEvent",
      "validateVersionVector",
      "canonicalJson",
      "printBundle",
      "signableBytes",
      "compareVersionVectors",
      "incrementVersionVector",
    ]) {
      expect(typeof (api as Record<string, unknown>)[name], name).toBe("function");
    }
  });

  it("exposes identity and storage functions", () => {
    for (const name of ["generateIdentity", "saveIdentity", "loadIdentity", "openStorage"]) {
      expect(typeof (api as Record<string, unknown>)[name], name).toBe("function");
    }
  });

  it("does not expose identityFromSeed or getIdentitySeed", () => {
    expect(api).not.toHaveProperty("identityFromSeed");
    expect(api).not.toHaveProperty("getIdentitySeed");
  });
});

describe("module boundaries", () => {
  const files = listTsFiles(srcDir);
  const storageDir = join(srcDir, "storage") + sep;

  it("scans a non-trivial set of source files", () => {
    expect(files.length).toBeGreaterThan(10);
  });

  it("imports better-sqlite3 only under src/storage/", () => {
    const offenders = files
      .filter((f) => !f.startsWith(storageDir))
      .filter((f) => importsPackage(readFileSync(f, "utf8"), "better-sqlite3"))
      .map((f) => relative(srcDir, f));
    expect(offenders).toEqual([]);
  });

  it("imports better-sqlite3 somewhere under src/storage/ (scan sanity check)", () => {
    const users = files
      .filter((f) => f.startsWith(storageDir))
      .filter((f) => importsPackage(readFileSync(f, "utf8"), "better-sqlite3"));
    expect(users.length).toBeGreaterThan(0);
  });

  it("imports neither react nor fastify anywhere under src/", () => {
    const offenders = files
      .filter((f) => {
        const text = readFileSync(f, "utf8");
        return importsPackage(text, "react") || importsPackage(text, "fastify");
      })
      .map((f) => relative(srcDir, f));
    expect(offenders).toEqual([]);
  });
});
