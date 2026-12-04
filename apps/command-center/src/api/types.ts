/** API types mirroring the relay-agent HTTP contracts (nodes/relay-agent/src/{routes,status,errors,message-builder}.ts). */

export type AgentId = "a" | "b";
export type Priority = "CRITICAL" | "HIGH" | "NORMAL" | "LOW";
export type OutgoingState = "pending" | "in_flight" | "done" | "failed";

export interface ValidationIssue {
  path: string;
  message: string;
}

export interface ErrorEnvelope {
  error: { code: string; message: string; retryable: boolean; issues?: ValidationIssue[] };
}

export interface DeliveryReceiptView {
  messageId: string;
  receiptType: string;
  [key: string]: unknown;
}

export interface StatusOutgoingRow {
  messageId: string;
  nextHopNodeId: string;
  attemptCount: number;
  nextAttemptAt: number;
  state: OutgoingState;
  receipts: DeliveryReceiptView[];
}

export interface StatusBody {
  nodeId: string;
  neighbors: { nodeId: string; url: string }[];
  queues: {
    outgoing: {
      pending: number;
      in_flight: number;
      done: number;
      failed: number;
      rows: StatusOutgoingRow[];
    };
    incoming: { pending: number };
  };
}

export interface CreateMessageRequest {
  destinationNodeId: string;
  payload: unknown;
  priority?: Priority;
  ttlMs?: number;
  hopLimit?: number;
}

export interface CreateMessageResponse {
  messageId: string;
  state: "queued";
  nextHopNodeId: string;
}

export interface BundleResponse {
  receipt: unknown;
  duplicate: boolean;
}

export type ApiErrorKind = "timeout" | "network" | "http" | "shape";

export class ApiError extends Error {
  readonly kind: ApiErrorKind;
  readonly status: number | undefined;
  readonly code: string | undefined;
  readonly retryable: boolean;
  readonly issues: ValidationIssue[] | undefined;
  /** Raw response body text as received, when a response was received. */
  readonly rawBody: string | undefined;

  constructor(
    kind: ApiErrorKind,
    message: string,
    opts: { status?: number; code?: string; retryable?: boolean; issues?: ValidationIssue[]; rawBody?: string } = {},
  ) {
    super(message);
    this.name = "ApiError";
    this.kind = kind;
    this.status = opts.status;
    this.code = opts.code;
    this.retryable = opts.retryable ?? (kind === "timeout" || kind === "network");
    this.issues = opts.issues;
    this.rawBody = opts.rawBody;
  }
}
