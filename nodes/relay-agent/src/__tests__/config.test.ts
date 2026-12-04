import { describe, expect, it } from "vitest";
import { CONFIG_DEFAULTS, parseConfig, validateTuning, type ConfigError } from "../config.js";
import { toEnvelope } from "../errors.js";
import { createNeighborRegistry } from "../neighbor-registry.js";

const A = "a".repeat(64);
const B = "b".repeat(64);
const base = ["--port", "4001", "--db", "a.db", "--key", "a.key.json"];

function errorsOf(argv: string[], env: Record<string, string | undefined> = {}): ConfigError[] {
  const r = parseConfig(argv, env);
  if (r.ok) throw new Error("expected failure");
  return r.errors;
}

describe("parseConfig", () => {
  it("applies defaults and ignores non-flag tokens such as node and script", () => {
    const r = parseConfig(["node", "index.ts", ...base], {});
    expect(r).toEqual({
      ok: true,
      value: { port: 4001, dbPath: "a.db", keyFilePath: "a.key.json", neighbors: [], ...CONFIG_DEFAULTS },
    });
    expect(CONFIG_DEFAULTS).toEqual({
      sendTimeoutMs: 5000,
      pollIntervalMs: 1000,
      backoffBaseMs: 1000,
      backoffMaxMs: 60000,
      maxAttempts: 8,
      shutdownTimeoutMs: 5000,
    });
  });

  it("reads everything from env when no CLI is given", () => {
    const r = parseConfig([], {
      RELAY_PORT: "5000",
      RELAY_DB_PATH: "e.db",
      RELAY_KEY_FILE: "e.key",
      RELAY_NEIGHBORS: `${A}=http://localhost:1, ${B}=https://h:2/x`,
    });
    expect(r.ok && r.value.neighbors).toEqual([
      { nodeId: A, url: "http://localhost:1" },
      { nodeId: B, url: "https://h:2/x" },
    ]);
    expect(r.ok && r.value.port).toBe(5000);
  });

  it("CLI wins over env per field, including neighbors", () => {
    const r = parseConfig([...base, `--neighbor=${B}=http://cli:1`], {
      RELAY_PORT: "5000",
      RELAY_DB_PATH: "e.db",
      RELAY_KEY_FILE: "e.key",
      RELAY_NEIGHBORS: `${A}=http://env:1`,
    });
    expect(r.ok && r.value).toMatchObject({
      port: 4001,
      dbPath: "a.db",
      keyFilePath: "a.key.json",
      neighbors: [{ nodeId: B, url: "http://cli:1" }],
    });
  });

  it("supports repeatable --neighbor", () => {
    const r = parseConfig([...base, "--neighbor", `${A}=http://a:1`, "--neighbor", `${B}=http://b:1`], {});
    expect(r.ok && r.value.neighbors.map((n) => n.nodeId)).toEqual([A, B]);
  });

  it("reports missing port, dbPath and keyFilePath together", () => {
    expect(errorsOf([]).map((e) => e.field)).toEqual(["port", "dbPath", "keyFilePath"]);
  });

  it.each(["0", "65536", "abc", "12.5", "-1"])("rejects port %s", (port) => {
    expect(errorsOf(["--port", port, "--db", "d", "--key", "k"]).map((e) => e.field)).toEqual(["port"]);
  });

  it("rejects invalid neighbor nodeId, non-http URL, malformed entry and duplicates", () => {
    expect(errorsOf([...base, "--neighbor", "XYZ=http://h:1"])[0]?.field).toBe("neighbors");
    expect(errorsOf([...base, "--neighbor", `${A}=ftp://h:1`])[0]?.message).toContain("http");
    expect(errorsOf([...base, "--neighbor", `${A}=not a url`])[0]?.field).toBe("neighbors");
    expect(errorsOf([...base, "--neighbor", A])[0]?.field).toBe("neighbors");
    expect(errorsOf([...base, "--neighbor", `${A}=http://h:1`, "--neighbor", `${A}=http://h:2`])[0]?.field).toBe("neighbors");
  });

  it("rejects unknown options and flags without values", () => {
    expect(errorsOf([...base, "--bogus", "1"])[0]?.field).toBe("argv");
    expect(errorsOf(["--port"]).some((e) => e.field === "port" && e.message.includes("requires"))).toBe(true);
  });

  it("does not read process.env, the file system, or exit", () => {
    const before = process.env.RELAY_PORT;
    process.env.RELAY_PORT = "9";
    try {
      expect(parseConfig(base, {}).ok).toBe(true);
    } finally {
      if (before === undefined) delete process.env.RELAY_PORT;
      else process.env.RELAY_PORT = before;
    }
  });

  it("error messages do not echo the key file path", () => {
    const errs = errorsOf(["--key", "secret-path.json", "--neighbor", "bad"]);
    expect(JSON.stringify(errs)).not.toContain("secret-path");
  });
});

