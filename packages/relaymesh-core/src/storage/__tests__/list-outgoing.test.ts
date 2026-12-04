import fc from "fast-check";
import { afterEach, describe, expect, it } from "vitest";
import type { Bundle, Priority } from "../../protocol/schemas.js";
import { bundleArb } from "../../testing/arbitraries-protocol.js";
import { createTempDatabase, type TempDatabase } from "../../testing/arbitraries-storage.js";
import { openStorage } from "../storage.js";
import type { OutgoingQueueRow, Storage } from "../types.js";

const LOCAL_A = "a".repeat(64);
const LOCAL_B = "c".repeat(64);
const HOP = "b".repeat(64);
const HOP_2 = "d".repeat(64);

let counter = 0;
/** Deterministic valid Bundle with a unique messageId and the requested priority. */
function makeBundle(priority: Priority): Bundle {
  counter += 1;
  const base = fc.sample(bundleArb, { seed: counter, numRuns: 1 })[0] as Bundle;
  const messageId = `00000000-0000-4000-8000-${String(counter).padStart(12, "0")}`;
  return { ...base, messageId, priority };
}

function unwrap<T>(r: { ok: true; value: T } | { ok: false; error: unknown }): T {
  if (!r.ok) throw new Error(`storage call failed: ${JSON.stringify(r.error)}`);
  return r.value;
}

const temps: TempDatabase[] = [];
const open: Storage[] = [];

function tempDb(): TempDatabase {
  const t = createTempDatabase();
  temps.push(t);
  return t;
}

function openAt(path: string, localNodeId: string): Storage {
  const s = unwrap(openStorage({ path, localNodeId }));
  open.push(s);
  return s;
}

function closeStorage(s: Storage): void {
  s.close();
  open.splice(open.indexOf(s), 1);
}

afterEach(() => {
  while (open.length > 0) open.pop()?.close();
  while (temps.length > 0) temps.pop()?.cleanup();
});

