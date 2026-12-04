import type { AgentId, StatusBody } from "../api/types.js";

export type ConnectionState = "checking" | "connected" | "partial" | "disconnected";

export interface AgentSnapshot {
  /** Last successfully verified status, only while the agent is currently reachable. */
  status: StatusBody | null;
  /** Message of the last failed check, if the latest check failed. */
  error: string | null;
  /** Epoch ms of the last completed check (success or failure). */
  lastCheckedAt: number | null;
  /** True until the first check completes. */
  checking: boolean;
}

export type Snapshots = Record<AgentId, AgentSnapshot>;

export const AGENT_IDS: readonly AgentId[] = ["a", "b"];

export function initialSnapshots(): Snapshots {
  const empty: AgentSnapshot = { status: null, error: null, lastCheckedAt: null, checking: true };
  return { a: { ...empty }, b: { ...empty } };
}

/** Connected only when every agent's /status was verified by the latest check. */
export function connectionState(s: Snapshots): ConnectionState {
  const all = AGENT_IDS.map((id) => s[id]);
  if (all.some((x) => x.checking)) return "checking";
  const ok = all.filter((x) => x.status !== null).length;
  if (ok === all.length) return "connected";
  return ok > 0 ? "partial" : "disconnected";
}

export interface Metrics {
  agentsReachable: number;
  agentsTotal: number;
  /** Each value is null (Unavailable) unless every agent is reachable. */
  outgoingQueued: number | null;
  incomingPending: number | null;
  hopReceipts: number | null;
  failedOrRetrying: number | null;
}

function sum(s: Snapshots, pick: (b: StatusBody) => number): number | null {
  let total = 0;
  for (const id of AGENT_IDS) {
    const st = s[id].status;
    if (st === null) return null;
    total += pick(st);
  }
  return total;
}

/** Rows still pending after at least one attempt are retrying. */
export function retryingCount(b: StatusBody): number {
  return b.queues.outgoing.rows.filter((r) => r.state === "pending" && r.attemptCount > 0).length;
}

export function computeMetrics(s: Snapshots): Metrics {
  return {
    agentsReachable: AGENT_IDS.filter((id) => s[id].status !== null).length,
    agentsTotal: AGENT_IDS.length,
    outgoingQueued: sum(s, (b) => b.queues.outgoing.pending + b.queues.outgoing.in_flight),
    incomingPending: sum(s, (b) => b.queues.incoming.pending),
    hopReceipts: sum(s, (b) => b.queues.outgoing.done),
    failedOrRetrying: sum(s, (b) => b.queues.outgoing.failed + retryingCount(b)),
  };
}
