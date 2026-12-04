import type { ReactNode } from "react";
import { IconAlert, IconArrow, IconCheck, IconInbox, IconQueue, IconRefresh, IconServer } from "../icons.js";
import { hashFor } from "../nav.js";
import { useStatus } from "../state/StatusProvider.js";
import { AGENT_IDS, retryingCount } from "../state/metrics.js";
import type { AgentId } from "../api/types.js";

function fmt(n: number | null): string {
  return n === null ? "Unavailable" : String(n);
}

function MetricCard(props: { icon: ReactNode; label: string; value: string; note?: string; tone: "cyan" | "teal" | "green" | "amber" | "red" }) {
  const unavailable = props.value === "Unavailable";
  return (
    <div className={`card metric tone-${props.tone}`}>
      <div className="metric-head">
        <span className="metric-icon">{props.icon}</span>
        <span className="metric-label">{props.label}</span>
      </div>
      <div className={`metric-value${unavailable ? " metric-unavailable" : ""}`}>{props.value}</div>
      {props.note !== undefined && <div className="metric-note">{props.note}</div>}
    </div>
  );
}

function time(at: number): string {
  return new Date(at).toLocaleTimeString([], { hour12: false });
}

export function Overview() {
  const { metrics, snapshots, activity, refresh, refreshing } = useStatus();
  const perAgent = (id: AgentId, pick: (s: NonNullable<(typeof snapshots)["a"]["status"]>) => number): string => {
    const st = snapshots[id].status;
    return st === null ? "Unavailable" : String(pick(st));
  };

  return (
    <div className="page">
      <section className="hero card">
        <div>
          <h2 className="hero-title">Relay network overview</h2>
          <p className="hero-sub">
            Live readings from the two relay agents. Figures describe hop-level activity between neighboring agents, not end-to-end delivery.
          </p>
        </div>
        <div className="hero-actions">
          <button type="button" className="btn btn-primary" onClick={() => void refresh()} disabled={refreshing}>
            <IconRefresh size={16} /> {refreshing ? "Refreshing…" : "Refresh status"}
          </button>
          <a className="btn" href={hashFor("topology")}>
            Network Topology <IconArrow size={16} />
          </a>
          <a className="btn" href={hashFor("console")}>
            Message Console <IconArrow size={16} />
          </a>
        </div>
      </section>

      <section className="metrics" aria-label="Metrics">
        <MetricCard
          tone="cyan"
          icon={<IconServer />}
          label="Agents reachable"
          value={`${metrics.agentsReachable} / ${metrics.agentsTotal}`}
          note="Verified through /status"
        />
        <MetricCard
          tone="teal"
          icon={<IconQueue />}
          label="Outgoing queued"
          value={fmt(metrics.outgoingQueued)}
          note={AGENT_IDS.map((id) => `${id.toUpperCase()}: ${perAgent(id, (s) => s.queues.outgoing.pending + s.queues.outgoing.in_flight)}`).join("  ·  ")}
        />
        <MetricCard
          tone="cyan"
          icon={<IconInbox />}
          label="Incoming pending"
          value={fmt(metrics.incomingPending)}
          note={AGENT_IDS.map((id) => `${id.toUpperCase()}: ${perAgent(id, (s) => s.queues.incoming.pending)}`).join("  ·  ")}
        />
        <MetricCard
          tone="green"
          icon={<IconCheck />}
          label="Completed"
          value={fmt(metrics.hopReceipts)}
          note="Hop receipt (neighbor stored)"
        />
        <MetricCard
          tone="amber"
          icon={<IconAlert />}
          label="Failed / retrying"
          value={fmt(metrics.failedOrRetrying)}
          note={AGENT_IDS.map((id) => `${id.toUpperCase()}: ${perAgent(id, (s) => s.queues.outgoing.failed + retryingCount(s))}`).join("  ·  ")}
        />
      </section>

      <div className="grid-2">
        <section className="card">
          <h3 className="card-title">Agents</h3>
          <ul className="agent-list">
            {AGENT_IDS.map((id) => {
              const s = snapshots[id];
              const state = s.checking ? "checking" : s.status !== null ? "up" : "down";
              return (
                <li key={id} className="agent-row">
                  <span className={`dot dot-${state}`} aria-hidden="true" />
                  <div className="agent-main">
                    <div className="agent-name">Agent {id.toUpperCase()}</div>
                    <div className="agent-sub">
                      {s.status !== null
                        ? `Node ${s.status.nodeId} · ${s.status.neighbors.length} neighbor(s)`
                        : s.checking
                          ? "Checking…"
                          : `Unreachable: ${s.error ?? "unknown error"}`}
                    </div>
                  </div>
                  <div className="agent-time">{s.lastCheckedAt === null ? "" : time(s.lastCheckedAt)}</div>
                </li>
              );
            })}
          </ul>
        </section>

        <section className="card">
          <h3 className="card-title">
            Recent activity <span className="muted">Last {Math.min(activity.length, 12)} of {activity.length}</span>
          </h3>
          {activity.length === 0 ? (
            <p className="empty">No events yet. Events appear when real status checks or API calls complete.</p>
          ) : (
            <ul className="activity">
              {activity.slice(0, 12).map((e) => (
                <li key={e.id} className={`activity-row lvl-${e.level}`}>
                  <span className="activity-time">{time(e.at)}</span>
                  <span className="activity-src">{e.source}</span>
                  <span className="activity-text">{e.text}</span>
                </li>
              ))}
            </ul>
          )}
        </section>
      </div>
    </div>
  );
}
