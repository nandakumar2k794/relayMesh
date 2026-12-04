import type { UnsupportedScenario } from "./types.js";

const RELAY_TESTS = "nodes/relay-agent/src/__tests__";
const NO_HTTP = "The agent HTTP API (POST /messages, POST /bundles, GET /status) offers no way to trigger or observe this from a browser.";

/** Scenarios the dashboard cannot run honestly. They have no run button. */
export const UNSUPPORTED: readonly UnsupportedScenario[] = [
  {
    id: "restart-recovery",
    name: "Restart recovery",
    reason: `${NO_HTTP} Restarting an agent process is outside the dashboard's reach.`,
    coveredBy: `${RELAY_TESTS}/restart-recovery.test.ts, recovery-*.test.ts`,
  },
  {
    id: "in-flight-recovery",
    name: "In-flight row recovery",
    reason: `${NO_HTTP} It needs a crash between send and settlement.`,
    coveredBy: `${RELAY_TESTS}/sender-recovery.test.ts, recovery-reconstruct.test.ts`,
  },
  {
    id: "receiver-persistence-failure",
    name: "Receiver persistence failure",
    reason: `${NO_HTTP} It needs storage to fail on demand.`,
    coveredBy: `${RELAY_TESTS}/receive-pipeline.test.ts, helpers/failing-storage.ts`,
  },
  {
    id: "sender-settlement-failure",
    name: "Sender settlement failure",
    reason: `${NO_HTTP} It needs the sender's storage to fail after a neighbor accepted the bundle.`,
    coveredBy: `${RELAY_TESTS}/sender-settlement.test.ts, two-agent-reliability.test.ts`,
  },
  {
    id: "backoff-exhaustion",
    name: "Backoff exhaustion",
    reason: "Reaching maxAttempts takes longer than a bounded in-page observation and needs a neighbor that stays down. The dashboard cannot control either.",
    coveredBy: `${RELAY_TESTS}/sender-pass.test.ts, two-agent-delivery.test.ts`,
  },
  {
    id: "fault-injection",
    name: "Fault injection (drops, delays, storage faults)",
    reason: "The agent exposes no fault-injection endpoint, and the dashboard will not simulate faults it cannot cause.",
    coveredBy: `${RELAY_TESTS}/two-agent-reliability.test.ts, helpers/stub-neighbor.ts`,
  },
  {
    id: "multi-hop",
    name: "Multi-hop forwarding",
    reason: "The agent only sends to direct neighbors and POST /bundles never forwards. This demo has two nodes.",
  },
  {
    id: "end-to-end-ack",
    name: "End-to-end acknowledgement",
    reason: "POST /bundles rejects ACK bundles (unsupported_kind) and the receiver never generates one. Only hop receipts exist.",
  },
  {
    id: "signing-encryption",
    name: "Signing and encryption in the delivery flow",
    reason: "Bundle.signature is only type-checked. The delivery flow does not sign, verify or encrypt payloads.",
  },
];
