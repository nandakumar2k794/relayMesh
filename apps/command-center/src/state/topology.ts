import type { AgentId } from "../api/types.js";
import { retryingCount, type AgentSnapshot, type Snapshots } from "./metrics.js";
import type { Submission } from "./submissions.js";

export type Reach = "green" | "amber" | "red" | "grey";

/**
 * grey: first check not finished. red: latest /status check failed.
 * amber: reachable but has failed or retrying outgoing rows. green: reachable and clean.
 */
export function reachability(s: AgentSnapshot): Reach {
  if (s.checking) return "grey";
  if (s.status === null) return "red";
  const out = s.status.queues.outgoing;
  return out.failed > 0 || retryingCount(s.status) > 0 ? "amber" : "green";
}

export function otherAgent(id: AgentId): AgentId {
  return id === "a" ? "b" : "a";
}

/**
 * What `from`'s /status says about the other agent.
 * matches: it lists a neighbor whose nodeId equals the verified nodeId of `to`.
 * unverified: it lists neighbors but `to` is unreachable, so identity cannot be compared.
 * none: it lists no neighbor that matches `to`. unknown: `from` is unreachable.
 */
export type NeighborReport = "matches" | "unverified" | "none" | "unknown";

export function neighborReport(from: AgentSnapshot, to: AgentSnapshot): NeighborReport {
  if (from.status === null) return "unknown";
  const list = from.status.neighbors;
  if (list.length === 0) return "none";
  if (to.status === null) return "unverified";
  const targetId = to.status.nodeId;
  return list.some((n) => n.nodeId === targetId) ? "matches" : "none";
}

/** A link is drawn only when at least one agent actually reports a neighbor for it. */
export function linkDrawn(snapshots: Snapshots): boolean {
  const reports = [neighborReport(snapshots.a, snapshots.b), neighborReport(snapshots.b, snapshots.a)];
  return reports.some((r) => r === "matches" || r === "unverified");
}

export interface PacketRoute {
  from: AgentId;
  to: AgentId;
}

/**
 * Route for a packet animation of a real submission, or null when no honest route exists:
 * the sender must report the next hop as a neighbor and the other agent must be reachable
 * with that exact nodeId.
 */
export function packetRoute(sub: Submission, snapshots: Snapshots): PacketRoute | null {
  const from = sub.agent;
  const to = otherAgent(from);
  const fromStatus = snapshots[from].status;
  const toStatus = snapshots[to].status;
  if (fromStatus === null || toStatus === null) return null;
  if (!fromStatus.neighbors.some((n) => n.nodeId === sub.nextHopNodeId)) return null;
  if (toStatus.nodeId !== sub.nextHopNodeId) return null;
  return { from, to };
}

export type MessagePhase = "queued" | "retrying" | "hop-receipt" | "failed" | "unknown";

/**
 * Phase of a submitted message from the sender's latest /status row.
 * hop-receipt means the next hop stored the bundle, not end-to-end delivery.
 * unknown: sender unreachable or the row is not in its status.
 */
export function messagePhase(sub: Submission, snapshots: Snapshots): MessagePhase {
  const status = snapshots[sub.agent].status;
  if (status === null) return "unknown";
  const row = status.queues.outgoing.rows.find((r) => r.messageId === sub.messageId);
  if (row === undefined) return "unknown";
  switch (row.state) {
    case "done":
      return "hop-receipt";
    case "failed":
      return "failed";
    case "pending":
      return row.attemptCount > 0 ? "retrying" : "queued";
    case "in_flight":
      return "queued";
  }
}
