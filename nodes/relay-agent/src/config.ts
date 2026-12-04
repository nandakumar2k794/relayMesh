import { validateNodeId } from "@relaymesh/core";
import type { NeighborConfig } from "./neighbor-registry.js";

export type { NeighborConfig } from "./neighbor-registry.js";

export interface AgentConfig {
  port: number;
  dbPath: string;
  keyFilePath: string;
  neighbors: NeighborConfig[];
  sendTimeoutMs: number;
  pollIntervalMs: number;
  backoffBaseMs: number;
  backoffMaxMs: number;
  maxAttempts: number;
  shutdownTimeoutMs: number;
}

export type ConfigError = { field: string; message: string };
export type ConfigResult = { ok: true; value: AgentConfig } | { ok: false; errors: ConfigError[] };

export const CONFIG_DEFAULTS = {
  sendTimeoutMs: 5000,
  pollIntervalMs: 1000,
  backoffBaseMs: 1000,
  backoffMaxMs: 60000,
  maxAttempts: 8,
  shutdownTimeoutMs: 5000,
} as const;

type CliFlag = "port" | "db" | "key" | "neighbor";
const CLI_FLAGS: ReadonlySet<string> = new Set<CliFlag>(["port", "db", "key", "neighbor"]);

interface CliValues {
  port?: string;
  db?: string;
  key?: string;
  neighbors: string[];
}

/**
 * Scans CLI tokens. Accepts `--flag value` and `--flag=value`. Tokens that are
 * not flags (for example the `node` and script entries of `process.argv`) are ignored.
 */
function scanArgv(argv: readonly string[], errors: ConfigError[]): CliValues {
  const out: CliValues = { neighbors: [] };
  for (let i = 0; i < argv.length; i++) {
    const token = argv[i] as string;
    if (!token.startsWith("--")) continue;
    const eq = token.indexOf("=");
    const name = eq === -1 ? token.slice(2) : token.slice(2, eq);
    if (!CLI_FLAGS.has(name)) {
      errors.push({ field: "argv", message: `unknown option --${name}` });
      continue;
    }
    let value: string | undefined;
    if (eq !== -1) {
      value = token.slice(eq + 1);
    } else {
      const next = argv[i + 1];
      if (next === undefined || next.startsWith("--")) {
        errors.push({ field: name === "neighbor" ? "neighbors" : cliFieldName(name), message: `option --${name} requires a value` });
        continue;
      }
      value = next;
      i++;
    }
    if (name === "neighbor") out.neighbors.push(value);
    else if (name === "port") out.port = value;
    else if (name === "db") out.db = value;
    else if (name === "key") out.key = value;
  }
  return out;
}

function cliFieldName(flag: string): string {
  if (flag === "db") return "dbPath";
  if (flag === "key") return "keyFilePath";
  return flag;
}

function nonEmpty(value: string | undefined): string | undefined {
  if (value === undefined) return undefined;
  const trimmed = value.trim();
  return trimmed === "" ? undefined : trimmed;
}

function parsePositiveInt(value: number): boolean {
  return Number.isSafeInteger(value) && value > 0;
}

export interface TuningSettings {
  sendTimeoutMs: number;
  pollIntervalMs: number;
  backoffBaseMs: number;
  backoffMaxMs: number;
  maxAttempts: number;
  shutdownTimeoutMs: number;
}

/** Pure check of Requirement 1.4 for the numeric tuning settings. */
export function validateTuning(t: TuningSettings): ConfigError[] {
  const errors: ConfigError[] = [];
  const positives: Array<[string, number]> = [
    ["sendTimeoutMs", t.sendTimeoutMs],
    ["pollIntervalMs", t.pollIntervalMs],
    ["backoffBaseMs", t.backoffBaseMs],
    ["maxAttempts", t.maxAttempts],
    ["shutdownTimeoutMs", t.shutdownTimeoutMs],
  ];
  for (const [field, value] of positives) {
    if (!parsePositiveInt(value)) errors.push({ field, message: `${field} must be a positive integer` });
  }
  if (t.backoffMaxMs < t.backoffBaseMs) {
    errors.push({ field: "backoffMaxMs", message: "backoffMaxMs must not be less than backoffBaseMs" });
  }
  return errors;
}

