import { useEffect, useRef, useState, type KeyboardEvent } from "react";
import type { AgentId } from "../api/types.js";
import { useStatus } from "../state/StatusProvider.js";
import { AGENT_IDS, retryingCount, type AgentSnapshot } from "../state/metrics.js";
import {
  linkDrawn,
  messagePhase,
  neighborReport,
  otherAgent,
  packetRoute,
  reachability,
  type MessagePhase,
  type NeighborReport,
  type PacketRoute,
  type Reach,
} from "../state/topology.js";

const VIEW_W = 800;
const VIEW_H = 330;
const NODE_R = 58;
const POS: Record<AgentId, { x: number; y: number }> = { a: { x: 170, y: 150 }, b: { x: 630, y: 150 } };
const PACKET_MS = 1400;
/** A submission older than this is not replayed as an animation (e.g. when opening the page later). */
const FRESH_MS = 5000;

const REACH_TEXT: Record<Reach, string> = {
  green: "Reachable",
  amber: "Reachable, failed or retrying rows",
  red: "Unreachable",
  grey: "Checking",
};

const PHASE_TEXT: Record<MessagePhase, string> = {
  queued: "Queued at sender. Waiting for the hop transfer.",
  retrying: "Sender is retrying the hop transfer.",
  "hop-receipt": "Hop receipt recorded: the neighbor stored the bundle. This is not end-to-end delivery.",
  failed: "Sender marked the transfer failed.",
  unknown: "Sender status does not currently list this message.",
};

const REPORT_TEXT: Record<NeighborReport, string> = {
  matches: "Lists the other agent as a neighbor",
  unverified: "Lists a neighbor; the other agent is unreachable so its identity is unverified",
  none: "Reports no matching neighbor",
  unknown: "Unavailable (agent unreachable)",
};

function usePrefersReducedMotion(): boolean {
  const [reduced, setReduced] = useState(() => window.matchMedia("(prefers-reduced-motion: reduce)").matches);
  useEffect(() => {
    const mq = window.matchMedia("(prefers-reduced-motion: reduce)");
    const on = (): void => setReduced(mq.matches);
    mq.addEventListener("change", on);
    return () => mq.removeEventListener("change", on);
  }, []);
  return reduced;
}

function short(id: string): string {
  return id.length > 18 ? `${id.slice(0, 8)}…${id.slice(-6)}` : id;
}

function clock(at: number | null): string {
  return at === null ? "Never" : new Date(at).toLocaleTimeString([], { hour12: false });
}

function queueLine(s: AgentSnapshot): string {
  if (s.status === null) return "Queues unavailable";
  const o = s.status.queues.outgoing;
  return `out ${o.pending + o.in_flight} · in ${s.status.queues.incoming.pending} · done ${o.done}`;
}

/** Moves the packet circle along the link using requestAnimationFrame; no state updates per frame. */
function Packet({ route, onDone }: { route: PacketRoute; onDone: () => void }) {
  const ref = useRef<SVGCircleElement>(null);
  useEffect(() => {
    const x0 = POS[route.from].x + (route.from === "a" ? NODE_R : -NODE_R);
    const x1 = POS[route.to].x + (route.to === "a" ? NODE_R : -NODE_R);
    const start = performance.now();
    let frame = 0;
    const tick = (now: number): void => {
      const t = Math.min(1, (now - start) / PACKET_MS);
      const eased = t < 0.5 ? 2 * t * t : 1 - Math.pow(-2 * t + 2, 2) / 2;
      ref.current?.setAttribute("cx", String(x0 + (x1 - x0) * eased));
      if (t < 1) frame = requestAnimationFrame(tick);
      else onDone();
    };
    frame = requestAnimationFrame(tick);
    return () => cancelAnimationFrame(frame);
  }, [route, onDone]);
  return <circle ref={ref} className="topo-packet" cx={POS[route.from].x} cy={POS.a.y} r={7} />;
}

