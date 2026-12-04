import { isErrorEnvelope } from "../api/shapes.js";
import { ApiError } from "../api/types.js";
import type { Check, LabEnv } from "./types.js";

/** A uniform view of one real request outcome, from the typed client or a raw request. */
export interface Observed {
  /** True when an HTTP response was received (any status). */
  reached: boolean;
  /** Set when no response arrived. */
  failure: "network" | "timeout" | null;
  status: number | null;
  /** Error envelope code, when the response was an Error_Envelope. */
  code: string | null;
  retryable: boolean | null;
  issueCount: number;
  /** Parsed JSON body, when one was received and parseable. */
  body: unknown;
  rawBody: string | null;
  message: string;
}

export function describeObserved(o: Observed): string {
  if (o.failure !== null) return `no response (${o.failure}): ${o.message}`;
  const code = o.code !== null ? ` ${o.code}` : "";
  return `HTTP ${o.status ?? "?"}${code}`;
}

export function fromApiError(e: ApiError): Observed {
  const reached = e.kind === "http" || e.kind === "shape";
  return {
    reached,
    failure: e.kind === "network" || e.kind === "timeout" ? e.kind : null,
    status: e.status ?? null,
    code: e.code ?? null,
    retryable: reached ? e.retryable : null,
    issueCount: e.issues?.length ?? 0,
    body: undefined,
    rawBody: e.rawBody ?? null,
    message: e.message,
  };
}

/** Runs a client call and returns its failure as data. Non-ApiError exceptions are bugs and propagate. */
export async function settle<T>(p: Promise<T>): Promise<{ ok: true; value: T } | { ok: false; observed: Observed }> {
  try {
    return { ok: true, value: await p };
  } catch (e) {
    if (e instanceof ApiError) return { ok: false, observed: fromApiError(e) };
    throw e;
  }
}

/**
 * POSTs a raw string body to `/agents/<agent><path>`. Used where the typed client cannot
 * express the request (malformed JSON, wrong content type) and to read the exact success status.
 */
export async function rawPost(env: LabEnv, path: string, bodyText: string, contentType: string): Promise<Observed> {
  const controller = new AbortController();
  let timedOut = false;
  const timer = setTimeout(() => {
    timedOut = true;
    controller.abort();
  }, env.timeoutMs);
  try {
    let status: number;
    let text: string;
    try {
      const res = await env.fetchImpl(`${env.baseUrl}/agents/${env.agent}${path}`, {
        method: "POST",
        headers: { "content-type": contentType },
        body: bodyText,
        signal: controller.signal,
      });
      status = res.status;
      text = await res.text();
    } catch (err) {
      const message = timedOut ? `timed out after ${env.timeoutMs} ms` : err instanceof Error ? err.message : "network error";
      return {
        reached: false,
        failure: timedOut ? "timeout" : "network",
        status: null,
        code: null,
        retryable: true,
        issueCount: 0,
        body: undefined,
        rawBody: null,
        message,
      };
    }
    let body: unknown;
    try {
      body = text.length > 0 ? JSON.parse(text) : undefined;
    } catch {
      body = undefined;
    }
    const envelope = isErrorEnvelope(body) ? body.error : null;
    return {
      reached: true,
      failure: null,
      status,
      code: envelope?.code ?? null,
      retryable: envelope?.retryable ?? null,
      issueCount: envelope?.issues?.length ?? 0,
      body,
      rawBody: text,
      message: envelope?.message ?? `HTTP ${status}`,
    };
  } finally {
    clearTimeout(timer);
  }
}

export const check = (name: string, ok: boolean, expected: string, actual: string): Check => ({ name, ok, expected, actual });

/** Checks that a request was rejected with the exact HTTP status and Error_Envelope code. */
export function rejectionChecks(label: string, o: Observed, status: number, code: string): Check[] {
  if (!o.reached) {
    return [check(`${label}: response received`, false, `HTTP ${status} ${code}`, describeObserved(o))];
  }
  return [
    check(`${label}: HTTP status`, o.status === status, String(status), String(o.status)),
    check(`${label}: error code`, o.code === code, code, o.code ?? "(no error envelope)"),
    check(`${label}: not retryable`, o.retryable === false, "false", String(o.retryable)),
  ];
}

export function isoTime(ms: number): string {
  return Number.isFinite(ms) ? new Date(ms).toISOString() : String(ms);
}

export function pretty(text: string | null): string {
  if (text === null || text === "") return "(empty)";
  try {
    return JSON.stringify(JSON.parse(text), null, 2);
  } catch {
    return text;
  }
}