describe("parseConfig: Requirement 1.4 one condition per test", () => {
  it("rejects a missing port, naming only port", () => {
    expect(errorsOf(["--db", "d", "--key", "k"]).map((e) => e.field)).toEqual(["port"]);
  });
  it("rejects a missing dbPath, naming only dbPath", () => {
    expect(errorsOf(["--port", "1", "--key", "k"]).map((e) => e.field)).toEqual(["dbPath"]);
  });
  it("rejects a missing keyFilePath, naming only keyFilePath", () => {
    expect(errorsOf(["--port", "1", "--db", "d"]).map((e) => e.field)).toEqual(["keyFilePath"]);
  });
  it("treats empty or blank values as missing", () => {
    expect(errorsOf([], { RELAY_PORT: " ", RELAY_DB_PATH: "", RELAY_KEY_FILE: "  " }).map((e) => e.field)).toEqual([
      "port",
      "dbPath",
      "keyFilePath",
    ]);
  });
  it("rejects an out-of-range port coming from the environment", () => {
    expect(errorsOf(["--db", "d", "--key", "k"], { RELAY_PORT: "70000" }).map((e) => e.field)).toEqual(["port"]);
  });
  it("accepts port boundaries 1 and 65535", () => {
    for (const p of ["1", "65535"]) {
      expect(parseConfig(["--port", p, "--db", "d", "--key", "k"], {}).ok).toBe(true);
    }
  });
  it("rejects an invalid neighbor NodeId (uppercase, wrong length)", () => {
    for (const id of ["A".repeat(64), "a".repeat(63)]) {
      const e = errorsOf([...base, "--neighbor", `${id}=http://h:1`]);
      expect(e[0]?.field).toBe("neighbors");
      expect(e[0]?.message).toContain("nodeId");
    }
  });
  it("rejects non-http(s) URL schemes, accepts https", () => {
    expect(errorsOf([...base, "--neighbor", `${A}=file:///x`])[0]?.field).toBe("neighbors");
    expect(parseConfig([...base, "--neighbor", `${A}=https://h:1`], {}).ok).toBe(true);
  });
  it("rejects a repeated neighbor NodeId (addition beyond Requirement 1.4)", () => {
    const e = errorsOf([...base, "--neighbor", `${A}=http://h:1`, "--neighbor", `${A}=http://h:2`]);
    expect(e).toHaveLength(1);
    expect(e[0]?.message).toContain("more than once");
  });
  it("rejects a repeated neighbor NodeId in RELAY_NEIGHBORS", () => {
    const e = errorsOf(base, { RELAY_NEIGHBORS: `${A}=http://h:1,${A}=http://h:2` });
    expect(e[0]?.message).toContain("more than once");
  });
  it("reports every invalid setting in one result", () => {
    const fields = errorsOf(["--port", "0", "--neighbor", "bad"]).map((e) => e.field);
    expect(fields).toEqual(["port", "dbPath", "keyFilePath", "neighbors"]);
  });
});

