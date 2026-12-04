import { useEffect, useMemo, useRef, useState } from "react";
import { ApiError, type AgentId, type CreateMessageRequest } from "../api/types.js";
import { useStatus } from "../state/StatusProvider.js";
import {
  PRIORITIES,
  buildRequest,
  defaultDestination,
  findRow,
  initialForm,
  rowLabel,
  type FormErrors,
  type FormValues,
} from "../state/console-form.js";

interface Outcome {
  agent: AgentId;
  request: CreateMessageRequest;
  /** Real HTTP status when a response was received. */
  httpStatus: number | null;
  rawBody: string | null;
  ok: boolean;
  messageId: string | null;
  error: { kind: string; code: string | null; message: string; retryable: boolean } | null;
}

function pretty(text: string): string {
  try {
    return JSON.stringify(JSON.parse(text), null, 2);
  } catch {
    return text;
  }
}

function Field(props: { label: string; error?: string | undefined; hint?: string; children: React.ReactNode }) {
  return (
    <label className="field">
      <span className="field-label">{props.label}</span>
      {props.children}
      {props.hint !== undefined && props.error === undefined && <span className="field-hint">{props.hint}</span>}
      {props.error !== undefined && <span className="field-error" role="alert">{props.error}</span>}
    </label>
  );
}

