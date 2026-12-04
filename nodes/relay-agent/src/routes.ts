import type { FastifyError, FastifyInstance, FastifyReply } from "fastify";
import type { NodeId, Storage } from "@relaymesh/core";
import { toEnvelope } from "./errors.js";
import { buildBundle } from "./message-builder.js";
import type { NeighborRegistry } from "./neighbor-registry.js";
import { handleIncomingBundle } from "./receive-pipeline.js";
import { buildStatus } from "./status.js";

/** Maximum request body size in bytes (Requirement 9.2). */
export const BODY_LIMIT_BYTES = 1_048_576;

/** Minimal logger used by the routes. Fields must never contain Bundle payloads or key material. */
export interface RouteLogger {
  error(message: string, fields?: Record<string, unknown>): void;
}

export interface RouteDeps {
  storage: Storage;
  localNodeId: NodeId;
  neighbors: NeighborRegistry;
  /** Current time in epoch milliseconds. */
  now: () => number;
  /** Message id generator for `POST /messages`. Defaults to the builder's random UUID. */
  newMessageId?: () => string;
  logger: RouteLogger;
}

function sendEnvelope(
  reply: FastifyReply,
  status: number,
  code: string,
  message: string,
  retryable: boolean,
  issues?: Parameters<typeof toEnvelope>[3],
): FastifyReply {
  return reply.code(status).type("application/json; charset=utf-8").send(toEnvelope(code, message, retryable, issues));
}

/** Maps any error raised while handling a request (including Fastify's own) to an Error_Envelope (Requirement 9.2). */
function handleError(deps: RouteDeps, error: FastifyError, reply: FastifyReply): FastifyReply {
  switch (error.code) {
    case "FST_ERR_CTP_INVALID_JSON_BODY":
    case "FST_ERR_CTP_EMPTY_JSON_BODY":
      return sendEnvelope(reply, 400, "invalid_json", "request body is not valid JSON", false);
    case "FST_ERR_CTP_INVALID_MEDIA_TYPE":
      return sendEnvelope(reply, 415, "unsupported_media_type", "content type must be application/json", false);
    case "FST_ERR_CTP_BODY_TOO_LARGE":
      return sendEnvelope(reply, 413, "payload_too_large", "request body exceeds the size limit", false);
    default:
      break;
  }
  const status = error.statusCode;
  if (status === 404) {
    return sendEnvelope(reply, 404, "not_found", "route not found", false);
  }
  if (typeof status === "number" && status >= 400 && status < 500) {
    return sendEnvelope(reply, status, "invalid_request", "request could not be processed", false);
  }
  // Only the error name and Fastify code are logged: messages can quote request content.
  deps.logger.error("unhandled error in route handler", {
    errorName: error.name,
    errorCode: error.code,
  });
  return sendEnvelope(reply, 500, "internal_error", "internal error", true);
}

/**
 * Registers `POST /messages`, `POST /bundles` and `GET /status` plus the error and
 * not-found handlers that make every non-2xx response an Error_Envelope (Requirement 9).
 * Does not listen. Routes never call the transport.
 */
export function registerRoutes(fastify: FastifyInstance, deps: RouteDeps): void {
  // Fastify accepts text/plain by default; only application/json is supported (Requirement 9.2).
  fastify.removeContentTypeParser("text/plain");
  fastify.setErrorHandler((error, _request, reply) => handleError(deps, error as FastifyError, reply));
  fastify.setNotFoundHandler((_request, reply) =>
    sendEnvelope(reply, 404, "not_found", "route not found", false),
  );

  fastify.post("/messages", { bodyLimit: BODY_LIMIT_BYTES }, async (request, reply) => {
    const built = buildBundle(deps.localNodeId, deps.neighbors, deps.now(), request.body, deps.newMessageId);
    if (!built.ok) {
      if (built.code === "invalid_request") {
        return sendEnvelope(reply, 400, "invalid_request", "request body is invalid", false, built.issues);
      }
      return sendEnvelope(reply, 422, "no_direct_neighbor", "destination is not a direct neighbor", false);
    }

    const enqueued = deps.storage.enqueueOutgoing(built.bundle, built.nextHopNodeId);
    if (!enqueued.ok) {
      deps.logger.error("enqueueOutgoing failed", {
        messageId: built.bundle.messageId,
        errorKind: enqueued.error.kind,
      });
      return sendEnvelope(reply, 500, "storage_error", `storage operation failed: ${enqueued.error.kind}`, true);
    }
    if (enqueued.value.duplicate) {
      deps.logger.error("enqueueOutgoing reported a duplicate for a new messageId", {
        messageId: built.bundle.messageId,
      });
      return sendEnvelope(reply, 500, "internal_error", "internal error", true);
    }
    return reply
      .code(201)
      .send({ messageId: built.bundle.messageId, state: "queued", nextHopNodeId: built.nextHopNodeId });
  });

  fastify.post("/bundles", { bodyLimit: BODY_LIMIT_BYTES }, async (request, reply) => {
    const outcome = handleIncomingBundle(deps.storage, deps.localNodeId, deps.now(), request.body);
    if (outcome.kind === "accepted") {
      return reply.code(200).send({ receipt: outcome.receipt, duplicate: outcome.duplicate });
    }
    return sendEnvelope(reply, outcome.status, outcome.code, outcome.message, outcome.retryable, outcome.issues);
  });

  fastify.get("/status", async (_request, reply) => {
    const status = buildStatus(deps.storage, deps.neighbors, deps.localNodeId);
    if (!status.ok) {
      return sendEnvelope(reply, 500, "storage_error", "storage operation failed", true);
    }
    return reply.code(200).send(status.value);
  });
}
