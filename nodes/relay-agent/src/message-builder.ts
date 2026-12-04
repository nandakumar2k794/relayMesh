import { randomUUID } from "node:crypto";
import {
  validateBundle,
  type Bundle,
  type JsonValue,
  type NodeId,
  type Priority,
  type ValidationIssue,
} from "@relaymesh/core";
import type { NeighborRegistry } from "./neighbor-registry.js";

/** Body of `POST /messages` (Requirement 2.1). */
export interface CreateMessageRequest {
  destinationNodeId: string;
  payload: JsonValue;
  priority?: Priority;
  ttlMs?: number;
  hopLimit?: number;
}

export type BuildBundleResult =
  | { ok: true; bundle: Bundle; nextHopNodeId: NodeId }
  | { ok: false; code: "invalid_request"; issues: ValidationIssue[] }
  | { ok: false; code: "no_direct_neighbor" };

export const DEFAULT_PRIORITY: Priority = "NORMAL";
export const DEFAULT_TTL_MS = 86_400_000;
export const DEFAULT_HOP_LIMIT = 8;

const ALLOWED_FIELDS: ReadonlySet<string> = new Set([
  "destinationNodeId",
  "payload",
  "priority",
  "ttlMs",
  "hopLimit",
]);

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/**
 * Builds a locally created DATA Bundle from a `POST /messages` body.
 *
 * Check order (Requirement 2.4 before 2.5): body shape, unknown fields, `ttlMs`,
 * `hopLimit`, then `validateBundle` on the constructed Bundle, all reported as
 * `invalid_request`; only a shape-valid request is checked for a direct neighbor
 * (`no_direct_neighbor`). The builder owns the neighbor check. It never mutates
 * `body` and never writes to storage. Issue messages never contain payload content.
 *
 * `now` and `newMessageId` are injected for determinism; `newMessageId` defaults to a random UUID.
 */
export function buildBundle(
  localNodeId: NodeId,
  neighbors: NeighborRegistry,
  now: number,
  body: unknown,
  newMessageId: () => string = randomUUID,
): BuildBundleResult {
  if (!isPlainObject(body)) {
    return {
      ok: false,
      code: "invalid_request",
      issues: [{ path: "", message: "request body must be a JSON object" }],
    };
  }

  const issues: ValidationIssue[] = [];

  for (const key of Object.keys(body)) {
    if (!ALLOWED_FIELDS.has(key)) {
      issues.push({ path: key, message: `Unrecognized key: "${key}"` });
    }
  }

  if (!Object.prototype.hasOwnProperty.call(body, "payload") || body["payload"] === undefined) {
    issues.push({ path: "payload", message: "payload is required" });
  }

  const rawTtl = body["ttlMs"];
  let ttlMs = DEFAULT_TTL_MS;
  if (rawTtl !== undefined) {
    if (typeof rawTtl === "number" && Number.isSafeInteger(rawTtl) && rawTtl > 0 && Number.isSafeInteger(now + rawTtl)) {
      ttlMs = rawTtl;
    } else {
      issues.push({ path: "ttlMs", message: "ttlMs must be a positive integer" });
    }
  }

  const rawHopLimit = body["hopLimit"];
  let hopLimit = DEFAULT_HOP_LIMIT;
  if (rawHopLimit !== undefined) {
    if (typeof rawHopLimit === "number" && Number.isSafeInteger(rawHopLimit) && rawHopLimit >= 1) {
      hopLimit = rawHopLimit;
    } else {
      issues.push({ path: "hopLimit", message: "hopLimit must be an integer of at least 1" });
    }
  }

  // Bad ttlMs/hopLimit were already reported; defaults stand in so that the
  // remaining fields are still validated by the core schema.
  const candidate = {
    messageId: newMessageId(),
    originNodeId: localNodeId,
    destinationNodeId: body["destinationNodeId"],
    priority: body["priority"] === undefined ? DEFAULT_PRIORITY : body["priority"],
    createdAt: now,
    expiresAt: now + ttlMs,
    hopLimit,
    hopCount: 0,
    payload: body["payload"],
    kind: "DATA",
  };

  const validated = validateBundle(candidate);
  if (!validated.ok) {
    for (const issue of validated.error.issues) {
      // A missing payload is already reported above.
      if (issue.path === "payload" && issues.some((i) => i.path === "payload")) continue;
      issues.push(issue);
    }
  }

  if (issues.length > 0 || !validated.ok) {
    return { ok: false, code: "invalid_request", issues };
  }

  const bundle = validated.value;
  const neighbor = neighbors.get(bundle.destinationNodeId);
  if (neighbor === undefined) {
    return { ok: false, code: "no_direct_neighbor" };
  }
  return { ok: true, bundle, nextHopNodeId: neighbor.nodeId };
}
