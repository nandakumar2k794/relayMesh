import { useCallback, useMemo, useRef, useState } from "react";
import type { AgentId } from "../api/types.js";
import { runAll, runTest, buildReport } from "../lab/runner.js";
import { randomHex, uuidV4 } from "../lab/random.js";
import { LAB_TESTS } from "../lab/tests.js";
import type { ConfirmRequest, LabEnv, LabTest, TestResult, TestStatus } from "../lab/types.js";
import { UNSUPPORTED } from "../lab/unsupported.js";
import { useStatus } from "../state/StatusProvider.js";

const STATUS_LABEL: Record<TestStatus, string> = {
  passed: "Passed",
  failed: "Failed",
  running: "Running",
  skipped: "Skipped",
  unsupported: "Unsupported",
  inconclusive: "Inconclusive",
};
const STATUS_TONE: Record<TestStatus, string> = {
  passed: "tag-success",
  failed: "tag-error",
  running: "tag-info",
  skipped: "tag-warn",
  unsupported: "",
  inconclusive: "tag-warn",
};

function StatusTag({ status }: { status: TestStatus }) {
  return <span className={`tag ${STATUS_TONE[status]}`}>{STATUS_LABEL[status]}</span>;
}

interface Pending {
  req: ConfirmRequest;
  resolve: (ok: boolean) => void;
}

function ConfirmDialog({ pending }: { pending: Pending }) {
  return (
    <div className="modal-scrim">
      <div className="modal" role="dialog" aria-modal="true" aria-labelledby="lab-confirm-title">
        <h3 id="lab-confirm-title">{pending.req.title}</h3>
        <p className="muted">These tests send real requests that change state on the agent. Cancel to skip them.</p>
        <ul className="lab-list">
          {pending.req.items.map((i) => (
            <li key={i.name}>
              <strong>{i.name}</strong>
              <div className="muted">{i.sideEffect}</div>
            </li>
          ))}
        </ul>
        <div className="console-actions">
          <button type="button" className="btn btn-primary" onClick={() => pending.resolve(true)} autoFocus>
            Run and change state
          </button>
          <button type="button" className="btn" onClick={() => pending.resolve(false)}>
            Cancel
          </button>
        </div>
      </div>
    </div>
  );
}

