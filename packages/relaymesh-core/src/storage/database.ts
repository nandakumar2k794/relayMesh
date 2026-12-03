import Database from "better-sqlite3";
import type { NodeId } from "../protocol/schemas.js";
import {
  describeCause,
  mapSqliteError,
  storageErr,
  storageOk,
  type StorageError,
  type StorageResult,
} from "./errors.js";
import { MIGRATIONS, type Migration } from "./migrations.js";

/** Handle to an open Node_Database. Other storage modules use this type only. */
export type Db = Database.Database;

type LocalNodeOutcome = { ok: true } | { ok: false; error: StorageError };

/**
 * Open (or create) a Node_Database and bring it to the latest schema.
 *
 * 1. Open the file, or `:memory:`; failures return an `io` error with path and cause.
 * 2. `foreign_keys = ON`; WAL for file-backed databases.
 * 3. Refuse a database whose recorded version exceeds the highest known one.
 * 4. Apply each unapplied migration and its `migrations` row in one transaction.
 * 5. In a separate transaction, insert the local node row if absent; return
 *    `node_id_mismatch` if the existing local row has a different node id.
 *
 * @param path           database file path or ":memory:"
 * @param localNodeId    this node's id
 * @param migrations     ordered migration list; defaults to {@link MIGRATIONS}
 */
export function openDatabase(
  path: string,
  localNodeId: NodeId,
  migrations: readonly Migration[] = MIGRATIONS,
): StorageResult<Db> {
  let db: Db;
  try {
    db = new Database(path);
  } catch (err) {
    return storageErr({ kind: "io", path, cause: describeCause(err) });
  }

  const fail = <T>(error: StorageError): StorageResult<T> => {
    try {
      db.close();
    } catch {
      // The database is already unusable; the original error is what matters.
    }
    return storageErr(error);
  };

  try {
    db.pragma("foreign_keys = ON");
    if (path !== ":memory:") {
      db.pragma("journal_mode = WAL");
    }
    db.exec(
      "CREATE TABLE IF NOT EXISTS migrations (version INTEGER PRIMARY KEY, applied_at INTEGER NOT NULL)",
    );
  } catch (err) {
    return fail(mapSqliteError(err, path));
  }

  const ordered = [...migrations].sort((a, b) => a.version - b.version);
  const knownVersion = ordered.length > 0 ? (ordered[ordered.length - 1]?.version ?? 0) : 0;

  let applied: Set<number>;
  try {
    const rows = db.prepare("SELECT version FROM migrations").all() as { version: number }[];
    applied = new Set(rows.map((r) => r.version));
  } catch (err) {
    return fail(mapSqliteError(err, path));
  }

  const foundVersion = applied.size > 0 ? Math.max(...applied) : 0;
  if (foundVersion > knownVersion) {
    return fail({ kind: "version_too_new", foundVersion, knownVersion });
  }

  for (const migration of ordered) {
    if (applied.has(migration.version)) continue;
    try {
      db.transaction(() => {
        migration.up(db);
        db.prepare("INSERT INTO migrations (version, applied_at) VALUES (?, ?)").run(
          migration.version,
          Date.now(),
        );
      })();
    } catch (err) {
      return fail({
        kind: "migration",
        failedVersion: migration.version,
        cause: describeCause(err),
      });
    }
  }

  try {
    const outcome = db.transaction((): LocalNodeOutcome => {
      const row = db.prepare("SELECT node_id FROM nodes WHERE is_local = 1").get() as
        | { node_id: string }
        | undefined;
      if (row === undefined) {
        db.prepare("INSERT INTO nodes (node_id, is_local, created_at) VALUES (?, 1, ?)").run(
          localNodeId,
          Date.now(),
        );
        return { ok: true };
      }
      if (row.node_id !== localNodeId) {
        return {
          ok: false,
          error: { kind: "node_id_mismatch", expected: localNodeId, actual: row.node_id },
        };
      }
      return { ok: true };
    })();
    if (!outcome.ok) return fail(outcome.error);
  } catch (err) {
    return fail(mapSqliteError(err, path));
  }

  return storageOk(db);
}
