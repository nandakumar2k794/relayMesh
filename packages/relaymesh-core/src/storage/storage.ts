import { describeCause, storageErr, storageOk, type StorageResult } from "./errors.js";
import { createBundleOps } from "./bundle-ops.js";
import { openDatabase } from "./database.js";
import { createRecordOps } from "./record-ops.js";
import type { OpenStorageOptions, Storage } from "./types.js";

/**
 * Open a Node_Database and return the Storage facade for it.
 *
 * Every failure is returned as a typed StorageError; no driver error is thrown.
 * `close()` is idempotent and never throws.
 */
export function openStorage(options: OpenStorageOptions): StorageResult<Storage> {
  const opened = openDatabase(options.path, options.localNodeId);
  if (!opened.ok) return opened;
  const db = opened.value;

  let bundleOps: ReturnType<typeof createBundleOps>;
  let recordOps: ReturnType<typeof createRecordOps>;
  try {
    bundleOps = createBundleOps(db);
    recordOps = createRecordOps(db);
  } catch (err) {
    try {
      db.close();
    } catch {
      // Already unusable; report the original failure.
    }
    return storageErr({ kind: "io", path: options.path, cause: describeCause(err) });
  }

  let closed = false;
  const storage: Storage = {
    ...bundleOps,
    ...recordOps,
    close(): void {
      if (closed) return;
      closed = true;
      try {
        db.close();
      } catch {
        // Closing an already-failed handle is not actionable for callers.
      }
    },
  };
  return storageOk(storage);
}