describe("Storage.listOutgoing", () => {
  it("returns an empty list for an empty queue", () => {
    const s = openAt(tempDb().path, LOCAL_A);
    expect(s.listOutgoing()).toEqual({ ok: true, value: [] });
  });

  it("returns rows in every state with exactly the five fields", () => {
    const s = openAt(tempDb().path, LOCAL_A);
    const [p, f, d, x] = [makeBundle("NORMAL"), makeBundle("NORMAL"), makeBundle("NORMAL"), makeBundle("NORMAL")];
    for (const b of [p, f, d, x]) unwrap(s.enqueueOutgoing(b, HOP));
    unwrap(s.updateOutgoingState(f!.messageId, { state: "in_flight", attemptCount: 1, nextAttemptAt: 100 }));
    unwrap(s.updateOutgoingState(d!.messageId, { state: "done", attemptCount: 2, nextAttemptAt: 200 }));
    unwrap(s.updateOutgoingState(x!.messageId, { state: "failed", attemptCount: 5, nextAttemptAt: 300 }));

    const rows = unwrap(s.listOutgoing());
    expect(rows).toHaveLength(4);
    const byId = new Map(rows.map((r) => [r.messageId, r]));
    expect(byId.get(p!.messageId)?.state).toBe("pending");
    expect(byId.get(f!.messageId)).toEqual({
      messageId: f!.messageId,
      nextHopNodeId: HOP,
      state: "in_flight",
      attemptCount: 1,
      nextAttemptAt: 100,
    });
    expect(byId.get(d!.messageId)).toEqual({
      messageId: d!.messageId,
      nextHopNodeId: HOP,
      state: "done",
      attemptCount: 2,
      nextAttemptAt: 200,
    });
    expect(byId.get(x!.messageId)).toEqual({
      messageId: x!.messageId,
      nextHopNodeId: HOP,
      state: "failed",
      attemptCount: 5,
      nextAttemptAt: 300,
    });
    for (const r of rows) {
      expect(Object.keys(r).sort()).toEqual(
        ["attemptCount", "messageId", "nextAttemptAt", "nextHopNodeId", "state"].sort(),
      );
    }
  });

  it("orders by priority, then nextAttemptAt, then insertion order, regardless of state", () => {
    const s = openAt(tempDb().path, LOCAL_A);
    const low = makeBundle("LOW");
    const normalLate = makeBundle("NORMAL");
    const normalEarlyFirst = makeBundle("NORMAL");
    const normalEarlySecond = makeBundle("NORMAL");
    const high = makeBundle("HIGH");
    const critical = makeBundle("CRITICAL");
    const inserted = [low, normalLate, normalEarlyFirst, normalEarlySecond, high, critical];
    for (const b of inserted) unwrap(s.enqueueOutgoing(b, HOP));

    // Fixed attempt times and mixed states, so ordering cannot depend on state.
    unwrap(s.updateOutgoingState(low.messageId, { nextAttemptAt: 1, state: "failed" }));
    unwrap(s.updateOutgoingState(normalLate.messageId, { nextAttemptAt: 500, state: "pending" }));
    unwrap(s.updateOutgoingState(normalEarlyFirst.messageId, { nextAttemptAt: 10, state: "done" }));
    unwrap(s.updateOutgoingState(normalEarlySecond.messageId, { nextAttemptAt: 10, state: "in_flight" }));
    unwrap(s.updateOutgoingState(high.messageId, { nextAttemptAt: 999, state: "done" }));
    unwrap(s.updateOutgoingState(critical.messageId, { nextAttemptAt: 999, state: "failed" }));

    const ids = unwrap(s.listOutgoing()).map((r) => r.messageId);
    expect(ids).toEqual([
      critical.messageId,
      high.messageId,
      normalEarlyFirst.messageId,
      normalEarlySecond.messageId,
      normalLate.messageId,
      low.messageId,
    ]);
  });

  it("uses the same relative ordering as listPendingOutgoing", () => {
    const s = openAt(tempDb().path, LOCAL_A);
    const priorities: Priority[] = ["LOW", "NORMAL", "CRITICAL", "HIGH", "NORMAL", "CRITICAL", "LOW", "HIGH"];
    const bundles = priorities.map((p) => makeBundle(p));
    for (const b of bundles) unwrap(s.enqueueOutgoing(b, HOP));
    // Reverse next-attempt times so insertion order and time order disagree; duplicates keep ties.
    bundles.forEach((b, i) => {
      unwrap(s.updateOutgoingState(b.messageId, { nextAttemptAt: (bundles.length - i) % 3 }));
    });
    // Move some rows out of pending so the pending list is a strict subset.
    unwrap(s.updateOutgoingState(bundles[1]!.messageId, { state: "done" }));
    unwrap(s.updateOutgoingState(bundles[4]!.messageId, { state: "in_flight" }));
    unwrap(s.updateOutgoingState(bundles[6]!.messageId, { state: "failed" }));

    const all = unwrap(s.listOutgoing());
    const pending = unwrap(s.listPendingOutgoing());
    expect(all.filter((r) => r.state === "pending")).toEqual(pending);
    expect(all).toHaveLength(bundles.length);
  });

  it("listPendingOutgoing still returns only pending rows when other states exist", () => {
    const s = openAt(tempDb().path, LOCAL_A);
    const bundles = (["NORMAL", "NORMAL", "NORMAL", "NORMAL"] as const).map((p) => makeBundle(p));
    for (const b of bundles) unwrap(s.enqueueOutgoing(b, HOP));
    unwrap(s.updateOutgoingState(bundles[1]!.messageId, { state: "in_flight" }));
    unwrap(s.updateOutgoingState(bundles[2]!.messageId, { state: "done" }));
    unwrap(s.updateOutgoingState(bundles[3]!.messageId, { state: "failed" }));

    const pending = unwrap(s.listPendingOutgoing());
    expect(pending.map((r) => r.messageId)).toEqual([bundles[0]!.messageId]);
    expect(pending.every((r) => r.state === "pending")).toBe(true);
    expect(unwrap(s.listOutgoing())).toHaveLength(4);
  });

  it("does not expose rows from another database", () => {
    const a = openAt(tempDb().path, LOCAL_A);
    const b = openAt(tempDb().path, LOCAL_B);
    const inA = makeBundle("HIGH");
    const inB = makeBundle("LOW");
    unwrap(a.enqueueOutgoing(inA, HOP));
    unwrap(b.enqueueOutgoing(inB, HOP_2));

    const rowsA = unwrap(a.listOutgoing());
    const rowsB = unwrap(b.listOutgoing());
    expect(rowsA.map((r) => r.messageId)).toEqual([inA.messageId]);
    expect(rowsA[0]?.nextHopNodeId).toBe(HOP);
    expect(rowsB.map((r) => r.messageId)).toEqual([inB.messageId]);
    expect(rowsB[0]?.nextHopNodeId).toBe(HOP_2);
  });

  it("returns identical rows after closing and reopening the same file", () => {
    const tmp = tempDb();
    const first = openAt(tmp.path, LOCAL_A);
    const bundles = [makeBundle("LOW"), makeBundle("CRITICAL"), makeBundle("NORMAL"), makeBundle("NORMAL")];
    for (const b of bundles) unwrap(first.enqueueOutgoing(b, HOP));
    unwrap(first.updateOutgoingState(bundles[0]!.messageId, { state: "failed", attemptCount: 3, nextAttemptAt: 42 }));
    unwrap(first.updateOutgoingState(bundles[2]!.messageId, { state: "done", attemptCount: 1, nextAttemptAt: 7 }));
    unwrap(first.updateOutgoingState(bundles[3]!.messageId, { state: "in_flight", attemptCount: 1, nextAttemptAt: 7 }));
    const before: OutgoingQueueRow[] = unwrap(first.listOutgoing());
    expect(before).toHaveLength(4);
    closeStorage(first);

    const second = openAt(tmp.path, LOCAL_A);
    expect(unwrap(second.listOutgoing())).toEqual(before);
  });

  it("does not modify queue rows when called", () => {
    const s = openAt(tempDb().path, LOCAL_A);
    const b = makeBundle("NORMAL");
    unwrap(s.enqueueOutgoing(b, HOP));
    const one = unwrap(s.listOutgoing());
    const two = unwrap(s.listOutgoing());
    expect(two).toEqual(one);
    expect(unwrap(s.listPendingOutgoing())).toEqual(one);
  });
});
