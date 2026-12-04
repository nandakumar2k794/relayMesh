import type {
  DeliveryReceipt,
  NodeId,
  OutgoingQueueRow,
  OutgoingState,
  Storage,
} from "@relaymesh/core";
import type { NeighborRegistry } from "./neighbor-registry.js";

/**
 * One outgoing queue row with its stored receipts. Each receipt carries its own `receiptType`.
 * A `done` row means a Hop_Receipt was stored by the next hop; it does not mean the
 * destination received the message.
 */
export type StatusOutgoingRow = OutgoingQueueRow & { receipts: DeliveryReceipt[] };

/** Body of `GET /status` (design section 8). */
export interface StatusBody {
  nodeId: NodeId;
  neighbors: { nodeId: NodeId; url: string }[];
  queues: {
    outgoing: {
      pending: number;
      in_flight: number;
      done: number;
      failed: number;
      rows: StatusOutgoingRow[];
    };
    incoming: { pending: number };
  };
}

export type StatusResult = { ok: true; value: StatusBody } | { ok: false; code: "storage_error" };

/**
 * Builds the status body from persistent storage only (Requirements 7.2 to 7.9).
 * Makes one `listOutgoing()` call, one `listPendingIncoming()` call and one
 * `getDeliveryReceipts(messageId)` call per outgoing row. Counts are tallied from row
 * `state`; the Outcome_Ledger is never consulted. Never throws: any storage error,
 * or a storage call that throws, yields `{ ok: false, code: "storage_error" }`.
 */
export function buildStatus(
  storage: Storage,
  neighbors: NeighborRegistry,
  localNodeId: NodeId,
): StatusResult {
  try {
    const outgoing = storage.listOutgoing();
    if (!outgoing.ok) return { ok: false, code: "storage_error" };

    const incoming = storage.listPendingIncoming();
    if (!incoming.ok) return { ok: false, code: "storage_error" };

    const counts: Record<OutgoingState, number> = { pending: 0, in_flight: 0, done: 0, failed: 0 };
    const rows: StatusOutgoingRow[] = [];
    for (const row of outgoing.value) {
      const receipts = storage.getDeliveryReceipts(row.messageId);
      if (!receipts.ok) return { ok: false, code: "storage_error" };
      counts[row.state] += 1;
      rows.push({ ...row, receipts: receipts.value.map((r) => ({ ...r })) });
    }

    return {
      ok: true,
      value: {
        nodeId: localNodeId,
        neighbors: neighbors.all().map((n) => ({ nodeId: n.nodeId, url: n.url })),
        queues: {
          outgoing: { ...counts, rows },
          incoming: { pending: incoming.value.length },
        },
      },
    };
  } catch {
    return { ok: false, code: "storage_error" };
  }
}
