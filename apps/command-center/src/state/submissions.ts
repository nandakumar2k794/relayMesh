import type { AgentId } from "../api/types.js";

/** A real, successful POST /messages result (HTTP 2xx from the agent). */
export interface Submission {
  /** Monotonic id; changes on every recorded submission. */
  id: number;
  /** Agent that accepted the message. */
  agent: AgentId;
  messageId: string;
  nextHopNodeId: string;
  /** Epoch ms when the response was recorded. */
  at: number;
}
