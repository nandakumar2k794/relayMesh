import { LAB_TESTS } from "./tests.js";
import { UNSUPPORTED } from "./unsupported.js";
import type { ConfirmRequest, LabEnv, LabTest, Outcome, TestResult } from "./types.js";

export interface RunOptions {
  /** True when the caller already obtained confirmation for writes (used by runAll). */
  confirmed?: boolean;
}

function confirmRequest(tests: readonly LabTest[]): ConfirmRequest {
  return {
    title: tests.length === 1 ? `Run "${tests[0]?.name ?? ""}"?` : `Run ${tests.length} tests that change agent state?`,
    items: tests.map((t) => ({ name: t.name, sideEffect: t.sideEffect ?? "Changes agent state." })),
  };
}

function finish(test: LabTest, startedAt: number, env: LabEnv, outcome: Outcome): TestResult {
  return { ...outcome, id: test.id, startedAt, durationMs: Math.max(0, env.now() - startedAt) };
}

/**
 * Runs one test against the real API and classifies the result.
 * A write test is skipped (and nothing is sent) unless confirmed.
 * An unexpected exception is reported as failed with its message, never swallowed.
 */
export async function runTest(test: LabTest, env: LabEnv, options: RunOptions = {}): Promise<TestResult> {
  const startedAt = env.now();
  if (test.writes && options.confirmed !== true) {
    let ok = false;
    try {
      ok = await env.confirm(confirmRequest([test]));
    } catch {
      ok = false;
    }
    if (!ok) {
      return finish(test, startedAt, env, {
        status: "skipped",
        expected: test.expected,
        actual: "Not run: confirmation was declined. Nothing was sent.",
        checks: [],
        output: ["Confirmation declined."],
      });
    }
  }
  try {
    const outcome = await test.run(env);
    return finish(test, startedAt, env, outcome);
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    return finish(test, startedAt, env, {
      status: "failed",
      expected: test.expected,
      actual: `Unexpected error while running the test: ${message}`,
      checks: [],
      output: [`Unexpected error: ${message}`],
    });
  }
}

export interface RunAllHooks {
  onStart?: (id: string) => void;
  onResult?: (result: TestResult) => void;
}

/**
 * Runs every supported test in order. One confirmation covers all write tests.
 * If it is declined, write tests are skipped and the rest still run.
 */
export async function runAll(env: LabEnv, hooks: RunAllHooks = {}, tests: readonly LabTest[] = LAB_TESTS): Promise<TestResult[]> {
  const writers = tests.filter((t) => t.writes);
  let confirmed = false;
  if (writers.length > 0) {
    try {
      confirmed = await env.confirm(confirmRequest(writers));
    } catch {
      confirmed = false;
    }
  }
  const results: TestResult[] = [];
  for (const test of tests) {
    hooks.onStart?.(test.id);
    let result: TestResult;
    if (test.writes && !confirmed) {
      const at = env.now();
      result = finish(test, at, env, {
        status: "skipped",
        expected: test.expected,
        actual: "Not run: confirmation was declined. Nothing was sent.",
        checks: [],
        output: ["Confirmation declined."],
      });
    } else {
      result = await runTest(test, env, { confirmed: true });
    }
    results.push(result);
    hooks.onResult?.(result);
  }
  return results;
}

export interface LabReport {
  generatedAt: string;
  agent: string;
  note: string;
  summary: Record<string, number>;
  results: { id: string; name: string; status: string; durationMs: number; expected: string; actual: string; checks: TestResult["checks"]; output: string[] }[];
  notRun: { id: string; name: string; status: "not run" | "unsupported"; reason?: string; coveredBy?: string }[];
}

/** Builds the JSON report from real results only. Tests without a result are listed as "not run". */
export function buildReport(results: ReadonlyMap<string, TestResult>, env: Pick<LabEnv, "agent">, generatedAt: number, tests: readonly LabTest[] = LAB_TESTS): LabReport {
  const ran = tests.filter((t) => results.has(t.id));
  const summary: Record<string, number> = {};
  for (const t of ran) {
    const s = results.get(t.id)?.status ?? "unknown";
    summary[s] = (summary[s] ?? 0) + 1;
  }
  return {
    generatedAt: new Date(generatedAt).toISOString(),
    agent: env.agent,
    note: "Each result comes from a real request to the agent. Passed means the observed behavior matched the expectation. Inconclusive means no success or failure was observed.",
    summary,
    results: ran.map((t) => {
      const r = results.get(t.id) as TestResult;
      return { id: t.id, name: t.name, status: r.status, durationMs: r.durationMs, expected: r.expected, actual: r.actual, checks: r.checks, output: r.output };
    }),
    notRun: [
      ...tests.filter((t) => !results.has(t.id)).map((t) => ({ id: t.id, name: t.name, status: "not run" as const })),
      ...UNSUPPORTED.map((u) => ({ id: u.id, name: u.name, status: "unsupported" as const, reason: u.reason, ...(u.coveredBy !== undefined ? { coveredBy: u.coveredBy } : {}) })),
    ],
  };
}
