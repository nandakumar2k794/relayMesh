import { isBundleResponse, isCreateMessageResponse, isErrorEnvelope, isStatusBody } from "./shapes.js";
import {
  ApiError,
  type AgentId,
  type BundleResponse,
  type CreateMessageRequest,
  type CreateMessageResponse,
  type StatusBody,
} from "./types.js";

export interface ClientOptions {
  /** Prefix before `/agents/<id>`; empty for same-origin. */
  baseUrl?: string;
  timeoutMs?: number;
  fetchImpl?: typeof fetch;
}

export interface AgentClient {
  getStatus(agent: AgentId): Promise<StatusBody>;
  createMessage(agent: AgentId, req: CreateMessageRequest): Promise<CreateMessageResponse>;
  /** Like createMessage, but also returns the real HTTP status and raw body text. Errors carry status and rawBody. */
  createMessageDetailed(agent: AgentId, req: CreateMessageRequest): Promise<DetailedResult<CreateMessageResponse>>;
  postBundle(agent: AgentId, bundle: unknown): Promise<BundleResponse>;
}

export interface DetailedResult<T> {
  status: number;
  rawBody: string;
  value: T;
}

export const DEFAULT_TIMEOUT_MS = 5000;

export function createClient(options: ClientOptions = {}): AgentClient {
  const baseUrl = options.baseUrl ?? "";
  const timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  const doFetch = options.fetchImpl ?? ((...args: Parameters<typeof fetch>) => fetch(...args));

  async function request<T>(
    agent: AgentId,
    path: string,
    method: "GET" | "POST",
    body: unknown,
    check: (v: unknown) => v is T,
  ): Promise<DetailedResult<T>> {
    const controller = new AbortController();
    let timedOut = false;
    const timer = setTimeout(() => {
      timedOut = true;
      controller.abort();
    }, timeoutMs);
    try {
      const init: RequestInit = { method, signal: controller.signal };
      if (method === "POST") {
        init.headers = { "content-type": "application/json" };
        init.body = JSON.stringify(body);
      }
      let res: Response;
      let text: string;
      try {
        res = await doFetch(`${baseUrl}/agents/${agent}${path}`, init);
        text = await res.text();
      } catch (err) {
        if (timedOut) throw new ApiError("timeout", `request timed out after ${timeoutMs} ms`);
        throw new ApiError("network", err instanceof Error ? err.message : "network error");
      }
      let json: unknown;
      try {
        json = text.length > 0 ? JSON.parse(text) : undefined;
      } catch {
        json = undefined;
      }
      if (!res.ok) {
        if (isErrorEnvelope(json)) {
          const e = json.error;
          throw new ApiError("http", e.message, {
            status: res.status,
            rawBody: text,
            code: e.code,
            retryable: e.retryable,
            ...(e.issues !== undefined ? { issues: e.issues } : {}),
          });
        }
        // Gateway or proxy failures (502/503/504) are transient; other non-envelope errors are not.
        throw new ApiError("http", `HTTP ${res.status}`, { status: res.status, rawBody: text, retryable: res.status >= 502 });
      }
      if (!check(json)) throw new ApiError("shape", "response did not match the expected shape", { status: res.status, rawBody: text });
      return { status: res.status, rawBody: text, value: json };
    } finally {
      clearTimeout(timer);
    }
  }

  return {
    getStatus: async (agent) => (await request(agent, "/status", "GET", undefined, isStatusBody)).value,
    createMessage: async (agent, req) => (await request(agent, "/messages", "POST", req, isCreateMessageResponse)).value,
    createMessageDetailed: (agent, req) => request(agent, "/messages", "POST", req, isCreateMessageResponse),
    postBundle: async (agent, bundle) => (await request(agent, "/bundles", "POST", bundle, isBundleResponse)).value,
  };
}
