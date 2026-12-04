// Feature: protocol-identity-storage, Property 30: Node database isolation
import fc from "fast-check";
import { describe, expect, it } from "vitest";
import { bundleArb, nodeIdArb, versionVectorArb } from "../../testing/arbitraries-protocol.js";
import {
  applicationEventArb,
  createTempDatabase,
  deliveryReceiptArbFor,
  forwardingEntryArbFor,
  neighborArb,
  nextHopArb,
} from "../../testing/arbitraries-storage.js";
import { openStorage } from "../storage.js";
import type { Storage } from "../types.js";

function open(path: string, localNodeId: string): Storage {
  const opened = openStorage({ path, localNodeId });
  if (!opened.ok) throw new Error(`openStorage failed: ${JSON.stringify(opened.error)}`);
  return opened.value;
}

function must<T>(r: { ok: true; value: T } | { ok: false; error: unknown }): T {
  if (!r.ok) throw new Error(`storage call failed: ${JSON.stringify(r.error)}`);
  return r.value;
}

describe("Property 30: Node database isolation", () => {
  it("**Validates: Requirements 8.1** records written to one node's database are never readable from another node's database", () => {
    fc.assert(
      fc.property(
        nodeIdArb,
        nodeIdArb,
        bundleArb,
        nextHopArb,
        neighborArb,
        applicationEventArb,
        fc.string({ minLength: 1, maxLength: 16 }),
        versionVectorArb,
        (nodeA, nodeB, bundle, nextHop, neighbor, event, recordId, vv) => {
          const dbA = createTempDatabase("a.db");
          const dbB = createTempDatabase("b.db");
          let a: Storage | undefined;
          let b: Storage | undefined;
          try {
            a = open(dbA.path, nodeA);
            b = open(dbB.path, nodeB);

            must(a.enqueueOutgoing(bundle, nextHop));
            must(a.enqueueIncoming(bundle));
            const [receipt] = fc.sample(deliveryReceiptArbFor(bundle.messageId), 1);
            const [fwd] = fc.sample(forwardingEntryArbFor(bundle.messageId), 1);
            must(a.appendDeliveryReceipt(receipt!));
            must(a.appendForwardingHistory(fwd!));
            must(a.upsertNeighbor(neighbor));
            must(a.recordApplicationEvent(event));
            must(a.setSyncMetadata(recordId, vv));

            // Sanity: A can read its own records.
            expect(must(a.getBundle(bundle.messageId))).toEqual(bundle);

            expect(must(b.getBundle(bundle.messageId))).toBeUndefined();
            expect(must(b.listPendingOutgoing())).toEqual([]);
            expect(must(b.listPendingIncoming())).toEqual([]);
            expect(must(b.getDeliveryReceipts(bundle.messageId))).toEqual([]);
            expect(must(b.getForwardingHistory(bundle.messageId))).toEqual([]);
            expect(must(b.getNeighbor(neighbor.nodeId))).toBeUndefined();
            expect(must(b.listNeighbors())).toEqual([]);
            expect(must(b.getApplicationEvent(event.eventId))).toBeUndefined();
            expect(must(b.getSyncMetadata(recordId))).toBeUndefined();
          } finally {
            a?.close();
            b?.close();
            dbA.cleanup();
            dbB.cleanup();
          }
        },
      ),
      { numRuns: 25 },
    );
  }, 20_000);
});
