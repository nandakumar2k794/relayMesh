import { createContext, useCallback, useContext, useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { createClient, type AgentClient } from "../api/client.js";
import type { AgentId, CreateMessageResponse, StatusBody } from "../api/types.js";
import type { Submission } from "./submissions.js";
import { appendActivity, diffStatus, type ActivityEvent, type NewActivity } from "./activity.js";
import { AGENT_IDS, computeMetrics, connectionState, initialSnapshots, type ConnectionState, type Metrics, type Snapshots } from "./metrics.js";

export const DEFAULT_POLL_MS = 5000;

export interface StatusContextValue {
  client: AgentClient;
  snapshots: Snapshots;
  connection: ConnectionState;
  metrics: Metrics;
  activity: readonly ActivityEvent[];
  refreshing: boolean;
  /** Check both agents now. Resolves when both checks finish. */
  refresh: () => Promise<void>;
  /** Append a real event (used by pages after real API calls). */
  logActivity: (event: NewActivity) => void;
  /** Epoch ms of the last check that returned a verified /status, per agent. */
  lastOkAt: Record<AgentId, number | null>;
  /** Latest real, successful POST /messages result (null until one happens). */
  lastSubmission: Submission | null;
  /**
   * Record a successful POST /messages result for the agent that accepted it.
   * Call only with a real response. Logs activity and triggers an immediate status refresh.
   */
  recordSubmission: (agent: AgentId, result: CreateMessageResponse) => void;
}

const StatusContext = createContext<StatusContextValue | null>(null);

export function useStatus(): StatusContextValue {
  const ctx = useContext(StatusContext);
  if (ctx === null) throw new Error("useStatus must be used inside <StatusProvider>");
  return ctx;
}

interface ProviderProps {
  children: ReactNode;
  pollMs?: number;
  client?: AgentClient;
}

export function StatusProvider({ children, pollMs = DEFAULT_POLL_MS, client: injected }: ProviderProps) {
  const client = useMemo(() => injected ?? createClient(), [injected]);
  const [snapshots, setSnapshots] = useState<Snapshots>(initialSnapshots);
  const [activity, setActivity] = useState<readonly ActivityEvent[]>([]);
  const [refreshing, setRefreshing] = useState(false);
  const last = useRef<Record<AgentId, StatusBody | null>>({ a: null, b: null });
  const failing = useRef<Record<AgentId, boolean>>({ a: false, b: false });
  const inflight = useRef<Partial<Record<AgentId, Promise<void>>>>({});
  const seq = useRef(0);
  const subSeq = useRef(0);
  const [lastOkAt, setLastOkAt] = useState<Record<AgentId, number | null>>({ a: null, b: null });
  const [lastSubmission, setLastSubmission] = useState<Submission | null>(null);

  const logActivity = useCallback((event: NewActivity) => {
    seq.current += 1;
    const full: ActivityEvent = { ...event, id: seq.current, at: Date.now() };
    setActivity((log) => appendActivity(log, full));
  }, []);

  const checkAgent = useCallback(
    (agent: AgentId): Promise<void> => {
      const existing = inflight.current[agent];
      if (existing !== undefined) return existing;
      const run = (async () => {
        const name = `Agent ${agent.toUpperCase()}`;
        try {
          const status = await client.getStatus(agent);
          const events = diffStatus(agent, last.current[agent], status);
          last.current[agent] = status;
          failing.current[agent] = false;
          setLastOkAt((t) => ({ ...t, [agent]: Date.now() }));
          setSnapshots((s) => ({ ...s, [agent]: { status, error: null, lastCheckedAt: Date.now(), checking: false } }));
          for (const e of events) logActivity(e);
        } catch (err) {
          const message = err instanceof Error ? err.message : "unknown error";
          // Log only on the transition into failure, not on every poll.
          const alreadyFailing = failing.current[agent];
          failing.current[agent] = true;
          last.current[agent] = null;
          setSnapshots((s) => ({ ...s, [agent]: { status: null, error: message, lastCheckedAt: Date.now(), checking: false } }));
          if (!alreadyFailing) {
            logActivity({ level: "error", source: "api", agent, text: `${name} status check failed: ${message}` });
          }
        }
      })().finally(() => {
        delete inflight.current[agent];
      });
      inflight.current[agent] = run;
      return run;
    },
    [client, logActivity],
  );

  const refresh = useCallback(async () => {
    setRefreshing(true);
    try {
      await Promise.all(AGENT_IDS.map((id) => checkAgent(id)));
    } finally {
      setRefreshing(false);
    }
  }, [checkAgent]);

  useEffect(() => {
    const poll = (): void => {
      if (document.hidden) return;
      void Promise.all(AGENT_IDS.map((id) => checkAgent(id)));
    };
    poll();
    const timer = setInterval(poll, pollMs);
    const onVisible = (): void => {
      if (!document.hidden) poll();
    };
    document.addEventListener("visibilitychange", onVisible);
    return () => {
      clearInterval(timer);
      document.removeEventListener("visibilitychange", onVisible);
    };
  }, [checkAgent, pollMs]);

  const recordSubmission = useCallback(
    (agent: AgentId, result: CreateMessageResponse) => {
      subSeq.current += 1;
      setLastSubmission({
        id: subSeq.current,
        agent,
        messageId: result.messageId,
        nextHopNodeId: result.nextHopNodeId,
        at: Date.now(),
      });
      logActivity({
        level: "info",
        source: "api",
        agent,
        text: `Agent ${agent.toUpperCase()} queued message ${result.messageId} for next hop ${result.nextHopNodeId}`,
      });
      void Promise.all(AGENT_IDS.map((id) => checkAgent(id)));
    },
    [checkAgent, logActivity],
  );

  const value = useMemo<StatusContextValue>(
    () => ({
      client,
      snapshots,
      connection: connectionState(snapshots),
      metrics: computeMetrics(snapshots),
      activity,
      refreshing,
      refresh,
      logActivity,
      lastOkAt,
      lastSubmission,
      recordSubmission,
    }),
    [client, snapshots, activity, refreshing, refresh, logActivity, lastOkAt, lastSubmission, recordSubmission],
  );

  return <StatusContext.Provider value={value}>{children}</StatusContext.Provider>;
}
