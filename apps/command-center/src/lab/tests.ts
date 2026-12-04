import { createClient } from "../api/client.js";
import type { AgentId, CreateMessageRequest, CreateMessageResponse, StatusOutgoingRow } from "../api/types.js";
import { check, describeObserved, isoTime, pretty, rawPost, rejectionChecks, settle, type Observed } from "./http.js";
import type { Check, LabEnv, LabTest, Outcome } from "./types.js";

const ZERO_NODE = "0".repeat(64);
const agentName = (a: AgentId): string => `Agent ${a.toUpperCase()}`;

function fromChecks(checks: Check[], output: string[], expected: string): Outcome {
  const failed = checks.filter((c) => !c.ok);
  return {
    status: failed.length === 0 ? "passed" : "failed",
    expected,
    actual: failed.length === 0 ? "All checks matched." : failed.map((c) => `${c.name}: got ${c.actual}`).join("; "),
    checks,
    output,
  };
}

function skipped(expected: string, reason: string): Outcome {
  return { status: "skipped", expected, actual: reason, checks: [], output: [reason] };
}

type Submission =
  | { kind: "skipped"; reason: string }
  | { kind: "rejected"; observed: Observed; request: CreateMessageRequest }
  | { kind: "accepted"; status: number; rawBody: string; res: CreateMessageResponse; request: CreateMessageRequest };

/** Looks up a direct neighbor from the real /status, then performs one real POST /messages. */
async function submitProbe(env: LabEnv, testId: string): Promise<Submission> {
  const st = await settle(env.client.getStatus(env.agent));
  if (!st.ok) {
    return { kind: "skipped", reason: `${agentName(env.agent)} /status is unavailable (${describeObserved(st.observed)}), so no destination can be chosen.` };
  }
  const neighbor = st.value.neighbors[0];
  if (neighbor === undefined) {
    return { kind: "skipped", reason: `${agentName(env.agent)} reports no neighbors, so there is no direct neighbor to address.` };
  }
  const request: CreateMessageRequest = {
    destinationNodeId: neighbor.nodeId,
    priority: "LOW",
    payload: { type: "testing-lab", test: testId, note: "Synthetic message created by the Testing Lab." },
  };
  const sent = await settle(env.client.createMessageDetailed(env.agent, request));
  if (!sent.ok) return { kind: "rejected", observed: sent.observed, request };
  env.onSubmitted?.(env.agent, sent.value.value);
  return { kind: "accepted", status: sent.value.status, rawBody: sent.value.rawBody, res: sent.value.value, request };
}

const validMessage: LabTest = {
  id: "valid-message",
  name: "Valid message submission",
  description: "Submits a small synthetic DATA message to the agent's direct neighbor through POST /messages.",
  preconditions: ["Selected agent answers GET /status", "The agent reports at least one neighbor"],
  verifies: "The agent accepts a well-formed request with a 2xx status and returns a messageId. Acceptance means queued locally, not delivered.",
  expected: "HTTP 2xx with a messageId, state queued and nextHopNodeId equal to the neighbor.",
  writes: true,
  sideEffect: "Adds one LOW priority outgoing message to the agent's queue. The agent will try to send it to its neighbor.",
  async run(env) {
    const r = await submitProbe(env, "valid-message");
    if (r.kind === "skipped") return skipped(this.expected, r.reason);
    if (r.kind === "rejected") {
      return fromChecks(
        [check("Request accepted", false, "HTTP 2xx", describeObserved(r.observed))],
        [`Request body:\n${JSON.stringify(r.request, null, 2)}`, `Response body:\n${pretty(r.observed.rawBody)}`],
        this.expected,
      );
    }
    const checks = [
      check("HTTP status is 2xx", r.status >= 200 && r.status < 300, "2xx", String(r.status)),
      check("messageId returned", r.res.messageId.length > 0, "non-empty string", r.res.messageId || "(empty)"),
      check("nextHopNodeId is the neighbor", r.res.nextHopNodeId === r.request.destinationNodeId, r.request.destinationNodeId, r.res.nextHopNodeId),
    ];
    return fromChecks(
      checks,
      [`Request body:\n${JSON.stringify(r.request, null, 2)}`, `HTTP ${r.status} response body:\n${pretty(r.rawBody)}`, "Accepted means queued on this agent only."],
      this.expected,
    );
  },
};

interface RawCase {
  label: string;
  expectStatus: number;
  expectCode: string;
  send: (env: LabEnv) => Promise<Observed>;
}

