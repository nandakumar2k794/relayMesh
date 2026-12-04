import type { ValidationIssue } from "@relaymesh/core";

/** JSON body of every non-2xx Receiver_API response (Requirement 9.1). */
export interface ErrorEnvelope {
  error: {
    code: string;
    message: string;
    retryable: boolean;
    issues?: ValidationIssue[];
  };
}

/** Error codes the Receiver_API may return (Requirements 2, 4, 9). */
export type AgentError =
  | "invalid_json"
  | "unsupported_media_type"
  | "payload_too_large"
  | "not_found"
  | "invalid_request"
  | "invalid_bundle"
  | "no_direct_neighbor"
  | "not_destination"
  | "unsupported_kind"
  | "expired"
  | "hop_limit_exceeded"
  | "message_id_conflict"
  | "storage_error"
  | "internal_error";

/**
 * Builds an Error_Envelope. `message` must be a short static or templated text
 * built from known fields only: never payload content, stack traces or key material.
 * `issues` is omitted from the result when not supplied.
 */
export function toEnvelope(
  code: string,
  message: string,
  retryable: boolean,
  issues?: ValidationIssue[],
): ErrorEnvelope {
  const error: ErrorEnvelope["error"] = { code, message, retryable };
  if (issues !== undefined) {
    error.issues = issues;
  }
  return { error };
}
