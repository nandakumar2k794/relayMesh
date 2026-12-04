// Feature: protocol-identity-storage, Property 28: Durability across close/reopen
import fc from "fast-check";
import { describe, expect, it } from "vitest";
import type { DeliveryReceipt, ForwardingHistoryEntry } from "../../protocol/schemas.js";
import { bundleArb, nodeIdArb, versionVectorArb } from "../../testing/arbitraries-protocol.js";
import {
  applicationEventArb,
  createTempDatabase,
  deliveryReceiptArbFor,
  forwardingEntryArbFor,
  neighborListArb,
  nextHopArb,
} from "../../testing/arbitraries-storage.js";
import { openStorage } from "../storage.js";
import type { Storage } from "../types.js";

function open(path: string, localNodeId: string): Storage {
  const opened = openStorage({ path, localNodeId });
  if (!opened.ok) throw new Error(`openStorage failed: ${JSON.stringify(opened.error)}`);
  return opened.value;
}

function unwrap<T>(r: { ok: true; value: T } | { ok: false; error: unknown }): T {
  if (!r.ok) throw new Error(`storage call failed: ${JSON.stringify(r.error)}`);
  return r.value;
}

const byJson = (a: unknown, b: unknown): number => (JSON.stringify(a) < JSON.stringify(b) ? -1 : 1);

const scenarioArb = fc.record({
  localNodeId: nodeIdArb,
  bundles: fc.uniqueArray(bundleArb, { selector: (b) => b.messageId, minLength: 3, maxLength: 3 }),
  nextHop: nextHopArb,
  neighbors: neighborListArb,
  events: fc.uniqueArray(applicationEventArb, { selector: (e) => e.eventId, maxLength: 4 }),
  syncMeta: fc.uniqueArray(fc.tuple(fc.string({ minLength: 1, maxLength: 12 }), versionVectorArb), {
    selector: (t) => t[0],
    maxLength: 4,
  }),
});

describe("Property 28: Durability across close/reopen", () => {
  it("**Validates: Requirements 7.1** committed writes are returned unchanged after close and reopen of a file-backed database", () => {
    fc.assert(
      fc.property(
        scenarioArb,
        fc.gen(),
        (s, gen) => {
          const [plain, outgoing, incoming] = [s.bundles[0]!, s.bundles[1]!, s.bundles[2]!];
          const receipts = new Map<string, DeliveryReceipt>();
          const forwards = new Map<string, ForwardingHistoryEntry>();
          for (const b of s.bundles) {
            const r = gen(deliveryReceiptArbFor, b.messageId);
            receipts.set(`${r.messageId}|${r.receiptType}|${r.issuingNodeId}`, r);
            const f = gen(forwardingEntryArbFor, b.messageId);
            forwards.set(`${f.messageId}|${f.forwardedToNodeId}`, f);
          }

          const tmp = createTempDatabase();
          try {
            const first = open(tmp.path, s.localNodeId);
            try {
              unwrap(first.storeBundle(plain));
              unwrap(first.enqueueOutgoing(outgoing, s.nextHop));
              unwrap(first.enqueueIncoming(incoming));
              for (const r of receipts.values()) unwrap(first.appendDeliveryReceipt(r));
              for (const f of forwards.values()) unwrap(first.appendForwardingHistory(f));
              for (const n of s.neighbors) unwrap(first.upsertNeighbor(n));
              for (const e of s.events) unwrap(first.recordApplicationEvent(e));
              for (const [id, vv] of s.syncMeta) unwrap(first.setSyncMetadata(id, vv));
            } finally {
              first.close();
            }

            const second = open(tmp.path, s.localNodeId);
            try {
              for (const b of [plain, outgoing, incoming]) {
                expect(unwrap(second.getBundle(b.messageId))).toEqual(b);
              }
              const out = unwrap(second.listPendingOutgoing());
              expect(out.map((r) => r.messageId)).toEqual([outgoing.messageId]);
              expect(out[0]!.nextHopNodeId).toBe(s.nextHop);
              const inc = unwrap(second.listPendingIncoming());
              expect(inc.map((r) => r.messageId)).toEqual([incoming.messageId]);

              for (const b of s.bundles) {
                const wantR = [...receipts.values()].filter((r) => r.messageId === b.messageId);
                expect(unwrap(second.getDeliveryReceipts(b.messageId)).sort(byJson)).toEqual(wantR.sort(byJson));
                const wantF = [...forwards.values()].filter((f) => f.messageId === b.messageId);
                expect(unwrap(second.getForwardingHistory(b.messageId)).sort(byJson)).toEqual(wantF.sort(byJson));
              }
              expect(unwrap(second.listNeighbors()).sort(byJson)).toEqual([...s.neighbors].sort(byJson));
              for (const n of s.neighbors) expect(unwrap(second.getNeighbor(n.nodeId))).toEqual(n);
              for (const e of s.events) expect(unwrap(second.getApplicationEvent(e.eventId))).toEqual(e);
              for (const [id, vv] of s.syncMeta) expect(unwrap(second.getSyncMetadata(id))).toEqual(vv);
            } finally {
              second.close();
            }
          } finally {
            tmp.cleanup();
          }
        },
      ),
      { numRuns: 25 },
    );
  }, 20_000);
});
