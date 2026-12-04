// Feature: protocol-identity-storage, Property 36: recoverInFlight resets in-flight rows only
import Database from "better-sqlite3";
import fc from "fast-check";
import { describe, expect, it } from "vitest";
import { bundleArb, nodeIdArb } from "../../testing/arbitraries-protocol.js";
import { createTempDatabase, nextHopArb, outgoingStateArb } from "../../testing/arbitraries-storage.js";
import { openStorage } from "../storage.js";

interface Row {
  message_id: string;
  next_hop_node_id: string;
  attempt_count: number;
  next_attempt_at: number;
  state: string;
}

describe("Property 36: recoverInFlight resets in-flight rows only", () => {
  it("**Validates: Requirements 6.24** in_flight rows become pending, all other rows are unchanged", () => {
    const entryArb = fc.record({
      bundle: bundleArb,
      nextHop: nextHopArb,
      state: outgoingStateArb,
      attemptCount: fc.integer({ min: 0, max: 100 }),
      nextAttemptAt: fc.integer({ min: 0, max: 2 ** 40 }),
    });

    fc.assert(
      fc.property(
        nodeIdArb,
        fc.uniqueArray(entryArb, { maxLength: 12, selector: (e) => e.bundle.messageId }),
        (localNodeId, entries) => {
          const tmp = createTempDatabase();
          let storage: ReturnType<typeof openStorage> | undefined;
          let raw: Database.Database | undefined;
          try {
            storage = openStorage({ path: tmp.path, localNodeId });
            if (!storage.ok) throw new Error(`openStorage failed: ${JSON.stringify(storage.error)}`);
            const s = storage.value;
            for (const e of entries) {
              expect(s.enqueueOutgoing(e.bundle, e.nextHop).ok).toBe(true);
              expect(
                s.updateOutgoingState(e.bundle.messageId, {
                  state: e.state,
                  attemptCount: e.attemptCount,
                  nextAttemptAt: e.nextAttemptAt,
                }).ok,
              ).toBe(true);
            }

            raw = new Database(tmp.path, { readonly: true });
            const readAll = (): Map<string, Row> =>
              new Map(
                (raw!.prepare("SELECT * FROM outgoing_queue").all() as Row[]).map((r) => [r.message_id, r]),
              );
            const before = readAll();
            expect(before.size).toBe(entries.length);

            const result = s.recoverInFlight();
            expect(result.ok).toBe(true);
            if (!result.ok) return;
            const inFlightCount = entries.filter((e) => e.state === "in_flight").length;
            expect(result.value.recovered).toBe(inFlightCount);

            const after = readAll();
            expect(after.size).toBe(before.size);
            for (const [id, prior] of before) {
              const now = after.get(id);
              expect(now).toBeDefined();
              if (prior.state === "in_flight") {
                expect(now).toEqual({ ...prior, state: "pending" });
              } else {
                expect(now).toEqual(prior);
              }
            }
            expect([...after.values()].some((r) => r.state === "in_flight")).toBe(false);
          } finally {
            raw?.close();
            if (storage?.ok) storage.value.close();
            tmp.cleanup();
          }
        },
      ),
      { numRuns: 25 },
    );
  }, 20_000);
});
