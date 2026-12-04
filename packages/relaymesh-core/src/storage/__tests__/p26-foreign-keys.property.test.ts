// Feature: protocol-identity-storage, Property 26: Foreign-key enforcement on dependent tables
import Database from "better-sqlite3";
import fc from "fast-check";
import { describe, expect, it } from "vitest";
import { messageIdArb, nodeIdArb } from "../../testing/arbitraries-protocol.js";
import {
  createTempDatabase,
  deliveryReceiptArbFor,
  forwardingEntryArbFor,
} from "../../testing/arbitraries-storage.js";
import { openStorage } from "../storage.js";

const TABLES = ["outgoing_queue", "incoming_queue", "delivery_receipts", "forwarding_history"] as const;

describe("Property 26: Foreign-key enforcement on dependent tables", () => {
  /**
   * **Validates: Requirements 6.15**
   */
  it("rejects dependent rows that reference a missing Message_ID and inserts no row", () => {
    fc.assert(
      fc.property(
        nodeIdArb,
        messageIdArb.chain((id) =>
          fc.tuple(fc.constant(id), deliveryReceiptArbFor(id), forwardingEntryArbFor(id), nodeIdArb),
        ),
        (localNodeId, [missingId, receipt, entry, nextHop]) => {
          const tmp = createTempDatabase();
          const opened = openStorage({ path: tmp.path, localNodeId });
          if (!opened.ok) throw new Error(`openStorage failed: ${JSON.stringify(opened.error)}`);
          const storage = opened.value;
          let raw: Database.Database | undefined;
          try {
            // Public API paths for receipts and forwarding history.
            const r = storage.appendDeliveryReceipt(receipt);
            expect(r.ok).toBe(false);
            if (!r.ok) expect(r.error.kind).toBe("constraint");

            const f = storage.appendForwardingHistory(entry);
            expect(f.ok).toBe(false);
            if (!f.ok) expect(f.error.kind).toBe("constraint");

            // Queue updates for a missing message are also constraint errors.
            const u = storage.updateOutgoingState(missingId, { state: "done" });
            expect(u.ok).toBe(false);
            if (!u.ok) expect(u.error.kind).toBe("constraint");
            const m = storage.markIncomingDone(missingId);
            expect(m.ok).toBe(false);
            if (!m.ok) expect(m.error.kind).toBe("constraint");

            expect(storage.getDeliveryReceipts(missingId)).toEqual({ ok: true, value: [] });
            expect(storage.getForwardingHistory(missingId)).toEqual({ ok: true, value: [] });

            // The queue enqueue APIs always store the bundle first, so orphan queue rows can only be
            // attempted at SQL level, on a connection with foreign keys enabled as in openDatabase.
            raw = new Database(tmp.path);
            raw.pragma("foreign_keys = ON");
            expect(() =>
              raw!
                .prepare(
                  "INSERT INTO outgoing_queue (message_id, next_hop_node_id, attempt_count, next_attempt_at, state) VALUES (?, ?, 0, ?, 'pending')",
                )
                .run(missingId, nextHop, 0),
            ).toThrow(/FOREIGN KEY/i);
            expect(() =>
              raw!
                .prepare("INSERT INTO incoming_queue (message_id, received_at, state) VALUES (?, ?, 'pending')")
                .run(missingId, 0),
            ).toThrow(/FOREIGN KEY/i);

            for (const table of TABLES) {
              const row = raw
                .prepare(`SELECT COUNT(*) AS n FROM ${table} WHERE message_id = ?`)
                .get(missingId) as { n: number };
              expect(row.n).toBe(0);
            }
          } finally {
            raw?.close();
            storage.close();
            tmp.cleanup();
          }
        },
      ),
      { numRuns: 25 },
    );
  }, 20_000);
});
