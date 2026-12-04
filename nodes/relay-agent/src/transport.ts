import { printBundle, validateDeliveryReceipt } from "@relaymesh/core";
import type { Bundle, DeliveryReceipt, NodeId } from "@relaymesh/core";

/**
 * HTTP_Transport: sends one Bundle to one neighbor with a bounded wait.
 * Contains no queue, storage or routing logic (Requirement 3.11) and never logs.
 */

export type TransportFailureReason =
  | "timeout"
  | "connection_error"
  | "aborted"
  | "invalid_receipt"
  | `http_${number}`;

/** A send that failed. `code` is the Error_Envelope code when the peer sent a parseable envelope. */
export interface TransportFailure {
  ok: false;
  kind: "temporary" | "permanent";
  reason: TransportFailureReason;
  code?: string;
}

/** Intentional shutdown abort. Not a send failure: the caller must not count an attempt. */
export interface TransportShutdownAbort {
  ok: false;
  kind: "aborted_by_shutdown";
}

export type TransportResult =
  | { ok: true; receipt: DeliveryReceipt; duplicate: boolean }
  | TransportFailure
  | TransportShutdownAbort;

export type AbortCause = "timeout" | "caller" | "shutdown";

export interface SendOptions {
  /** Send_Timeout covering the whole exchange, including the response body. */
  timeoutMs: number;
  /** Generic caller abort: yields temporary `aborted` (Requirement 3.10). */
  signal?: AbortSignal;
  /** Shutdown_Signal: yields `aborted_by_shutdown` (Requirement 3.12). */
  shutdownSignal?: AbortSignal;
}

function failure(kind: "temporary" | "permanent", reason: TransportFailureReason, code?: string): TransportFailure {
  return code === undefined ? { ok: false, kind, reason } : { ok: false, kind, reason, code };
}

/** Longest accepted peer-supplied Error_Envelope code. */
const MAX_PEER_CODE_LENGTH = 64;
const PEER_CODE_PATTERN = /^[A-Za-z0-9_.-]+$/;

/**
 * Extracts `error.code` from a parseable Error_Envelope (message string, retryable boolean, code present).
 * The code is peer-supplied, so it is accepted only when it is a string of 1 to 64 characters from
 * [A-Za-z0-9_.-]. An envelope with any other code yields the fallback `http_<status>`.
 * A body that is not an envelope yields undefined (no code). The code never affects retry classification.
 */
function extractEnvelopeCode(parsedBody: unknown, status: number): string | undefined {
  if (typeof parsedBody !== "object" || parsedBody === null) return undefined;
  const error = (parsedBody as Record<string, unknown>)["error"];
  if (typeof error !== "object" || error === null) return undefined;
  const fields = error as Record<string, unknown>;
  if (
    !("code" in fields) ||
    typeof fields["message"] !== "string" ||
    typeof fields["retryable"] !== "boolean"
  ) {
    return undefined;
  }
  const code = fields["code"];
  if (typeof code === "string" && code.length <= MAX_PEER_CODE_LENGTH && PEER_CODE_PATTERN.test(code)) {
    return code;
  }
  return `http_${status}`;
}
/**
 * Pure classification of a response status (Requirements 3.5 to 3.8).
 * The status alone decides; the body's `retryable` field is never consulted.
 * `parsedBody` is used only to extract an Error_Envelope `code`.
 *
 * Every 2xx status (including 200) maps to temporary `invalid_receipt`: a 200 that carries a valid
 * receipt is handled as success by `sendBundle` before this function is reached.
 */
export function classify(status: number, parsedBody: unknown): TransportFailure {
  if (status >= 200 && status < 300) return failure("temporary", "invalid_receipt");
  const code = extractEnvelopeCode(parsedBody, status);
  if (status === 408 || status === 429 || (status >= 500 && status <= 599)) {
    return failure("temporary", `http_${status}`, code);
  }
  // Other 4xx, every 3xx, status 0 (browser-only opaqueredirect guard) and anything unexpected.
  return failure("permanent", `http_${status}`, code);
}

export type OutcomeResolution =
  | { evaluate: true }
  | { evaluate: false; result: TransportFailure | TransportShutdownAbort };

/**
 * Pure decision for the end of a send (Requirements 3.12, 3.13).
 * A completely received response (status, headers and whole body) is always evaluated,
 * whatever abort cause was recorded. Otherwise the first recorded abort cause decides;
 * with no cause the failure is a connection error. The thrown error itself is not an input: every abort
 * goes through the internal controller, which records its cause first, so a throw with no recorded cause
 * is by definition a network error.
 */
