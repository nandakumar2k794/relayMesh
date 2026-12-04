import { describe, expect, it } from "vitest";
import type { StatusBody } from "../api/types.js";
import { routeFromHash } from "../nav.js";
import { ACTIVITY_CAP, appendActivity, diffStatus, type ActivityEvent } from "./activity.js";
import { computeMetrics, connectionState, initialSnapshots, type Snapshots } from "./metrics.js";

function status(over: { pending?: number; done?: number; failed?: number; incoming?: number } = {}): StatusBody {
  return {
    nodeId: "node-x",
    neighbors: [],
    queues: {
      outgoing: { pending: over.pending ?? 0, in_flight: 0, done: over.done ?? 0, failed: over.failed ?? 0, rows: [] },
      incoming: { pending: over.incoming ?? 0 },
    },
  };
}

function snaps(a: StatusBody | null, b: StatusBody | null, checking = false): Snapshots {
  const mk = (s: StatusBody | null) => ({ status: s, error: s ? null : "down", lastCheckedAt: 1, checking });
  return { a: mk(a), b: mk(b) };
}

describe("connectionState", () => {
  it("is checking before the first results", () => {
    expect(connectionState(initialSnapshots())).toBe("checking");
  });
  it("is connected only when both agents verified", () => {
    expect(connectionState(snaps(status(), status()))).toBe("connected");
    expect(connectionState(snaps(status(), null))).toBe("partial");
    expect(connectionState(snaps(null, null))).toBe("disconnected");
  });
});

describe("computeMetrics", () => {
  it("sums when both reachable", () => {
    const m = computeMetrics(snaps(status({ pending: 2, done: 1 }), status({ pending: 1, incoming: 4, failed: 1 })));
    expect(m.outgoingQueued).toBe(3);
    expect(m.hopReceipts).toBe(1);
    expect(m.incomingPending).toBe(4);
    expect(m.failedOrRetrying).toBe(1);
  });
  it("reports unknown (null) when an agent is unreachable", () => {
    const m = computeMetrics(snaps(status(), null));
    expect(m.agentsReachable).toBe(1);
    expect(m.outgoingQueued).toBeNull();
    expect(m.hopReceipts).toBeNull();
  });
});

describe("activity", () => {
  it("caps the log, newest first", () => {
    let log: ActivityEvent[] = [];
    for (let i = 0; i < ACTIVITY_CAP + 20; i++) {
      log = appendActivity(log, { id: i, at: i, level: "info", source: "api", text: String(i) });
    }
    expect(log).toHaveLength(ACTIVITY_CAP);
    expect(log[0]?.id).toBe(ACTIVITY_CAP + 19);
  });
  it("diffs only real changes", () => {
    expect(diffStatus("a", status(), status())).toEqual([]);
    const events = diffStatus("a", status({ pending: 1 }), status({ pending: 0, done: 1 }));
    expect(events.map((e) => e.text)).toEqual([
      "Agent A outgoing queued: 1 \u2192 0",
      "Agent A hop receipts (neighbor stored): 0 \u2192 1",
    ]);
  });
});

describe("routeFromHash", () => {
  it("resolves known hashes and falls back to overview", () => {
    expect(routeFromHash("#/lab")).toBe("lab");
    expect(routeFromHash("")).toBe("overview");
    expect(routeFromHash("#/nope")).toBe("overview");
  });
});