function ResultView({ result }: { result: TestResult }) {
  return (
    <div className="lab-result">
      <div className="lab-expect">
        <div>
          <div className="inspector-title">Expected</div>
          <div>{result.expected}</div>
        </div>
        <div>
          <div className="inspector-title">Actual</div>
          <div>{result.actual}</div>
        </div>
      </div>
      {result.checks.length > 0 && (
        <table className="queue-table">
          <thead>
            <tr>
              <th>Check</th>
              <th>Expected</th>
              <th>Actual</th>
              <th>Result</th>
            </tr>
          </thead>
          <tbody>
            {result.checks.map((c, i) => (
              <tr key={i}>
                <td>{c.name}</td>
                <td className="mono">{c.expected}</td>
                <td className="mono">{c.actual}</td>
                <td>
                  <span className={`tag ${c.ok ? "tag-success" : "tag-error"}`}>{c.ok ? "ok" : "mismatch"}</span>
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      )}
      <details>
        <summary>Detailed output</summary>
        <div className="inspector">
          <pre>{result.output.join("\n\n")}</pre>
        </div>
      </details>
    </div>
  );
}

function TestCard({ test, result, running, disabled, onRun }: { test: LabTest; result: TestResult | undefined; running: boolean; disabled: boolean; onRun: () => void }) {
  const status: TestStatus | null = running ? "running" : (result?.status ?? null);
  return (
    <section className="card lab-test" aria-busy={running}>
      <h3 className="card-title">
        <span>
          {test.name} {test.writes && <span className="tag tag-warn">Writes state</span>}
        </span>
        <span className="lab-head-right">
          {status !== null && <StatusTag status={status} />}
          {result !== undefined && !running && <span className="muted">{result.durationMs} ms</span>}
          <button type="button" className="btn btn-primary" onClick={onRun} disabled={disabled}>
            {running ? (
              <>
                <span className="spin lab-spinner" aria-hidden="true" /> Running…
              </>
            ) : (
              "Run"
            )}
          </button>
        </span>
      </h3>
      <p>{test.description}</p>
      <dl className="kv">
        <dt>Preconditions</dt>
        <dd>{test.preconditions.join("; ")}</dd>
        <dt>Verifies</dt>
        <dd>{test.verifies}</dd>
        {test.sideEffect !== undefined && (
          <>
            <dt>Side effect</dt>
            <dd>{test.sideEffect}</dd>
          </>
        )}
      </dl>
      {result !== undefined && !running && <ResultView result={result} />}
    </section>
  );
}

function download(name: string, text: string): void {
  const url = URL.createObjectURL(new Blob([text], { type: "application/json" }));
  const a = document.createElement("a");
  a.href = url;
  a.download = name;
  document.body.appendChild(a);
  a.click();
  a.remove();
  URL.revokeObjectURL(url);
}

export function TestingLab() {
  const { client, recordSubmission, logActivity } = useStatus();
  const [agent, setAgent] = useState<AgentId>("a");
  const [results, setResults] = useState<ReadonlyMap<string, TestResult>>(new Map());
  const [running, setRunning] = useState<ReadonlySet<string>>(new Set());
  const [pending, setPending] = useState<Pending | null>(null);
  const busy = useRef(false);
  const [isBusy, setIsBusy] = useState(false);

  const env = useMemo<LabEnv>(
    () => ({
      agent,
      client,
      fetchImpl: (...args) => fetch(...args),
      baseUrl: "",
      timeoutMs: 5000,
      unreachableBase: "http://127.0.0.1:65500",
      now: () => Date.now(),
      sleep: (ms) => new Promise((r) => setTimeout(r, ms)),
      pollIntervalMs: 1000,
      pollTimeoutMs: 15000,
      confirm: (req) => new Promise<boolean>((resolve) => setPending({ req, resolve: (ok) => { setPending(null); resolve(ok); } })),
      onSubmitted: (a, res) => recordSubmission(a, res),
      randomHex,
      uuid: uuidV4,
    }),
    [agent, client, recordSubmission],
  );

  const record = useCallback(
    (r: TestResult, name: string) => {
      setResults((m) => new Map(m).set(r.id, r));
      logActivity({
        level: r.status === "passed" ? "success" : r.status === "failed" ? "error" : "info",
        source: "api",
        agent,
        text: `Testing Lab "${name}": ${STATUS_LABEL[r.status]}`,
      });
    },
    [agent, logActivity],
  );

  const runOne = async (test: LabTest): Promise<void> => {
    if (busy.current) return;
    busy.current = true;
    setIsBusy(true);
    setRunning(new Set([test.id]));
    try {
      record(await runTest(test, env), test.name);
    } finally {
      setRunning(new Set());
      busy.current = false;
      setIsBusy(false);
    }
  };

  const runEvery = async (): Promise<void> => {
    if (busy.current) return;
    busy.current = true;
    setIsBusy(true);
    try {
      await runAll(env, {
        onStart: (id) => setRunning(new Set([id])),
        onResult: (r) => record(r, LAB_TESTS.find((t) => t.id === r.id)?.name ?? r.id),
      });
    } finally {
      setRunning(new Set());
      busy.current = false;
      setIsBusy(false);
    }
  };

  const exportReport = (): void => {
    const report = buildReport(results, env, Date.now());
    download(`relaymesh-lab-report-${new Date().toISOString().replace(/[:.]/g, "-")}.json`, JSON.stringify(report, null, 2));
  };

  return (
    <div className="page">
      <section className="card">
        <h3 className="card-title">
          Testing Lab <span className="muted">Every result comes from a real request. Nothing is simulated.</span>
        </h3>
        <div className="console-actions">
          <label className="field lab-agent">
            <span className="field-label">Agent under test</span>
            <select value={agent} onChange={(e) => setAgent(e.target.value as AgentId)} disabled={isBusy}>
              <option value="a">Agent A</option>
              <option value="b">Agent B</option>
            </select>
          </label>
          <button type="button" className="btn btn-primary" onClick={() => void runEvery()} disabled={isBusy}>
            Run all supported
          </button>
          <button type="button" className="btn" onClick={() => setResults(new Map())} disabled={isBusy || results.size === 0}>
            Clear results
          </button>
          <button type="button" className="btn" onClick={exportReport} disabled={results.size === 0}>
            Export JSON report
          </button>
        </div>
        <p className="muted">
          Passed means the observed behavior matched the expectation. Inconclusive means the bounded observation saw neither success nor failure.
          Tests marked "Writes state" ask for confirmation first.
        </p>
      </section>

      {LAB_TESTS.map((t) => (
        <TestCard key={t.id} test={t} result={results.get(t.id)} running={running.has(t.id)} disabled={isBusy} onRun={() => void runOne(t)} />
      ))}

      <section className="card">
        <h3 className="card-title">
          Unsupported scenarios <span className="muted">No run button. Listed so nothing is implied to work.</span>
        </h3>
        <ul className="lab-list">
          {UNSUPPORTED.map((u) => (
            <li key={u.id}>
              <div>
                <strong>{u.name}</strong> <StatusTag status="unsupported" />
              </div>
              <div className="muted">{u.reason}</div>
              {u.coveredBy !== undefined && <div className="muted">Covered by relay-agent tests: <span className="mono">{u.coveredBy}</span></div>}
            </li>
          ))}
        </ul>
      </section>

      {pending !== null && <ConfirmDialog pending={pending} />}
    </div>
  );
}
