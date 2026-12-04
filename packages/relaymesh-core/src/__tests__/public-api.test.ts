import fc from "fast-check";
import { mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, relative, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import * as api from "../index.js";
import { bundleArb } from "../testing/arbitraries-protocol.js";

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

  it("has exactly the expected runtime export names (listOutgoing added no new export)", () => {
    expect(Object.keys(api).sort()).toEqual(
      [
        "ApplicationEventSchema",
        "BundleKindSchema",
        "BundleSchema",
        "CORE_PACKAGE_NAME",
        "DeliveryReceiptSchema",
        "ForwardingHistoryEntrySchema",
        "JsonValueSchema",
        "MessageIdSchema",
        "NeighborRecordSchema",
        "NodeIdSchema",
        "PrioritySchema",
        "VersionVectorSchema",
        "canonicalJson",
        "compareVersionVectors",
        "generateIdentity",
        "incrementVersionVector",
        "loadIdentity",
        "openStorage",
        "printBundle",
        "saveIdentity",
        "signableBytes",
        "validateApplicationEvent",
        "validateBundle",
        "validateDeliveryReceipt",
        "validateNeighborRecord",
        "validateNodeId",
        "validateVersionVector",
      ].sort(),
    );
  });
});

describe("Storage.listOutgoing via the public entry point", () => {
  let dir: string;
  let storage: api.Storage | undefined;

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "relaymesh-public-api-"));
  });

  afterEach(() => {
    storage?.close();
    storage = undefined;
    rmSync(dir, { recursive: true, force: true });
  });

  it("is a function on a file-backed Storage and returns ok with the enqueued row", () => {
    const opened = api.openStorage({
      path: join(dir, "node.sqlite"),
      localNodeId: "a".repeat(64),
    });
    if (!opened.ok) throw new Error(`openStorage failed: ${JSON.stringify(opened.error)}`);
    storage = opened.value;
    expect(typeof storage.listOutgoing).toBe("function");

    const empty = storage.listOutgoing();
    expect(empty).toEqual({ ok: true, value: [] });

    const bundle = fc.sample(bundleArb, { seed: 7, numRuns: 1 })[0] as api.Bundle;
    const hop = "b".repeat(64);
    expect(storage.enqueueOutgoing(bundle, hop)).toEqual({ ok: true, value: { duplicate: false } });

    const listed = storage.listOutgoing();
    expect(listed.ok).toBe(true);
    if (listed.ok) {
      expect(listed.value).toHaveLength(1);
      expect(listed.value[0]?.messageId).toBe(bundle.messageId);
      expect(listed.value[0]?.nextHopNodeId).toBe(hop);
      expect(listed.value[0]?.state).toBe("pending");
    }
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
