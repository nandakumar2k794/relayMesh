import type { MessageId, NodeId } from "../protocol/schemas.js";
import type { ValidationError } from "../protocol/validator.js";

/**
 * Typed storage errors. Raw driver errors never escape the storage module;
 * they are mapped to one of these kinds.
 */
export type StorageError =
  | { kind: "validation"; issues: ValidationError["issues"] }
  | { kind: "duplicate"; messageId: MessageId }
  | { kind: "constraint"; message: string }
  | { kind: "io"; path: string; cause: string }
  | { kind: "migration"; failedVersion: number; cause: string }
  | { kind: "version_too_new"; foundVersion: number; knownVersion: number }
  | { kind: "node_id_mismatch"; expected: NodeId; actual: NodeId };

export type StorageResult<T> = { ok: true; value: T } | { ok: false; error: StorageError };

export function storageOk<T>(value: T): StorageResult<T> {
  return { ok: true, value };
}

export function storageErr<T = never>(error: StorageError): StorageResult<T> {
  return { ok: false, error };
}

/** Convert a validator error into a `validation` storage error. */
export function validationError(error: ValidationError): StorageError {
  return { kind: "validation", issues: error.issues };
}

interface ErrorLike {
  name: string;
  message: string;
  code?: string;
}

function toErrorLike(err: unknown): ErrorLike {
  if (err instanceof Error) {
    const code = (err as Error & { code?: unknown }).code;
    return {
      name: err.name,
      message: err.message,
      ...(typeof code === "string" ? { code } : {}),
    };
  }
  return { name: "UnknownError", message: String(err) };
}

/**
 * Map an error thrown by better-sqlite3 (or anything else thrown while
 * touching the database) to a StorageError. Detection uses the `code` string
 * property so this module does not import the driver.
 *
 * - SQLITE_CONSTRAINT* (including SQLITE_CONSTRAINT_FOREIGNKEY) -> `constraint`
 * - everything else -> `io` with the supplied path and the cause
 */
export function mapSqliteError(err: unknown, path: string): StorageError {
  const e = toErrorLike(err);
  if (e.code !== undefined && e.code.startsWith("SQLITE_CONSTRAINT")) {
    return { kind: "constraint", message: `${e.code}: ${e.message}` };
  }
  const cause = e.code !== undefined ? `${e.code}: ${e.message}` : `${e.name}: ${e.message}`;
  return { kind: "io", path, cause };
}

/** Describe an arbitrary thrown value as a short cause string. */
export function describeCause(err: unknown): string {
  const e = toErrorLike(err);
  return e.code !== undefined ? `${e.code}: ${e.message}` : `${e.name}: ${e.message}`;
}
