import { describe, expect, it } from "vitest";
import type { StatusBody } from "../api/types.js";
import type { Snapshots } from "./metrics.js";
import type { Submission } from "./submissions.js";
import { linkDrawn, messagePhase, neighborReport, packetRoute, reachability } from "./topology.js";

function status(nodeId: string, neighbors: string[], rows: StatusBody["queues"]["outgoing"]["rows"] = []): StatusBody {
  return {
    nodeId,
    neighbors: neighbors.map((n) => ({ nodeId: n, url: `http://${n}` })),
    queues: { outgoing: { pending: 0, in_flight: 0, done: 0, failed: 0, rows }, incoming: { pending: 0 } },
  };
}
const snap = (s: StatusBody | null, checking = false) => ({ status: s, error: s ? null : "down", lastCheckedAt: 1, checking });
const snaps = (a: StatusBody | null, b: StatusBody | null): Snapshots => ({ a: snap(a), b: snap(b) });
const sub: Submission = { id: 1, agent: "a", messageId: "m1", nextHopNodeId: "nb", at: 0 };

describe("reachability", () => {
  it("maps checking, down, clean and retrying", () => {
    expect(reachability(snap(null, true))).toBe("grey");
    expect(reachability(snap(null))).toBe("red");
    expect(reachability(snap(status("na", [])))).toBe("green");
    const retry = status("na", [], [{ messageId: "m", nextHopNodeId: "nb", attemptCount: 2, nextAttemptAt: 0, state: "pending", receipts: [] }]);
    expect(reachability(snap(retry))).toBe("amber");
  });
});

describe("links", () => {
  it("draws only when a neighbor is actually reported", () => {
    expect(linkDrawn(snaps(status("na", []), status("nb", [])))).toBe(false);
    expect(linkDrawn(snaps(status("na", ["nb"]), status("nb", [])))).toBe(true);
    expect(linkDrawn(snaps(status("na", ["nb"]), null))).toBe(true);
    expect(linkDrawn(snaps(null, null))).toBe(false);
  });
  it("does not match a neighbor with a different id", () => {
    expect(neighborReport(snap(status("na", ["zzz"])), snap(status("nb", [])))).toBe("none");
  });
});

describe("packetRoute and messagePhase", () => {
  it("routes only along a reported, verified link", () => {
    expect(packetRoute(sub, snaps(status("na", ["nb"]), status("nb", [])))).toEqual({ from: "a", to: "b" });
    expect(packetRoute(sub, snaps(status("na", []), status("nb", [])))).toBeNull();
    expect(packetRoute(sub, snaps(status("na", ["nb"]), null))).toBeNull();
  });
  it("derives the phase from the sender's real row", () => {
    const row = (state: "pending" | "done" | "failed", attemptCount = 0) => ({
      messageId: "m1", nextHopNodeId: "nb", attemptCount, nextAttemptAt: 0, state, receipts: [],
    });
    const of = (r: ReturnType<typeof row>) => messagePhase(sub, snaps(status("na", ["nb"], [r]), status("nb", [])));
    expect(of(row("pending"))).toBe("queued");
    expect(of(row("pending", 1))).toBe("retrying");
    expect(of(row("done"))).toBe("hop-receipt");
    expect(of(row("failed"))).toBe("failed");
    expect(messagePhase(sub, snaps(status("na", ["nb"]), status("nb", [])))).toBe("unknown");
  });
});
