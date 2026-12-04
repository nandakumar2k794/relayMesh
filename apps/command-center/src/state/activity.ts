import type { AgentId, StatusBody } from "../api/types.js";

export type ActivityLevel = "info" | "success" | "warn" | "error";
export type ActivitySource = "api" | "status";

export interface ActivityEvent {
  id: number;
  at: number;
  level: ActivityLevel;
  source: ActivitySource;
  agent?: AgentId;
  text: string;
}

export type NewActivity = Omit<ActivityEvent, "id" | "at">;

export const ACTIVITY_CAP = 100;

/** Prepend an event and keep only the newest `cap` entries. Pure. */
export function appendActivity(
  log: readonly ActivityEvent[],
  event: ActivityEvent,
  cap: number = ACTIVITY_CAP,
): ActivityEvent[] {
  return [event, ...log].slice(0, cap);
}

const label = (agent: AgentId): string => `Agent ${agent.toUpperCase()}`;

/**
 * Describe real differences between two consecutive successful status snapshots.
 * `prev === null` means the agent was previously unknown or unreachable.
 */
export function diffStatus(agent: AgentId, prev: StatusBody | null, next: StatusBody): NewActivity[] {
  const out: NewActivity[] = [];
  const name = label(agent);
  if (prev === null) {
    out.push({
      level: "success",
      source: "status",
      agent,
      text: `${name} status verified (node ${next.nodeId}, ${next.neighbors.length} neighbor(s))`,
    });
    return out;
  }
  const pq = prev.queues;
  const nq = next.queues;
  const counters: [string, number, number][] = [
    ["outgoing queued", pq.outgoing.pending, nq.outgoing.pending],
    ["outgoing in flight", pq.outgoing.in_flight, nq.outgoing.in_flight],
    ["hop receipts (neighbor stored)", pq.outgoing.done, nq.outgoing.done],
    ["failed", pq.outgoing.failed, nq.outgoing.failed],
    ["incoming pending", pq.incoming.pending, nq.incoming.pending],
  ];
  for (const [what, a, b] of counters) {
    if (a !== b) {
      out.push({
        level: what === "failed" && b > a ? "warn" : "info",
        source: "status",
        agent,
        text: `${name} ${what}: ${a} \u2192 ${b}`,
      });
    }
  }
  const prevRows = new Map(pq.outgoing.rows.map((r) => [r.messageId, r]));
  for (const row of nq.outgoing.rows) {
    const before = prevRows.get(row.messageId);
    if (before === undefined) {
      out.push({ level: "info", source: "status", agent, text: `${name} queued ${shortId(row.messageId)} for ${row.nextHopNodeId}` });
    } else if (before.state !== row.state) {
      out.push({
        level: row.state === "failed" ? "warn" : row.state === "done" ? "success" : "info",
        source: "status",
        agent,
        text: `${name} ${shortId(row.messageId)}: ${before.state} \u2192 ${row.state}`,
      });
    } else if (row.attemptCount > before.attemptCount && row.state === "pending") {
      out.push({
        level: "warn",
        source: "status",
        agent,
        text: `${name} ${shortId(row.messageId)} retry scheduled (attempt ${row.attemptCount})`,
      });
    }
  }
  return out;
}

export function shortId(id: string): string {
  return id.length > 12 ? `${id.slice(0, 8)}\u2026` : id;
}