const viaClient = (body: unknown) => async (env: LabEnv): Promise<Observed> => {
  const r = await settle(env.client.createMessageDetailed(env.agent, body as CreateMessageRequest));
  if (r.ok) {
    return { reached: true, failure: null, status: r.value.status, code: null, retryable: null, issueCount: 0, body: undefined, rawBody: r.value.rawBody, message: "accepted" };
  }
  return r.observed;
};

const INVALID_CASES: RawCase[] = [
  { label: "missing payload", expectStatus: 400, expectCode: "invalid_request", send: viaClient({ destinationNodeId: ZERO_NODE }) },
  { label: "malformed destination", expectStatus: 400, expectCode: "invalid_request", send: viaClient({ destinationNodeId: "not-a-node-id", payload: {} }) },
  { label: "unknown field", expectStatus: 400, expectCode: "invalid_request", send: viaClient({ destinationNodeId: ZERO_NODE, payload: {}, bogus: 1 }) },
  { label: "invalid JSON", expectStatus: 400, expectCode: "invalid_json", send: (env) => rawPost(env, "/messages", "{not json", "application/json") },
  { label: "unsupported content type", expectStatus: 415, expectCode: "unsupported_media_type", send: (env) => rawPost(env, "/messages", "hello", "text/plain") },
];

const invalidRequest: LabTest = {
  id: "invalid-request",
  name: "Invalid request rejection",
  description: "Sends five malformed POST /messages requests and checks each real error envelope.",
  preconditions: ["Selected agent is reachable"],
  verifies: "Missing fields, a malformed destination, unknown fields, invalid JSON and a wrong content type are all rejected with their documented 4xx status and code. None of them can enqueue a message.",
  expected: INVALID_CASES.map((c) => `${c.label}: ${c.expectStatus} ${c.expectCode}`).join("; "),
  writes: false,
  async run(env) {
    const checks: Check[] = [];
    const output: string[] = [];
    for (const c of INVALID_CASES) {
      const o = await c.send(env);
      checks.push(...rejectionChecks(c.label, o, c.expectStatus, c.expectCode));
      output.push(`${c.label}: ${describeObserved(o)}${o.issueCount > 0 ? `, ${o.issueCount} issue(s)` : ""}\n${pretty(o.rawBody)}`);
    }
    return fromChecks(checks, output, this.expected);
  },
};

const disconnectedAgent: LabTest = {
  id: "disconnected-agent",
  name: "Disconnected agent",
  description: "Sends GET /status through a client pointed at a local port where nothing is expected to listen.",
  preconditions: ["None. This does not use the selected agent's connection."],
  verifies: "The API client classifies a failed connection as a network or timeout error (or a gateway 502/503/504), and does not report success. This checks the client's failure handling, not that a particular agent is down.",
  expected: "No success. Error kind network or timeout, or an HTTP 502, 503 or 504 gateway error.",
  writes: false,
  async run(env) {
    const client = createClient({ baseUrl: env.unreachableBase, timeoutMs: env.timeoutMs, fetchImpl: env.fetchImpl });
    const r = await settle(client.getStatus(env.agent));
    const target = `${env.unreachableBase}/agents/${env.agent}/status`;
    if (r.ok) {
      return fromChecks(
        [check("Request fails", false, "network, timeout or 502/503/504", "request succeeded")],
        [`GET ${target} returned a valid status, so something is listening there. Pick another unreachable address.`],
        this.expected,
      );
    }
    const o = r.observed;
    const gateway = o.reached && o.status !== null && o.status >= 502 && o.status <= 504;
    const classified = o.failure !== null || gateway;
    return fromChecks(
      [check("Failure classified as unreachable", classified, "network, timeout or 502/503/504", o.failure ?? describeObserved(o))],
      [`GET ${target}`, `Result: ${describeObserved(o)}`, "The request was a GET and changed nothing."],
      this.expected,
    );
  },
};

function sampleBundle(env: LabEnv, destinationNodeId: string): Record<string, unknown> {
  const now = env.now();
  return {
    messageId: env.uuid(),
    originNodeId: env.randomHex(32),
    destinationNodeId,
    priority: "LOW",
    createdAt: now,
    expiresAt: now + 3_600_000,
    hopLimit: 8,
    hopCount: 0,
    payload: { type: "testing-lab", note: "Synthetic bundle created by the Testing Lab." },
    kind: "DATA",
  };
}

