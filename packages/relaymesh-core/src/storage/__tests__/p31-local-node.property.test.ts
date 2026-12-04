// Feature: protocol-identity-storage, Property 31: Local node identity consistency
import Database from "better-sqlite3";
import fc from "fast-check";
import { describe, expect, it } from "vitest";
import { nodeIdArb } from "../../testing/arbitraries-protocol.js";
import { createTempDatabase } from "../../testing/arbitraries-storage.js";
import { openStorage } from "../storage.js";

function localRows(path: string): { node_id: string; is_local: number }[] {
  const db = new Database(path, { readonly: true });
  try {
    return db.prepare("SELECT node_id, is_local FROM nodes WHERE is_local = 1").all() as {
      node_id: string;
      is_local: number;
    }[];
  } finally {
    db.close();
  }
}

describe("Property 31: Local node identity consistency", () => {
  it("**Validates: Requirements 8.2, 8.3** records exactly one local row for X; reopening with Y != X yields node_id_mismatch and leaves it unchanged", () => {
    fc.assert(
      fc.property(
        nodeIdArb,
        nodeIdArb.filter((n) => n.length > 0),
        (x, y) => {
          fc.pre(x !== y);
          const tmp = createTempDatabase();
          try {
            const first = openStorage({ path: tmp.path, localNodeId: x });
            if (!first.ok) throw new Error(`openStorage failed: ${JSON.stringify(first.error)}`);
            first.value.close();
            expect(localRows(tmp.path)).toEqual([{ node_id: x, is_local: 1 }]);

            const second = openStorage({ path: tmp.path, localNodeId: y });
            expect(second.ok).toBe(false);
            if (!second.ok) {
              expect(second.error).toEqual({ kind: "node_id_mismatch", expected: y, actual: x });
            } else {
              second.value.close();
            }
            expect(localRows(tmp.path)).toEqual([{ node_id: x, is_local: 1 }]);

            // Reopening with the same id still succeeds and keeps a single row.
            const third = openStorage({ path: tmp.path, localNodeId: x });
            expect(third.ok).toBe(true);
            if (third.ok) third.value.close();
            expect(localRows(tmp.path)).toEqual([{ node_id: x, is_local: 1 }]);
          } finally {
            tmp.cleanup();
          }
        },
      ),
      { numRuns: 25 },
    );
  }, 20_000);
});