describe("parseConfig: sources and precedence", () => {
  it("CLI beats env independently per field", () => {
    const r = parseConfig(["--port", "4001"], { RELAY_PORT: "5000", RELAY_DB_PATH: "e.db", RELAY_KEY_FILE: "e.key" });
    expect(r.ok && r.value).toMatchObject({ port: 4001, dbPath: "e.db", keyFilePath: "e.key" });
  });
  it("accepts --flag=value form", () => {
    const r = parseConfig(["--port=4002", "--db=x.db", "--key=x.key"], {});
    expect(r.ok && r.value).toMatchObject({ port: 4002, dbPath: "x.db", keyFilePath: "x.key" });
  });
  it("ignores blank entries in RELAY_NEIGHBORS", () => {
    const r = parseConfig(base, { RELAY_NEIGHBORS: ` ,${A}=http://a:1,, ` });
    expect(r.ok && r.value.neighbors).toEqual([{ nodeId: A, url: "http://a:1" }]);
  });
  it("uses env neighbors when no --neighbor flag is given", () => {
    const r = parseConfig(base, { RELAY_NEIGHBORS: `${B}=http://b:1` });
    expect(r.ok && r.value.neighbors).toEqual([{ nodeId: B, url: "http://b:1" }]);
  });
  it("applies all six tuning defaults and exposes no flag or env for them", () => {
    const r = parseConfig(base, {
      sendTimeoutMs: "1",
      RELAY_SEND_TIMEOUT_MS: "1",
    });
    expect(r.ok && r.value).toMatchObject({ ...CONFIG_DEFAULTS });
    expect(errorsOf([...base, "--sendTimeoutMs", "1"])[0]?.field).toBe("argv");
  });
});

describe("validateTuning", () => {
  const ok = { ...CONFIG_DEFAULTS };
  it("accepts defaults", () => expect(validateTuning(ok)).toEqual([]));
  it.each(["sendTimeoutMs", "pollIntervalMs", "backoffBaseMs", "maxAttempts", "shutdownTimeoutMs"] as const)(
    "rejects non-positive %s",
    (field) => {
      for (const bad of [0, -1, 1.5, Number.NaN]) {
        expect(validateTuning({ ...ok, [field]: bad }).some((e) => e.field === field)).toBe(true);
      }
    },
  );
  it("rejects backoffMaxMs < backoffBaseMs", () => {
    expect(validateTuning({ ...ok, backoffBaseMs: 10, backoffMaxMs: 9 }).map((e) => e.field)).toEqual(["backoffMaxMs"]);
    expect(validateTuning({ ...ok, backoffBaseMs: 10, backoffMaxMs: 10 })).toEqual([]);
  });
});

describe("toEnvelope", () => {
  it("builds the envelope shape and omits issues when absent", () => {
    expect(toEnvelope("not_found", "no such route", false)).toEqual({
      error: { code: "not_found", message: "no such route", retryable: false },
    });
    const withIssues = toEnvelope("invalid_bundle", "bad", false, [{ path: "a", message: "m" }]);
    expect(withIssues.error.issues).toEqual([{ path: "a", message: "m" }]);
  });
});

describe("toEnvelope: contract", () => {
  it("keeps a supplied message verbatim and sets retryable as given", () => {
    expect(toEnvelope("storage_error", "storage failed: busy", true).error).toEqual({
      code: "storage_error",
      message: "storage failed: busy",
      retryable: true,
    });
  });
  it("serializes to JSON with only code, message, retryable and optional issues", () => {
    const body = JSON.parse(JSON.stringify(toEnvelope("x", "m", false, [])));
    expect(Object.keys(body)).toEqual(["error"]);
    expect(Object.keys(body.error)).toEqual(["code", "message", "retryable", "issues"]);
  });
});

describe("createNeighborRegistry: more", () => {
  it("returns copies from get and all so callers cannot mutate registry state", () => {
    const reg = createNeighborRegistry([{ nodeId: A, url: "http://a:1" }]);
    const got = reg.get(A)!;
    got.url = "http://evil";
    reg.all()[0]!.url = "http://evil";
    expect(reg.get(A)?.url).toBe("http://a:1");
  });
  it("is empty for no neighbors and preserves insertion order", () => {
    expect(createNeighborRegistry([]).all()).toEqual([]);
    const reg = createNeighborRegistry([
      { nodeId: B, url: "http://b:1" },
      { nodeId: A, url: "http://a:1" },
    ]);
    expect(reg.all().map((n) => n.nodeId)).toEqual([B, A]);
  });
});

describe("createNeighborRegistry", () => {
  it("gets by nodeId, lists all, and is isolated from input mutation", () => {
    const input = [{ nodeId: A, url: "http://a:1" }];
    const reg = createNeighborRegistry(input);
    input[0]!.url = "http://changed";
    expect(reg.get(A)).toEqual({ nodeId: A, url: "http://a:1" });
    expect(reg.get(B)).toBeUndefined();
    expect(reg.all()).toEqual([{ nodeId: A, url: "http://a:1" }]);
  });
});
