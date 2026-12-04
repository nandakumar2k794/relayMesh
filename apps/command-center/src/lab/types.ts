import type { AgentClient } from "../api/client.js";
import type { AgentId, CreateMessageResponse } from "../api/types.js";

/** "inconclusive" means the bounded observation ended without proof either way. It is never a pass. */
export type TestStatus = "passed" | "failed" | "running" | "skipped" | "unsupported" | "inconclusive";

export interface Check {
  name: string;
  ok: boolean;
  expected: string;
  actual: string;
}

/** What a test body reports. The runner adds timing and identity. */
export interface Outcome {
  status: "passed" | "failed" | "skipped" | "inconclusive";
  expected: string;
  actual: string;
  checks: Check[];
  output: string[];
}

export interface TestResult extends Outcome {
  id: string;
  startedAt: number;
  durationMs: number;
}

export interface ConfirmRequest {
  title: string;
  /** Tests that will write, with their side effects, shown in the dialog. */
  items: { name: string; sideEffect: string }[];
}

/** Everything a test may touch. All I/O goes through these members so tests can run against a fake fetch. */
export interface LabEnv {
  /** Agent under test. */
  agent: AgentId;
  client: AgentClient;
  /** Used for requests the typed client cannot produce (malformed JSON, wrong content type) and for the unreachable client. */
  fetchImpl: typeof fetch;
  /** Prefix before `/agents/<id>`; empty for same-origin. */
  baseUrl: string;
  timeoutMs: number;
  /** Base URL where nothing is expected to listen (used only for a GET /status). */
  unreachableBase: string;
  now: () => number;
  sleep: (ms: number) => Promise<void>;
  pollIntervalMs: number;
  pollTimeoutMs: number;
  confirm: (req: ConfirmRequest) => Promise<boolean>;
  /** Called after a real, successful POST /messages so the dashboard can refresh. */
  onSubmitted?: (agent: AgentId, res: CreateMessageResponse) => void;
  randomHex: (bytes: number) => string;
  uuid: () => string;
}

export interface LabTest {
  id: string;
  name: string;
  description: string;
  preconditions: string[];
  verifies: string;
  expected: string;
  /** True when the test changes agent state. Such tests require confirmation. */
  writes: boolean;
  sideEffect?: string;
  run: (env: LabEnv) => Promise<Outcome>;
}

export interface UnsupportedScenario {
  id: string;
  name: string;
  reason: string;
  /** Where the behavior is covered today, if anywhere. */
  coveredBy?: string;
}