function parseNeighborEntry(entry: string, errors: ConfigError[]): NeighborConfig | undefined {
  const eq = entry.indexOf("=");
  if (eq <= 0 || eq === entry.length - 1) {
    errors.push({ field: "neighbors", message: "neighbor entry must have the form <nodeId>=<url>" });
    return undefined;
  }
  const rawId = entry.slice(0, eq).trim();
  const rawUrl = entry.slice(eq + 1).trim();
  const id = validateNodeId(rawId);
  if (!id.ok) {
    errors.push({ field: "neighbors", message: "neighbor nodeId is invalid (expected 64 lowercase hex characters)" });
    return undefined;
  }
  let protocol: string;
  try {
    protocol = new URL(rawUrl).protocol;
  } catch {
    errors.push({ field: "neighbors", message: `neighbor url for ${id.value} is not a valid URL` });
    return undefined;
  }
  if (protocol !== "http:" && protocol !== "https:") {
    errors.push({ field: "neighbors", message: `neighbor url for ${id.value} must use http: or https:` });
    return undefined;
  }
  return { nodeId: id.value, url: rawUrl };
}

/**
 * Pure parser: depends only on `argv` and `env`. It reads no identity, storage or file system
 * and never exits the process. CLI values win over environment values per field.
 * The check "neighbor equals local node id" is done by the caller after `loadIdentity`.
 * Error messages never include the key file contents.
 */
export function parseConfig(argv: readonly string[], env: Readonly<Record<string, string | undefined>>): ConfigResult {
  const errors: ConfigError[] = [];
  const cli = scanArgv(argv, errors);

  const portRaw = nonEmpty(cli.port) ?? nonEmpty(env.RELAY_PORT);
  const dbPath = nonEmpty(cli.db) ?? nonEmpty(env.RELAY_DB_PATH);
  const keyFilePath = nonEmpty(cli.key) ?? nonEmpty(env.RELAY_KEY_FILE);

  let port = 0;
  if (portRaw === undefined) {
    errors.push({ field: "port", message: "port is required" });
  } else if (!/^\d+$/.test(portRaw) || Number(portRaw) < 1 || Number(portRaw) > 65535) {
    errors.push({ field: "port", message: "port must be an integer from 1 to 65535" });
  } else {
    port = Number(portRaw);
  }
  if (dbPath === undefined) errors.push({ field: "dbPath", message: "dbPath is required" });
  if (keyFilePath === undefined) errors.push({ field: "keyFilePath", message: "keyFilePath is required" });

  const neighborEntries =
    cli.neighbors.length > 0
      ? cli.neighbors
      : (env.RELAY_NEIGHBORS ?? "")
          .split(",")
          .map((s) => s.trim())
          .filter((s) => s !== "");
  const neighbors: NeighborConfig[] = [];
  const seen = new Set<string>();
  for (const entry of neighborEntries) {
    const parsed = parseNeighborEntry(entry.trim(), errors);
    if (parsed === undefined) continue;
    // Duplicate rejection is an addition beyond Requirement 1.4. The registry and
    // `upsertNeighbor` are keyed by nodeId, so a repeated entry would silently let the
    // last URL win. Failing at startup makes that operator mistake visible.
    if (seen.has(parsed.nodeId)) {
      errors.push({ field: "neighbors", message: `neighbor ${parsed.nodeId} is configured more than once` });
      continue;
    }
    seen.add(parsed.nodeId);
    neighbors.push(parsed);
  }

  // The spec defines no CLI/env source for the tuning settings, so they take their defaults.
  const { sendTimeoutMs, pollIntervalMs, backoffBaseMs, backoffMaxMs, maxAttempts, shutdownTimeoutMs } = CONFIG_DEFAULTS;
  errors.push(...validateTuning(CONFIG_DEFAULTS));

  if (errors.length > 0 || dbPath === undefined || keyFilePath === undefined) {
    return { ok: false, errors };
  }
  return {
    ok: true,
    value: {
      port,
      dbPath,
      keyFilePath,
      neighbors,
      sendTimeoutMs,
      pollIntervalMs,
      backoffBaseMs,
      backoffMaxMs,
      maxAttempts,
      shutdownTimeoutMs,
    },
  };
}
