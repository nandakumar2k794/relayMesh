// Feature: protocol-identity-storage, Property 24: Enqueue writes are atomic and consistent
import fc from "fast-check";
import { describe, expect, it } from "vitest";
import { bundleArb, nodeIdArb } from "../../testing/arbitraries-protocol.js";
import { nextHopArb } from "../../testing/arbitraries-storage.js";
import { openStorage } from "../storage.js";
import type { Storage } from "../types.js";

function open(localNodeId: string): Storage {
  const r = openStorage({ path: ":memory:", localNodeId });
  if (!r.ok) throw new Error(`openStorage failed: ${JSON.stringify(r.error)}`);
  return r.value;
}

describe("Property 24: Enqueue writes are atomic and consistent", () => {
  it("**Validates: Requirements 6.7, 6.8, 6.17, 6.18** enqueueOutgoing creates both the messages row and the queue row", () => {
    fc.assert(
      fc.property(nodeIdArb, bundleArb, nextHopArb, (localNodeId, bundle, nextHop) => {
        const storage = open(localNodeId);
        try {
          const res = storage.enqueueOutgoing(bundle, nextHop);
          expect(res).toEqual({ ok: true, value: { duplicate: false } });

          const stored = storage.getBundle(bundle.messageId);
          expect(stored.ok && stored.value?.messageId).toBe(bundle.messageId);

          const pending = storage.listPendingOutgoing();
          expect(pending.ok).toBe(true);
          if (!pending.ok) return;
          const rows = pending.value.filter((r) => r.messageId === bundle.messageId);
          expect(rows).toHaveLength(1);
          expect(rows[0]?.nextHopNodeId).toBe(nextHop);
        } finally {
          storage.close();
        }
      }),
      { numRuns: 25 },
    );
  });

  it("**Validates: Requirements 6.7, 6.8, 6.17, 6.18** enqueueIncoming creates both the messages row and the queue row", () => {
    fc.assert(
      fc.property(nodeIdArb, bundleArb, (localNodeId, bundle) => {
        const storage = open(localNodeId);
        try {
          const res = storage.enqueueIncoming(bundle);
          expect(res).toEqual({ ok: true, value: { duplicate: false } });

          const stored = storage.getBundle(bundle.messageId);
          expect(stored.ok && stored.value?.messageId).toBe(bundle.messageId);

          const pending = storage.listPendingIncoming();
          expect(pending.ok).toBe(true);
          if (!pending.ok) return;
          const rows = pending.value.filter((r) => r.messageId === bundle.messageId);
          expect(rows).toHaveLength(1);
        } finally {
          storage.close();
        }
      }),
      { numRuns: 25 },
    );
  });
});
