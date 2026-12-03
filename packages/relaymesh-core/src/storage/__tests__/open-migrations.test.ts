import Database from "better-sqlite3";
import { afterEach, describe, expect, it } from "vitest";
import type { NodeId } from "../../protocol/schemas.js";
import { createTempDatabase, type TempDatabase } from "../../testing/arbitraries-storage.js";
import { openDatabase, type Db } from "../database.js";
import { MIGRATIONS, type Migration } from "../migrations.js";
import { openStorage } from "../storage.js";

const NODE_A = "a".repeat(64) as NodeId;
const NODE_B = "b".repeat(64) as NodeId;

const ENTITY_TABLES = [
  "nodes",
  "neighbors",
  "messages",
  "outgoing_queue",
  "incoming_queue",
  "delivery_receipts",
  "forwarding_history",
  "application_events",
  "synchronization_metadata",
];

const temps: TempDatabase[] = [];
const open: Db[] = [];

function temp(): TempDatabase {
  const t = createTempDatabase();
  temps.push(t);
  return t;
}

function openOk(path: string, nodeId: NodeId, migrations?: readonly Migration[]): Db {
  const r = openDatabase(path, nodeId, migrations);
  if (!r.ok) throw new Error(`open failed: ${JSON.stringify(r.error)}`);
  open.push(r.value);
  return r.value;
}

function tableNames(db: Db): string[] {
  return (db.prepare("SELECT name FROM sqlite_master WHERE type = 'table'").all() as { name: string }[]).map(
    (r) => r.name,
  );
}

afterEach(() => {
  for (const db of open.splice(0)) {
    if (db.open) db.close();
  }
  for (const t of temps.splice(0)) t.cleanup();
});

describe("opening", () => {
  it("opens :memory: with foreign_keys on, no WAL, and all nine tables", () => {
    const db = openOk(":memory:", NODE_A);
    expect(db.pragma("foreign_keys", { simple: true })).toBe(1);
    expect(db.pragma("journal_mode", { simple: true })).toBe("memory");
    const names = tableNames(db);
    for (const t of ENTITY_TABLES) expect(names).toContain(t);
  });

  it("opens a file-backed database with foreign_keys on and WAL", () => {
    const t = temp();
    const db = openOk(t.path, NODE_A);
    expect(db.pragma("foreign_keys", { simple: true })).toBe(1);
    expect(db.pragma("journal_mode", { simple: true })).toBe("wal");
    const names = tableNames(db);
    for (const name of ENTITY_TABLES) expect(names).toContain(name);
  });

  it("openStorage opens and closes a database", () => {
    const r = openStorage({ path: ":memory:", localNodeId: NODE_A });
    expect(r.ok).toBe(true);
    if (r.ok) r.value.close();
  });

  it("returns an io error naming the path when the file cannot be opened", () => {
    const t = temp();
    const bad = `${t.path}-missing-dir/sub/node.db`;
    const r = openDatabase(bad, NODE_A);
    expect(r.ok).toBe(false);
    if (!r.ok) {
      expect(r.error.kind).toBe("io");
      if (r.error.kind === "io") {
        expect(r.error.path).toBe(bad);
        expect(r.error.cause.length).toBeGreaterThan(0);
      }
    }
  });
});

describe("migrations", () => {
  it("applies each migration once and reopening does not reapply", () => {
    const t = temp();
    let runs = 0;
    const counting: Migration[] = [
      ...MIGRATIONS,
      {
        version: 2,
        up(db) {
          runs += 1;
          db.exec("CREATE TABLE extra (id INTEGER PRIMARY KEY)");
        },
      },
    ];
    openOk(t.path, NODE_A, counting).close();
    const db = openOk(t.path, NODE_A, counting);
    expect(runs).toBe(1);
    const versions = (db.prepare("SELECT version FROM migrations ORDER BY version").all() as { version: number }[]).map(
      (r) => r.version,
    );
    expect(versions).toEqual([1, 2]);
  });

  it("rolls back a failing migration and names its version", () => {
    const t = temp();
    const failing: Migration[] = [
      ...MIGRATIONS,
      {
        version: 2,
        up(db) {
          db.exec("CREATE TABLE half_done (id INTEGER PRIMARY KEY)");
          throw new Error("boom");
        },
      },
    ];
    const r = openDatabase(t.path, NODE_A, failing);
    expect(r.ok).toBe(false);
    if (!r.ok) {
      expect(r.error.kind).toBe("migration");
      if (r.error.kind === "migration") {
        expect(r.error.failedVersion).toBe(2);
        expect(r.error.cause).toContain("boom");
      }
    }

    const db = openOk(t.path, NODE_A);
    expect(tableNames(db)).not.toContain("half_done");
    const versions = (db.prepare("SELECT version FROM migrations").all() as { version: number }[]).map((x) => x.version);
    expect(versions).toEqual([1]);
  });

  it("refuses a database recorded at a newer version than known", () => {
    const t = temp();
    openOk(t.path, NODE_A).close();
    const raw = new Database(t.path);
    raw.prepare("INSERT INTO migrations (version, applied_at) VALUES (?, ?)").run(99, 0);
    raw.close();

    const r = openDatabase(t.path, NODE_A);
    expect(r.ok).toBe(false);
    if (!r.ok) {
      expect(r.error.kind).toBe("version_too_new");
      if (r.error.kind === "version_too_new") {
        expect(r.error.foundVersion).toBe(99);
        expect(r.error.knownVersion).toBe(1);
      }
    }
  });
});

describe("local node row", () => {
  it("migration 1 alone leaves nodes empty; the local row is inserted afterward", () => {
    const t = temp();
    const raw = new Database(t.path);
    MIGRATIONS[0]?.up(raw);
    raw.prepare("INSERT INTO migrations (version, applied_at) VALUES (1, 0)").run();
    expect((raw.prepare("SELECT COUNT(*) AS n FROM nodes").get() as { n: number }).n).toBe(0);
    raw.close();

    const db = openOk(t.path, NODE_A);
    const rows = db.prepare("SELECT node_id, is_local FROM nodes").all();
    expect(rows).toEqual([{ node_id: NODE_A, is_local: 1 }]);
  });

  it("reopening with the same Node_ID keeps a single local row", () => {
    const t = temp();
    openOk(t.path, NODE_A).close();
    const db = openOk(t.path, NODE_A);
    expect((db.prepare("SELECT COUNT(*) AS n FROM nodes").get() as { n: number }).n).toBe(1);
  });

  it("refuses a different local Node_ID", () => {
    const t = temp();
    openOk(t.path, NODE_A).close();
    const r = openDatabase(t.path, NODE_B);
    expect(r.ok).toBe(false);
    if (!r.ok) {
      expect(r.error.kind).toBe("node_id_mismatch");
      if (r.error.kind === "node_id_mismatch") {
        expect(r.error.expected).toBe(NODE_B);
        expect(r.error.actual).toBe(NODE_A);
      }
    }
  });
});
