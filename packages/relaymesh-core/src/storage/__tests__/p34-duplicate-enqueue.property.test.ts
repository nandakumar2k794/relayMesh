// Feature: protocol-identity-storage, Property 34: Enqueue of an existing messageId is a no-op duplicate
import Database from "better-sqlite3";
import fc from "fast-check";
import { describe, expect, it } from "vitest";
import { bundleArb, nodeIdArb } from "../../testing/arbitraries-protocol.js";
import { createTempDatabase, nextHopArb } from "../../testing/arbitraries-storage.js";
import { openStorage } from "../storage.js";

const TABLES = [
  "nodes",
  "neighbors",
  "messages",
  "outgoing_queue",
  "incoming_queue",
  "delivery_receipts",
  "forwarding_history",
  "application_events",
  "synchronization_metadata",
] as const;

type FirstStore = "storeBundle" | "enqueueOutgoing" | "enqueueIncoming";
type SecondStore = "enqueueOutgoing" | "enqueueIncoming";

describe("Property 34: Enqueue of an existing messageId is a no-op duplicate", () => {
  /**
   * **Validates: Requirements 6.19, 6.20, 6.21**
   */
  it("a second enqueue with an existing messageId returns duplicate and changes no table or messages row", () => {
    fc.assert(
      fc.property(
        nodeIdArb,
        bundleArb,
        bundleArb,
        nextHopArb,
        nextHopArb,
        fc.constantFrom<FirstStore[]>("storeBundle", "enqueueOutgoing", "enqueueIncoming"),
        fc.constantFrom<SecondStore[]>("enqueueOutgoing", "enqueueIncoming"),
        (localNodeId, original, other, hop1, hop2, first, second) => {
          const tmp = createTempDatabase();
          const opened = openStorage({ path: tmp.path, localNodeId });
          if (!opened.ok) throw new Error(`openStorage failed: ${JSON.stringify(opened.error)}`);
          const storage = opened.value;
          const reader = new Database(tmp.path, { readonly: true, fileMustExist: true });
          try {
            const firstRes =
              first === "storeBundle"
                ? storage.storeBundle(original)
                : first === "enqueueOutgoing"
                  ? storage.enqueueOutgoing(original, hop1)
                  : storage.enqueueIncoming(original);
            expect(firstRes).toEqual({ ok: true, value: { duplicate: false } });

            const snapshot = (): { counts: Record<string, number>; message: unknown } => {
              const counts: Record<string, number> = {};
              for (const t of TABLES) {
                const row = reader.prepare(`SELECT COUNT(*) AS c FROM ${t}`).get() as { c: number };
                counts[t] = row.c;
              }
              const message = reader
                .prepare("SELECT * FROM messages WHERE message_id = ?")
                .get(original.messageId);
              return { counts, message };
            };

            const before = snapshot();
            const differing = { ...other, messageId: original.messageId };
            const secondRes =
              second === "enqueueOutgoing"
                ? storage.enqueueOutgoing(differing, hop2)
                : storage.enqueueIncoming(differing);
            expect(secondRes).toEqual({ ok: true, value: { duplicate: true } });

            const after = snapshot();
            expect(after.counts).toEqual(before.counts);
            expect(after.message).toEqual(before.message);
          } finally {
            reader.close();
            storage.close();
            tmp.cleanup();
          }
        },
      ),
      { numRuns: 25 },
    );
  }, 20_000);
});