const receiverRejects: LabTest = {
  id: "receiver-rejects",
  name: "Receiver rejects bad bundles",
  description: "Posts an invalid bundle and a well-formed bundle addressed to another node to POST /bundles.",
  preconditions: ["Selected agent is reachable"],
  verifies: "Schema validation answers 400 invalid_bundle with issues. A valid bundle for a different destination answers 422 not_destination. Both are rejected before anything is stored.",
  expected: "400 invalid_bundle with at least one issue; 422 not_destination.",
  writes: false,
  async run(env) {
    const bad = await rawPost(env, "/bundles", JSON.stringify({ messageId: "not-a-uuid" }), "application/json");
    const stranger = await rawPost(env, "/bundles", JSON.stringify(sampleBundle(env, env.randomHex(32))), "application/json");
    const checks = [
      ...rejectionChecks("invalid bundle", bad, 400, "invalid_bundle"),
      check("invalid bundle: issues listed", bad.issueCount > 0, ">= 1", String(bad.issueCount)),
      ...rejectionChecks("wrong destination", stranger, 422, "not_destination"),
    ];
    return fromChecks(
      checks,
      [`invalid bundle: ${describeObserved(bad)}\n${pretty(bad.rawBody)}`, `wrong destination: ${describeObserved(stranger)}\n${pretty(stranger.rawBody)}`],
      this.expected,
    );
  },
};

function isRecord(v: unknown): v is Record<string, unknown> {
  return typeof v === "object" && v !== null && !Array.isArray(v);
}

const receiverAccepts: LabTest = {
  id: "receiver-accepts",
  name: "Receiver accepts a valid bundle",
  description: "Posts one unsigned, well-formed bundle addressed to the agent's own node, then posts the identical bundle again.",
  preconditions: ["Selected agent answers GET /status (its node ID is the destination)"],
  verifies: "The receiver stores the bundle and answers 200 with a hop receipt it issued, then answers the repeat with duplicate true. Bundles carry no verified signature in this phase, so no secrets are needed.",
  expected: "First POST: 200, duplicate false, hop receipt from the agent for the messageId. Repeat POST: 200, duplicate true.",
  writes: true,
  sideEffect: "Stores one synthetic bundle in the agent's incoming queue. It is not forwarded and stays there. It cannot be removed from the dashboard.",
  async run(env) {
    const st = await settle(env.client.getStatus(env.agent));
    if (!st.ok) return skipped(this.expected, `${agentName(env.agent)} /status is unavailable (${describeObserved(st.observed)}), so its node ID is unknown.`);
    const nodeId = st.value.nodeId;
    const bundle = sampleBundle(env, nodeId);
    const text = JSON.stringify(bundle);
    const first = await rawPost(env, "/bundles", text, "application/json");
    const second = await rawPost(env, "/bundles", text, "application/json");
    const receipt = (o: Observed): Record<string, unknown> | null => (isRecord(o.body) && isRecord(o.body["receipt"]) ? o.body["receipt"] : null);
    const dup = (o: Observed): unknown => (isRecord(o.body) ? o.body["duplicate"] : undefined);
    const r1 = receipt(first);
    const checks = [
      check("first POST: HTTP status", first.status === 200, "200", describeObserved(first)),
      check("first POST: duplicate", dup(first) === false, "false", String(dup(first))),
      check("first POST: hop receipt", r1?.["receiptType"] === "hop" && r1["messageId"] === bundle["messageId"], `hop receipt for ${String(bundle["messageId"])}`, r1 === null ? "(no receipt)" : JSON.stringify(r1)),
      check("first POST: issued by this node", r1?.["issuingNodeId"] === nodeId, nodeId, String(r1?.["issuingNodeId"])),
      check("repeat POST: HTTP status", second.status === 200, "200", describeObserved(second)),
      check("repeat POST: duplicate", dup(second) === true, "true", String(dup(second))),
    ];
    return fromChecks(
      checks,
      [`Bundle:\n${JSON.stringify(bundle, null, 2)}`, `First response:\n${pretty(first.rawBody)}`, `Repeat response:\n${pretty(second.rawBody)}`, "A hop receipt means this node stored the bundle. It is not end-to-end delivery."],
      this.expected,
    );
  },
};

function rowSummary(row: StatusOutgoingRow): string {
  const receipts = row.receipts.length === 0 ? "none" : row.receipts.map((r) => r.receiptType).join(", ");
  return `state=${row.state} attemptCount=${row.attemptCount} nextAttemptAt=${isoTime(row.nextAttemptAt)} receipts=${receipts}`;
}