export function resolveTransportOutcome(input: {
  responseCompleted: boolean;
  abortCause: AbortCause | undefined;
}): OutcomeResolution {
  if (input.responseCompleted) return { evaluate: true };
  switch (input.abortCause) {
    case "timeout":
      return { evaluate: false, result: failure("temporary", "timeout") };
    case "caller":
      return { evaluate: false, result: failure("temporary", "aborted") };
    case "shutdown":
      return { evaluate: false, result: { ok: false, kind: "aborted_by_shutdown" } };
    default:
      return { evaluate: false, result: failure("temporary", "connection_error") };
  }
}

/** Success only for a hop receipt for this message issued by this neighbor; otherwise undefined. */
function evaluateSuccess(
  parsedBody: unknown,
  bundle: Bundle,
  neighborNodeId: NodeId,
): { receipt: DeliveryReceipt; duplicate: boolean } | undefined {
  if (typeof parsedBody !== "object" || parsedBody === null) return undefined;
  const fields = parsedBody as Record<string, unknown>;
  if (typeof fields["duplicate"] !== "boolean") return undefined;
  const validated = validateDeliveryReceipt(fields["receipt"]);
  if (!validated.ok) return undefined;
  const receipt = validated.value;
  if (
    receipt.receiptType !== "hop" ||
    receipt.messageId !== bundle.messageId ||
    receipt.issuingNodeId !== neighborNodeId
  ) {
    return undefined;
  }
  return { receipt, duplicate: fields["duplicate"] };
}

function tryParseJson(text: string): unknown {
  try {
    return JSON.parse(text) as unknown;
  } catch {
    return undefined;
  }
}

/**
 * Sends `bundle` with `POST <neighborUrl>/bundles`. Always resolves with a structured outcome and never throws.
 *
 * A response counts as fully received once the status line, the headers and the complete body text
 * have been read. From that point a later abort cannot change the outcome. An abort that interrupts the
 * body read yields the outcome of the first recorded cause; a later abort never overwrites it.
 *
 * Precedence when several signals are already aborted at the start: shutdown > caller > timeout.
 * Shutdown wins because it is conservative (no failure is counted). The Send_Timeout timer is not started
 * when any signal is already aborted, so 	imeoutMs of 0 or less can never beat a pre-aborted signal.
 * During execution the first abort observed wins.
 */
export async function sendBundle(
  bundle: Bundle,
  neighborUrl: string,
  neighborNodeId: NodeId,
  opts: SendOptions,
): Promise<TransportResult> {
  const controller = new AbortController();
  let abortCause: AbortCause | undefined;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const cleanups: Array<() => void> = [];

  const abortWith = (cause: AbortCause): void => {
    if (abortCause === undefined) abortCause = cause;
    controller.abort();
  };

  let responseCompleted = false;
  try {
    const watch = (signal: AbortSignal | undefined, cause: AbortCause): void => {
      if (signal === undefined) return;
      if (signal.aborted) {
        abortWith(cause);
        return;
      }
      const onAbort = (): void => abortWith(cause);
      signal.addEventListener("abort", onAbort, { once: true });
      cleanups.push(() => signal.removeEventListener("abort", onAbort));
    };
    watch(opts.shutdownSignal, "shutdown");
    watch(opts.signal, "caller");
    if (abortCause === undefined) {
      timer = setTimeout(() => abortWith("timeout"), opts.timeoutMs);
    }

    const url = `${neighborUrl.replace(/\/+$/, "")}/bundles`;
    const response = await fetch(url, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: printBundle(bundle),
      redirect: "manual",
      signal: controller.signal,
    });
    const status = response.status;
    const bodyText = await response.text();
    responseCompleted = true;

    const parsed = tryParseJson(bodyText);
    if (status === 200) {
      const success = evaluateSuccess(parsed, bundle, neighborNodeId);
      if (success !== undefined) return { ok: true, ...success };
    }
    return classify(status, parsed);
  } catch {
    const resolution = resolveTransportOutcome({ responseCompleted, abortCause });
    if (resolution.evaluate) {
      // Unreachable: evaluation code above does not throw once the response is complete.
      return failure("temporary", "connection_error");
    }
    return resolution.result;
  } finally {
    if (timer !== undefined) clearTimeout(timer);
    for (const cleanup of cleanups) cleanup();
  }
}
