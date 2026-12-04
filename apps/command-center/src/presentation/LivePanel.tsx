import type { ReactElement } from "react";
import type { AgentId, StatusOutgoingRow } from "../api/types.js";
import { AGENT_IDS, type Snapshots } from "../state/metrics.js";
import type { SceneId } from "./scenes.js";

interface HopReceiptFound {
  agent: AgentId;
  row: StatusOutgoingRow;
}

/** First outgoing row that has a recorded hop receipt (state done or receipts present), if any. */
export function findHopReceipt(snapshots: Snapshots): HopReceiptFound | null {
  for (const agent of AGENT_IDS) {
    const rows = snapshots[agent].status?.queues.outgoing.rows ?? [];
    const row = rows.find((r) => r.state === "done" || r.receipts.length > 0);
    if (row !== undefined) return { agent, row };
  }
  return null;
}

function NoData({ children }: { children: string }) {
  return (
    <p className="pres-nodata">
      <strong>No live data yet.</strong> {children}
    </p>
  );
}

function AgentColumns({ snapshots, render }: { snapshots: Snapshots; render: (agent: AgentId) => ReactElement }) {
  return (
    <div className="pres-live-cols">
      {AGENT_IDS.map((agent) => {
        const st = snapshots[agent].status;
        return (
          <div key={agent} className="pres-live-col">
            <h4>Node {agent.toUpperCase()}</h4>
            {st === null ? <p className="pres-nodata-inline">Agent not reachable</p> : render(agent)}
          </div>
        );
      })}
    </div>
  );
}

/** Live panel for scenes labelled "Live data". Reads snapshots only; never sends anything. */
export function LivePanel({ scene, snapshots }: { scene: SceneId; snapshots: Snapshots }) {
  const anyReachable = AGENT_IDS.some((a) => snapshots[a].status !== null);
  if (!anyReachable) {
    return <NoData>Neither agent answered GET /status. Start the relay agents to see real values here.</NoData>;
  }

  if (scene === "persistence") {
    return (
      <AgentColumns
        snapshots={snapshots}
        render={(agent) => {
          const st = snapshots[agent].status;
          if (st === null) return <></>;
          const o = st.queues.outgoing;
          return (
            <dl className="pres-dl">
              <dt>Node ID</dt>
              <dd className="mono">{st.nodeId}</dd>
              <dt>Outgoing pending</dt>
              <dd>{o.pending}</dd>
              <dt>Outgoing in flight</dt>
              <dd>{o.in_flight}</dd>
            </dl>
          );
        }}
      />
    );
  }

  if (scene === "store-forward") {
    return (
      <AgentColumns
        snapshots={snapshots}
        render={(agent) => {
          const st = snapshots[agent].status;
          if (st === null) return <></>;
          return (
            <dl className="pres-dl">
              <dt>Node ID</dt>
              <dd className="mono">{st.nodeId}</dd>
              <dt>Neighbors</dt>
              <dd className="mono">{st.neighbors.length === 0 ? "none configured" : st.neighbors.map((n) => n.nodeId).join(", ")}</dd>
              <dt>Incoming pending</dt>
              <dd>{st.queues.incoming.pending}</dd>
              <dt>Outgoing in flight</dt>
              <dd>{st.queues.outgoing.in_flight}</dd>
            </dl>
          );
        }}
      />
    );
  }

  // hop-receipt
  const found = findHopReceipt(snapshots);
  if (found === null) {
    return <NoData>No hop receipt row exists on either agent. Send a message from the Message Console, then return here.</NoData>;
  }
  const { agent, row } = found;
  const receipt = row.receipts[0];
  return (
    <dl className="pres-dl pres-dl-wide">
      <dt>Sender</dt>
      <dd>Node {agent.toUpperCase()}</dd>
      <dt>Message ID</dt>
      <dd className="mono">{row.messageId}</dd>
      <dt>Next hop</dt>
      <dd className="mono">{row.nextHopNodeId}</dd>
      <dt>Queue state</dt>
      <dd>{row.state === "done" ? "settled (hop receipt)" : row.state.replace("_", " ")}</dd>
      <dt>Receipt type</dt>
      <dd>{receipt === undefined ? "not listed on this row" : receipt.receiptType}</dd>
      <dt>Attempts</dt>
      <dd>{row.attemptCount}</dd>
    </dl>
  );
}