const deliveryObservation: LabTest = {
  id: "delivery-retry",
  name: "Delivery and retry observation",
  description: "Submits one message, then polls GET /status for a bounded time and reports what the sender's queue row actually does.",
  preconditions: ["Selected agent answers GET /status", "The agent reports at least one neighbor"],
  verifies: "Only what was observed: the row's state, attemptCount, nextAttemptAt and receipts. A hop receipt is not end-to-end delivery. If the row is still pending when the time ends, the result is inconclusive.",
  expected: "Within the observation window the row reaches done with a hop receipt. Failed is reported as failed. Still pending or in flight is inconclusive.",
  writes: true,
  sideEffect: "Adds one LOW priority outgoing message to the agent's queue and watches it. The agent will try to send it to its neighbor.",
  async run(env) {
    const r = await submitProbe(env, "delivery-retry");
    if (r.kind === "skipped") return skipped(this.expected, r.reason);
    if (r.kind === "rejected") {
      return fromChecks([check("Request accepted", false, "HTTP 2xx", describeObserved(r.observed))], [`Submission failed: ${describeObserved(r.observed)}`], this.expected);
    }
    const id = r.res.messageId;
    const output: string[] = [`Submitted ${id} (HTTP ${r.status}).`];
    const started = env.now();
    let last: StatusOutgoingRow | null = null;
    let lastLine = "";
    let polls = 0;
    let statusErrors = 0;
    for (;;) {
      polls += 1;
      const st = await settle(env.client.getStatus(env.agent));
      const elapsed = env.now() - started;
      if (st.ok) {
        const row = st.value.queues.outgoing.rows.find((x) => x.messageId === id) ?? null;
        if (row !== null) {
          last = row;
          const line = rowSummary(row);
          if (line !== lastLine) {
            output.push(`+${elapsed} ms: ${line}`);
            lastLine = line;
          }
          if (row.state === "done" || row.state === "failed") break;
        } else if (lastLine !== "(row not listed)") {
          output.push(`+${elapsed} ms: row not listed in /status`);
          lastLine = "(row not listed)";
        }
      } else {
        statusErrors += 1;
        output.push(`+${elapsed} ms: /status failed (${describeObserved(st.observed)})`);
      }
      if (env.now() - started >= env.pollTimeoutMs) break;
      await env.sleep(env.pollIntervalMs);
    }
    output.push(`Polled ${polls} time(s) over ${env.now() - started} ms (limit ${env.pollTimeoutMs} ms).${statusErrors > 0 ? ` ${statusErrors} poll(s) failed.` : ""}`);

    if (last === null) {
      return {
        status: "inconclusive",
        expected: this.expected,
        actual: "The row was never observed in /status, so no state can be reported.",
        checks: [],
        output,
      };
    }
    const hop = last.receipts.some((x) => x.receiptType === "hop");
    if (last.state === "done" && hop) {
      return { status: "passed", expected: this.expected, actual: `Observed ${rowSummary(last)}. A hop receipt means the neighbor stored it. Final delivery was not observed.`, checks: [check("Row done with hop receipt", true, "done + hop receipt", rowSummary(last))], output };
    }
    if (last.state === "done") {
      return { status: "failed", expected: this.expected, actual: `Row is done but no hop receipt is reported: ${rowSummary(last)}`, checks: [check("Row done with hop receipt", false, "done + hop receipt", rowSummary(last))], output };
    }
    if (last.state === "failed") {
      return { status: "failed", expected: this.expected, actual: `The agent marked the row failed: ${rowSummary(last)}`, checks: [check("Row done with hop receipt", false, "done + hop receipt", rowSummary(last))], output };
    }
    const retrying = last.attemptCount > 0 ? ` The agent has attempted sending ${last.attemptCount} time(s) and scheduled the next attempt.` : " No send attempt has been recorded yet.";
    return {
      status: "inconclusive",
      expected: this.expected,
      actual: `Still ${last.state} when observation ended: ${rowSummary(last)}.${retrying} Success was not observed.`,
      checks: [],
      output,
    };
  },
};

export const LAB_TESTS: readonly LabTest[] = [
  validMessage,
  invalidRequest,
  disconnectedAgent,
  receiverRejects,
  receiverAccepts,
  deliveryObservation,
];
