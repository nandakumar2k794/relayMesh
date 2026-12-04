import type { CreateMessageRequest, Priority, StatusBody, StatusOutgoingRow } from "../api/types.js";

/** Mirrors POST /messages in nodes/relay-agent/src/message-builder.ts. */
export const PRIORITIES: readonly Priority[] = ["CRITICAL", "HIGH", "NORMAL", "LOW"];
export const DEFAULT_TTL_MS = 86_400_000;
export const DEFAULT_HOP_LIMIT = 8;
const NODE_ID = /^[0-9a-f]{64}$/;

export interface FormValues {
  destinationNodeId: string;
  /** JSON text. The agent stores any JSON value. */
  payloadText: string;
  priority: Priority;
  /** Blank means "use the agent default". */
  ttlMs: string;
  hopLimit: string;
}

export type FormErrors = Partial<Record<keyof FormValues, string>>;

export const EMPTY_PAYLOAD = '{\n  "type": "incident",\n  "note": ""\n}';

export function initialForm(destinationNodeId = ""): FormValues {
  return { destinationNodeId, payloadText: EMPTY_PAYLOAD, priority: "NORMAL", ttlMs: "", hopLimit: "" };
}

function parsePositiveInt(text: string): number | null {
  const t = text.trim();
  if (!/^\d+$/.test(t)) return null;
  const n = Number(t);
  return Number.isSafeInteger(n) ? n : null;
}

export type BuildResult = { ok: true; request: CreateMessageRequest } | { ok: false; errors: FormErrors };

/** Validates the form and builds the exact request body sent to POST /messages. Optional fields are omitted when blank. */
export function buildRequest(values: FormValues): BuildResult {
  const errors: FormErrors = {};
  const dest = values.destinationNodeId.trim();
  if (!NODE_ID.test(dest)) errors.destinationNodeId = "Must be a 64-character lowercase hexadecimal node ID.";

  let payload: unknown;
  if (values.payloadText.trim() === "") {
    errors.payloadText = "Payload is required.";
  } else {
    try {
      payload = JSON.parse(values.payloadText);
    } catch {
      errors.payloadText = "Payload must be valid JSON.";
    }
  }

  if (!PRIORITIES.includes(values.priority)) errors.priority = "Unsupported priority.";

  const request: CreateMessageRequest = { destinationNodeId: dest, payload, priority: values.priority };
  if (values.ttlMs.trim() !== "") {
    const n = parsePositiveInt(values.ttlMs);
    if (n === null || n < 1) errors.ttlMs = "TTL must be a positive whole number of milliseconds.";
    else request.ttlMs = n;
  }
  if (values.hopLimit.trim() !== "") {
    const n = parsePositiveInt(values.hopLimit);
    if (n === null || n < 1) errors.hopLimit = "Hop limit must be a whole number of at least 1.";
    else request.hopLimit = n;
  }
  return Object.keys(errors).length > 0 ? { ok: false, errors } : { ok: true, request };
}

/** Default destination: the sender's first reported neighbor, if its status is available. */
export function defaultDestination(status: StatusBody | null): string {
  return status?.neighbors[0]?.nodeId ?? "";
}

export interface RowLabel {
  text: string;
  tone: "info" | "success" | "warn" | "error";
}

/** Honest label for an outgoing queue row. A hop receipt is not end-to-end delivery. */
export function rowLabel(row: StatusOutgoingRow): RowLabel {
  const hop = row.receipts.some((r) => r.receiptType === "hop");
  if (row.state === "done") {
    return hop
      ? { text: "Hop receipt (neighbor stored)", tone: "success" }
      : { text: "Marked done, no hop receipt reported", tone: "warn" };
  }
  if (row.state === "failed") return { text: "Failed at this hop", tone: "error" };
  if (row.state === "in_flight") return { text: "Sending to neighbor", tone: "info" };
  return row.attemptCount > 0
    ? { text: `Queued locally, retrying (attempt ${row.attemptCount})`, tone: "warn" }
    : { text: "Queued locally", tone: "info" };
}

export function findRow(status: StatusBody | null, messageId: string): StatusOutgoingRow | null {
  return status?.queues.outgoing.rows.find((r) => r.messageId === messageId) ?? null;
}
