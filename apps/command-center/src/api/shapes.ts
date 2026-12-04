import type { BundleResponse, CreateMessageResponse, ErrorEnvelope, StatusBody } from "./types.js";

function isObj(v: unknown): v is Record<string, unknown> {
  return typeof v === "object" && v !== null && !Array.isArray(v);
}

const STATES = new Set(["pending", "in_flight", "done", "failed"]);

export function isStatusBody(v: unknown): v is StatusBody {
  if (!isObj(v) || typeof v["nodeId"] !== "string" || !Array.isArray(v["neighbors"])) return false;
  if (!v["neighbors"].every((n) => isObj(n) && typeof n["nodeId"] === "string" && typeof n["url"] === "string")) {
    return false;
  }
  const q = v["queues"];
  if (!isObj(q)) return false;
  const out = q["outgoing"];
  const inc = q["incoming"];
  if (!isObj(out) || !isObj(inc) || typeof inc["pending"] !== "number") return false;
  for (const k of ["pending", "in_flight", "done", "failed"]) {
    if (typeof out[k] !== "number") return false;
  }
  const rows = out["rows"];
  return (
    Array.isArray(rows) &&
    rows.every(
      (r) =>
        isObj(r) &&
        typeof r["messageId"] === "string" &&
        typeof r["nextHopNodeId"] === "string" &&
        typeof r["attemptCount"] === "number" &&
        typeof r["nextAttemptAt"] === "number" &&
        typeof r["state"] === "string" &&
        STATES.has(r["state"]) &&
        Array.isArray(r["receipts"]),
    )
  );
}

export function isCreateMessageResponse(v: unknown): v is CreateMessageResponse {
  return (
    isObj(v) &&
    typeof v["messageId"] === "string" &&
    v["state"] === "queued" &&
    typeof v["nextHopNodeId"] === "string"
  );
}

export function isBundleResponse(v: unknown): v is BundleResponse {
  return isObj(v) && "receipt" in v && typeof v["duplicate"] === "boolean";
}

export function isErrorEnvelope(v: unknown): v is ErrorEnvelope {
  if (!isObj(v) || !isObj(v["error"])) return false;
  const e = v["error"];
  return typeof e["code"] === "string" && typeof e["message"] === "string" && typeof e["retryable"] === "boolean";
}
