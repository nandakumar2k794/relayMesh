// Feature: protocol-identity-storage, Property 27: Pending-queue ordering
import fc from "fast-check";
import { describe, expect, it } from "vitest";
import { bundleArb, nodeIdArb } from "../../testing/arbitraries-protocol.js";
import { nextHopArb, outgoingStateArb } from "../../testing/arbitraries-storage.js";
import { openStorage } from "../storage.js";

const RANK = { CRITICAL: 0, HIGH: 1, NORMAL: 2, LOW: 3 } as const;

describe("Property 27: Pending-queue ordering", () => {
  it("**Validates: Requirements 6.16** listPendingOutgoing returns only pending rows ordered by priority rank then nextAttemptAt", () => {
    const entryArb = fc.record({
      bundle: bundleArb,
      nextHop: nextHopArb,
      nextAttemptAt: fc.integer({ min: 0, max: 1000 }),
      state: outgoingStateArb,
    });

    fc.assert(
      fc.property(
        nodeIdArb,
        fc.uniqueArray(entryArb, { maxLength: 12, selector: (e) => e.bundle.messageId }),
        (localNodeId, entries) => {
          const opened = openStorage({ path: ":memory:", localNodeId });
          if (!opened.ok) throw new Error(`openStorage failed: ${JSON.stringify(opened.error)}`);
          const storage = opened.value;
          try {
            for (const e of entries) {
              expect(storage.enqueueOutgoing(e.bundle, e.nextHop).ok).toBe(true);
              const upd = storage.updateOutgoingState(e.bundle.messageId, {
                state: e.state,
                nextAttemptAt: e.nextAttemptAt,
              });
              expect(upd.ok).toBe(true);
            }

            const listed = storage.listPendingOutgoing();
            expect(listed.ok).toBe(true);
            if (!listed.ok) return;

            const byId = new Map(entries.map((e) => [e.bundle.messageId, e]));
            const expectedIds = entries.filter((e) => e.state === "pending").map((e) => e.bundle.messageId);

            // Only pending rows, each exactly once.
            expect(listed.value.every((r) => r.state === "pending")).toBe(true);
            expect([...listed.value.map((r) => r.messageId)].sort()).toEqual([...expectedIds].sort());

            // Sorted by (priority rank, nextAttemptAt).
            const keys = listed.value.map((r) => {
              const e = byId.get(r.messageId);
              if (!e) throw new Error(`unknown message ${r.messageId}`);
              expect(r.nextAttemptAt).toBe(e.nextAttemptAt);
              return [RANK[e.bundle.priority], r.nextAttemptAt] as const;
            });
            for (let i = 1; i < keys.length; i++) {
              const [pr0, t0] = keys[i - 1]!;
              const [pr1, t1] = keys[i]!;
              expect(pr0 < pr1 || (pr0 === pr1 && t0 <= t1)).toBe(true);
            }
          } finally {
            storage.close();
          }
        },
      ),
      { numRuns: 25 },
    );
  });
});
