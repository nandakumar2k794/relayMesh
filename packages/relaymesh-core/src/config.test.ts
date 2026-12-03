import { readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

const here = dirname(fileURLToPath(import.meta.url));
const pkgDir = resolve(here, "..");
const repoRoot = resolve(pkgDir, "..", "..");

const readText = (path: string): string => readFileSync(path, "utf8");

interface PackageJson {
  dependencies?: Record<string, string>;
  devDependencies?: Record<string, string>;
}

const pkg = JSON.parse(readText(resolve(pkgDir, "package.json"))) as PackageJson;
const deps = pkg.dependencies ?? {};
const devDeps = pkg.devDependencies ?? {};

describe("workspace configuration", () => {
  it("pnpm-workspace.yaml allows better-sqlite3 and esbuild builds", () => {
    const yaml = readText(resolve(repoRoot, "pnpm-workspace.yaml"));
    expect(yaml).toMatch(/^\s*better-sqlite3:\s*true\s*$/m);
    expect(yaml).toMatch(/^\s*esbuild:\s*true\s*$/m);
  });

  it("declares required runtime dependencies", () => {
    for (const name of ["zod", "libsodium-wrappers", "better-sqlite3"]) {
      expect(deps, name).toHaveProperty(name);
    }
  });

  it("declares required dev dependencies", () => {
    for (const name of ["@types/libsodium-wrappers", "@types/better-sqlite3", "fast-check"]) {
      expect(devDeps, name).toHaveProperty(name);
    }
  });

  it("has no React or Fastify dependency", () => {
    const all = Object.keys({ ...deps, ...devDeps });
    const banned = all.filter((n) => /^(react|react-dom|fastify)$/.test(n) || n.startsWith("@fastify/"));
    expect(banned).toEqual([]);
  });

  it(".gitignore excludes keys/ and *.key.json", () => {
    const lines = readText(resolve(repoRoot, ".gitignore"))
      .split(/\r?\n/)
      .map((l) => l.trim());
    expect(lines).toContain("keys/");
    expect(lines).toContain("*.key.json");
  });
});