export function MessageConsole() {
  const { client, snapshots, recordSubmission, logActivity } = useStatus();
  const [agent, setAgent] = useState<AgentId>("a");
  const [form, setForm] = useState<FormValues>(initialForm());
  const [destTouched, setDestTouched] = useState(false);
  const [errors, setErrors] = useState<FormErrors>({});
  const [submitting, setSubmitting] = useState(false);
  const [outcome, setOutcome] = useState<Outcome | null>(null);
  const [view, setView] = useState<"payload" | "response" | null>(null);
  const seq = useRef(0);

  const senderStatus = snapshots[agent].status;
  const suggested = defaultDestination(senderStatus);

  // Fill the destination from the sender's reported neighbor until the user types their own.
  useEffect(() => {
    if (!destTouched) setForm((f) => (f.destinationNodeId === suggested ? f : { ...f, destinationNodeId: suggested }));
  }, [suggested, destTouched]);

  const set = <K extends keyof FormValues>(key: K, value: FormValues[K]): void => {
    setForm((f) => ({ ...f, [key]: value }));
    setErrors((e) => ({ ...e, [key]: undefined }));
    if (key === "destinationNodeId") setDestTouched(true);
  };

  const built = useMemo(() => buildRequest(form), [form]);

  const clear = (): void => {
    setForm(initialForm(suggested));
    setDestTouched(false);
    setErrors({});
    setOutcome(null);
    setView(null);
  };

  const submit = async (e: React.FormEvent): Promise<void> => {
    e.preventDefault();
    const result = buildRequest(form);
    if (!result.ok) {
      setErrors(result.errors);
      return;
    }
    setErrors({});
    setSubmitting(true);
    const request = result.request;
    const mine = ++seq.current;
    try {
      const res = await client.createMessageDetailed(agent, request);
      if (mine !== seq.current) return;
      recordSubmission(agent, res.value);
      setOutcome({
        agent,
        request,
        httpStatus: res.status,
        rawBody: res.rawBody,
        ok: true,
        messageId: res.value.messageId,
        error: null,
      });
    } catch (err) {
      if (mine !== seq.current) return;
      const api = err instanceof ApiError ? err : null;
      const message = err instanceof Error ? err.message : "unknown error";
      logActivity({
        level: "error",
        source: "api",
        agent,
        text: `Agent ${agent.toUpperCase()} rejected or failed POST /messages: ${api?.code ?? api?.kind ?? "error"}: ${message}`,
      });
      setOutcome({
        agent,
        request,
        httpStatus: api?.status ?? null,
        rawBody: api?.rawBody ?? null,
        ok: false,
        messageId: null,
        error: {
          kind: api?.kind ?? "network",
          code: api?.code ?? null,
          message,
          retryable: api?.retryable ?? false,
        },
      });
    } finally {
      if (mine === seq.current) setSubmitting(false);
    }
  };

  const row = outcome?.ok === true && outcome.messageId !== null ? findRow(snapshots[outcome.agent].status, outcome.messageId) : null;
  const label = row === null ? null : rowLabel(row);
  const payloadJson = built.ok ? JSON.stringify(built.request, null, 2) : null;
  const shownPayload = outcome !== null ? JSON.stringify(outcome.request, null, 2) : payloadJson;

  return (
    <div className="page">
      <section className="card">
        <h3 className="card-title">
          Compose message <span className="muted">POST /messages on the chosen agent (kind DATA)</span>
        </h3>
        <form className="console-form" onSubmit={(ev) => void submit(ev)} noValidate>
          <Field label="Sender agent">
            <select
              value={agent}
              onChange={(ev) => {
                setAgent(ev.target.value as AgentId);
                setDestTouched(false);
              }}
            >
              <option value="a">Agent A</option>
              <option value="b">Agent B</option>
            </select>
          </Field>
          <Field
            label="Destination node ID"
            error={errors.destinationNodeId}
            hint={
              suggested !== ""
                ? "Defaulted to this agent's reported neighbor. The agent only accepts direct neighbors."
                : "Agent status unavailable, so no neighbor could be suggested. Paste a node ID."
            }
          >
            <input
              type="text"
              spellCheck={false}
              value={form.destinationNodeId}
              onChange={(ev) => set("destinationNodeId", ev.target.value)}
            />
          </Field>
          <Field label="Priority" error={errors.priority}>
            <select value={form.priority} onChange={(ev) => set("priority", ev.target.value as FormValues["priority"])}>
              {PRIORITIES.map((p) => (
                <option key={p} value={p}>
                  {p}
                </option>
              ))}
            </select>
          </Field>
          <Field label="TTL (ms, optional)" error={errors.ttlMs} hint="Blank uses the agent default (24 hours).">
            <input type="text" inputMode="numeric" value={form.ttlMs} onChange={(ev) => set("ttlMs", ev.target.value)} />
          </Field>
          <Field label="Hop limit (optional)" error={errors.hopLimit} hint="Blank uses the agent default (8). Minimum 1.">
            <input type="text" inputMode="numeric" value={form.hopLimit} onChange={(ev) => set("hopLimit", ev.target.value)} />
          </Field>
          <div className="field-wide">
            <Field label="Payload (JSON)" error={errors.payloadText}>
              <textarea
                rows={6}
                spellCheck={false}
                value={form.payloadText}
                onChange={(ev) => set("payloadText", ev.target.value)}
              />
            </Field>
          </div>
          <div className="console-actions">
            <button type="submit" className="btn btn-primary" disabled={submitting}>
              {submitting ? "Submitting…" : "Submit"}
            </button>
            <button type="button" className="btn" onClick={clear} disabled={submitting}>
              Clear
            </button>
            <button type="button" className="btn" onClick={() => setView(view === "payload" ? null : "payload")} aria-pressed={view === "payload"}>
              View API payload
            </button>
            <button
              type="button"
              className="btn"
              onClick={() => setView(view === "response" ? null : "response")}
              aria-pressed={view === "response"}
              disabled={outcome === null}
            >
              View API response
            </button>
          </div>
        </form>
        {view === "payload" && (
          <div className="inspector">
            <div className="inspector-title">{outcome !== null ? "Request body last sent" : "Request body that would be sent"}</div>
            <pre>{shownPayload ?? "Fix the form errors to see the request body."}</pre>
          </div>
        )}
        {view === "response" && outcome !== null && (
          <div className="inspector">
            <div className="inspector-title">
              Raw response body {outcome.httpStatus !== null ? `(HTTP ${outcome.httpStatus})` : "(no HTTP response)"}
            </div>
            <pre>{outcome.rawBody !== null && outcome.rawBody !== "" ? pretty(outcome.rawBody) : "No response body was received."}</pre>
          </div>
        )}
      </section>

      {outcome !== null && (
        <section className={`card outcome ${outcome.ok ? "outcome-ok" : "outcome-error"}`} aria-live="polite">
          <h3 className="card-title">
            Result from Agent {outcome.agent.toUpperCase()}
            <span className="muted">{outcome.httpStatus !== null ? `HTTP ${outcome.httpStatus}` : "No HTTP response"}</span>
          </h3>
          {outcome.ok && outcome.messageId !== null ? (
            <dl className="kv">
              <dt>Message ID</dt>
              <dd className="mono">{outcome.messageId}</dd>
              <dt>Status</dt>
              <dd>Accepted and queued locally on Agent {outcome.agent.toUpperCase()}. This is not delivery to the destination.</dd>
            </dl>
          ) : (
            outcome.error !== null && (
              <dl className="kv">
                <dt>Error code</dt>
                <dd className="mono">{outcome.error.code ?? `(none, ${outcome.error.kind})`}</dd>
                <dt>Message</dt>
                <dd>{outcome.error.message}</dd>
                <dt>Retryable</dt>
                <dd>{outcome.error.retryable ? "Yes" : "No"}</dd>
              </dl>
            )
          )}
        </section>
      )}

      {outcome?.ok === true && outcome.messageId !== null && (
        <section className="card">
          <h3 className="card-title">
            Sender queue for this message <span className="muted">Updates with status polling</span>
          </h3>
          {row === null || label === null ? (
            <p className="empty">
              {snapshots[outcome.agent].status === null
                ? `Agent ${outcome.agent.toUpperCase()} /status is unavailable, so the queue row cannot be shown.`
                : "Waiting for /status to list this message."}
            </p>
          ) : (
            <table className="queue-table">
              <thead>
                <tr>
                  <th>Message ID</th>
                  <th>Next hop</th>
                  <th>Queue state</th>
                  <th>Attempts</th>
                  <th>Receipts</th>
                  <th>Meaning</th>
                </tr>
              </thead>
              <tbody>
                <tr>
                  <td className="mono">{row.messageId}</td>
                  <td className="mono">{row.nextHopNodeId}</td>
                  <td className="mono">{row.state}</td>
                  <td>{row.attemptCount}</td>
                  <td>{row.receipts.length === 0 ? "none" : row.receipts.map((r) => r.receiptType).join(", ")}</td>
                  <td>
                    <span className={`tag tag-${label.tone}`}>{label.text}</span>
                  </td>
                </tr>
              </tbody>
            </table>
          )}
        </section>
      )}
    </div>
  );
}