export function Topology() {
  const { snapshots, lastOkAt, lastSubmission, refresh, refreshing } = useStatus();
  const reduced = usePrefersReducedMotion();
  const [selected, setSelected] = useState<AgentId>("a");
  const [packet, setPacket] = useState<{ key: number; route: PacketRoute } | null>(null);
  const latest = useRef(snapshots);
  latest.current = snapshots;

  useEffect(() => {
    if (lastSubmission === null || reduced) return;
    if (Date.now() - lastSubmission.at > FRESH_MS) return;
    const route = packetRoute(lastSubmission, latest.current);
    if (route !== null) setPacket({ key: lastSubmission.id, route });
  }, [lastSubmission, reduced]);

  const drawn = linkDrawn(snapshots);
  const phase = lastSubmission === null ? null : messagePhase(lastSubmission, snapshots);
  const senderGlow = lastSubmission !== null && (phase === "queued" || phase === "retrying") ? lastSubmission.agent : null;
  const receiverGlow = lastSubmission !== null && phase === "hop-receipt" ? otherAgent(lastSubmission.agent) : null;
  const aReports = neighborReport(snapshots.a, snapshots.b);
  const bReports = neighborReport(snapshots.b, snapshots.a);
  const linkX0 = POS.a.x + NODE_R;
  const linkX1 = POS.b.x - NODE_R;

  const onKey = (id: AgentId) => (e: KeyboardEvent<SVGGElement>) => {
    if (e.key === "Enter" || e.key === " ") {
      e.preventDefault();
      setSelected(id);
    }
  };

  const sel = snapshots[selected];
  const selStatus = sel.status;

  return (
    <div className="page">
      <section className="card topo-card">
        <h3 className="card-title">
          Network topology
          <button type="button" className="btn" onClick={() => void refresh()} disabled={refreshing}>
            {refreshing ? "Refreshing…" : "Refresh"}
          </button>
        </h3>

        <svg
          className={`topo-svg${reduced ? " reduced" : ""}`}
          viewBox={`0 0 ${VIEW_W} ${VIEW_H}`}
          role="group"
          aria-label="Diagram of relay Agent A and Agent B and the neighbor link reported by their status"
        >
          <defs>
            <linearGradient id="topo-link" x1="0" x2="1">
              <stop offset="0" stopColor="var(--cyan)" />
              <stop offset="1" stopColor="var(--teal)" />
            </linearGradient>
          </defs>

          {drawn ? (
            <g>
              <line className="topo-link-glow" x1={linkX0} y1={POS.a.y} x2={linkX1} y2={POS.b.y} />
              <line className="topo-link" x1={linkX0} y1={POS.a.y} x2={linkX1} y2={POS.b.y} />
              <text className="topo-link-label" x={VIEW_W / 2} y={POS.a.y - 14} textAnchor="middle">
                direct neighbor link
              </text>
              <text className="topo-link-sub" x={VIEW_W / 2} y={POS.a.y + 26} textAnchor="middle">
                A: {aReports === "matches" ? "reports B" : aReports === "unverified" ? "reports a neighbor" : "no match"} · B:{" "}
                {bReports === "matches" ? "reports A" : bReports === "unverified" ? "reports a neighbor" : "no match"}
              </text>
              {packet !== null && !reduced && <Packet key={packet.key} route={packet.route} onDone={() => setPacket(null)} />}
            </g>
          ) : (
            <text className="topo-link-sub" x={VIEW_W / 2} y={POS.a.y + 4} textAnchor="middle">
              No link drawn: no agent reports a neighbor
            </text>
          )}

          {AGENT_IDS.map((id) => {
            const s = snapshots[id];
            const reach = reachability(s);
            const glow = senderGlow === id ? "sender" : receiverGlow === id ? "receiver" : "";
            return (
              <g
                key={id}
                className={`topo-node reach-${reach}${selected === id ? " selected" : ""}${glow ? ` glow-${glow}` : ""}`}
                transform={`translate(${POS[id].x} ${POS[id].y})`}
                role="button"
                tabIndex={0}
                aria-pressed={selected === id}
                aria-label={`Agent ${id.toUpperCase()}: ${REACH_TEXT[reach]}. Show details`}
                onClick={() => setSelected(id)}
                onKeyDown={onKey(id)}
              >
                {reach === "green" && <circle className="topo-pulse" r={NODE_R} />}
                {glow !== "" && <circle className="topo-glow" r={NODE_R + 10} />}
                <circle className="topo-body" r={NODE_R} />
                <circle className="topo-ring" r={NODE_R} />
                <text className="topo-letter" y={9} textAnchor="middle">
                  {id.toUpperCase()}
                </text>
                <text className="topo-name" y={NODE_R + 24} textAnchor="middle">
                  {s.status !== null ? `Agent ${id.toUpperCase()} · ${short(s.status.nodeId)}` : `Agent ${id.toUpperCase()}`}
                </text>
                <text className="topo-queue" y={NODE_R + 44} textAnchor="middle">
                  {queueLine(s)}
                </text>
                <text className="topo-queue" y={NODE_R + 62} textAnchor="middle">
                  last OK {clock(lastOkAt[id])}
                </text>
                {glow !== "" && (
                  <text className="topo-tag" y={-NODE_R - 14} textAnchor="middle">
                    {glow === "sender" ? "sender" : "stored by neighbor"}
                  </text>
                )}
              </g>
            );
          })}
        </svg>

        <ul className="topo-legend" aria-label="Legend">
          {(["green", "amber", "red", "grey"] as const).map((r) => (
            <li key={r}>
              <span className={`legend-dot reach-${r}`} aria-hidden="true" /> {REACH_TEXT[r]}
            </li>
          ))}
        </ul>

        <div className="topo-caption" aria-live="polite">
          {lastSubmission === null || phase === null ? (
            <span>No message submitted from this dashboard yet. A packet appears only after a real successful POST /messages.</span>
          ) : (
            <span>
              Last submission: <code>{short(lastSubmission.messageId)}</code> accepted by Agent {lastSubmission.agent.toUpperCase()} for next hop{" "}
              <code>{short(lastSubmission.nextHopNodeId)}</code>. {PHASE_TEXT[phase]}
              {phase !== "hop-receipt" && packetRoute(lastSubmission, snapshots) === null && !reduced
                ? " No packet animation: the link is not reported or the neighbor is unreachable."
                : ""}
            </span>
          )}
        </div>

        <p className="topo-note">
          Only direct single-hop links are shown. A hop receipt means the neighbor stored the bundle. It does not mean the message reached its final
          destination.
        </p>
      </section>

      <section className="card" aria-live="polite">
        <h3 className="card-title">
          Agent {selected.toUpperCase()} details <span className="muted">{REACH_TEXT[reachability(sel)]}</span>
        </h3>
        <dl className="topo-details">
          <dt>Node ID</dt>
          <dd>{selStatus !== null ? <code>{selStatus.nodeId}</code> : "Unavailable"}</dd>
          <dt>Last status check</dt>
          <dd>{clock(sel.lastCheckedAt)}</dd>
          <dt>Last successful check</dt>
          <dd>{clock(lastOkAt[selected])}</dd>
          {sel.status === null && sel.error !== null && (
            <>
              <dt>Error</dt>
              <dd>{sel.error}</dd>
            </>
          )}
          <dt>Neighbor report</dt>
          <dd>{REPORT_TEXT[selected === "a" ? aReports : bReports]}</dd>
          <dt>Neighbors</dt>
          <dd>
            {selStatus === null
              ? "Unavailable"
              : selStatus.neighbors.length === 0
                ? "None reported"
                : selStatus.neighbors.map((n) => (
                    <div key={n.nodeId}>
                      <code>{n.nodeId}</code> <span className="muted">{n.url}</span>
                    </div>
                  ))}
          </dd>
          <dt>Outgoing queue</dt>
          <dd>
            {selStatus === null
              ? "Unavailable"
              : `pending ${selStatus.queues.outgoing.pending} · in flight ${selStatus.queues.outgoing.in_flight} · hop receipt ${selStatus.queues.outgoing.done} · failed ${selStatus.queues.outgoing.failed} · retrying ${retryingCount(selStatus)}`}
          </dd>
          <dt>Incoming pending</dt>
          <dd>{selStatus === null ? "Unavailable" : selStatus.queues.incoming.pending}</dd>
        </dl>
        {selStatus !== null && selStatus.queues.outgoing.rows.length > 0 && (
          <>
            <h4 className="topo-sub">Recent outgoing rows</h4>
            <ul className="topo-rows">
              {selStatus.queues.outgoing.rows.slice(-5).reverse().map((r) => (
                <li key={r.messageId}>
                  <code>{short(r.messageId)}</code> → <code>{short(r.nextHopNodeId)}</code>
                  <span className={`topo-state st-${r.state}`}>{r.state === "done" ? "hop receipt" : r.state.replace("_", " ")}</span>
                  <span className="muted">attempts {r.attemptCount}</span>
                </li>
              ))}
            </ul>
          </>
        )}
      </section>
    </div>
  );
}
