import fc from "fast-check";
import { afterEach, describe, expect, it } from "vitest";
import type { Bundle } from "../../protocol/schemas.js";
import { bundleArb } from "../../testing/arbitraries-protocol.js";
import { openDatabase } from "../database.js";
import { openStorage } from "../storage.js";
import type { Storage } from "../types.js";

const LOCAL = "a".repeat(64);
const HOP = "b".repeat(64);

function sampleBundle(seed: number): Bundle {
  return fc.sample(bundleArb, { seed, numRuns: 1 })[0] as Bundle;
}

const open: Storage[] = [];
function newStorage(): Storage {
  const r = openStorage({ path: ":memory:", localNodeId: LOCAL });
  if (!r.ok) throw new Error(`openStorage failed: ${JSON.stringify(r.error)}`);
  open.push(r.value);
  return r.value;
}

afterEach(() => {
  while (open.length > 0) open.pop()?.close();
});

describe("queue edge cases", () => {
  it("updateOutgoingState on an unknown messageId returns a constraint error", () => {
    const s = newStorage();
    const r = s.updateOutgoingState("00000000-0000-4000-8000-000000000000", { state: "done" });
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.error.kind).toBe("constraint");
  });

  it("markIncomingDone on an unknown messageId returns a constraint error", () => {
    const s = newStorage();
    const r = s.markIncomingDone("00000000-0000-4000-8000-000000000000");
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.error.kind).toBe("constraint");
  });

  it("an empty patch is a successful no-op that leaves the row unchanged", () => {
    const s = newStorage();
    const b = sampleBundle(1);
    expect(s.enqueueOutgoing(b, HOP).ok).toBe(true);
    const before = s.listPendingOutgoing();
    const r = s.updateOutgoingState(b.messageId, {});
    expect(r.ok).toBe(true);
    expect(s.listPendingOutgoing()).toEqual(before);
  });

  it("enqueueOutgoing and enqueueIncoming of a duplicate succeed with duplicate: true", () => {
    const s = newStorage();
    const b = sampleBundle(2);
    const first = s.enqueueOutgoing(b, HOP);
    expect(first).toEqual({ ok: true, value: { duplicate: false } });
    const second = s.enqueueOutgoing(b, HOP);
    expect(second).toEqual({ ok: true, value: { duplicate: true } });
    const rows = s.listPendingOutgoing();
    expect(rows.ok && rows.value.length).toBe(1);

    const c = sampleBundle(3);
    expect(s.enqueueIncoming(c)).toEqual({ ok: true, value: { duplicate: false } });
    expect(s.enqueueIncoming(c)).toEqual({ ok: true, value: { duplicate: true } });
    const inc = s.listPendingIncoming();
    expect(inc.ok && inc.value.length).toBe(1);
  });

  it("an invalid Bundle returns a validation error and writes nothing", () => {
    const s = newStorage();
    const good = sampleBundle(4);
    const bad = { ...good, hopLimit: -1 } as Bundle;

    for (const r of [s.enqueueOutgoing(bad, HOP), s.enqueueIncoming(bad), s.storeBundle(bad)]) {
      expect(r.ok).toBe(false);
      if (!r.ok) expect(r.error.kind).toBe("validation");
    }
    const got = s.getBundle(good.messageId);
    expect(got).toEqual({ ok: true, value: undefined });
    const out = s.listPendingOutgoing();
    const inc = s.listPendingIncoming();
    expect(out.ok && out.value).toEqual([]);
    expect(inc.ok && inc.value).toEqual([]);
  });

  it("a transaction whose second statement violates a foreign key rolls back the first", () => {
    const opened = openDatabase(":memory:", LOCAL);
    if (!opened.ok) throw new Error(JSON.stringify(opened.error));
    const db = opened.value;
    try {
      expect(db.pragma("foreign_keys", { simple: true })).toBe(1);
      const b = sampleBundle(5);
      const missing = "00000000-0000-4000-8000-000000000000";
      expect(() =>
        db.transaction(() => {
          db.prepare(
            "INSERT INTO messages (message_id, origin_node_id, destination_node_id, priority, priority_rank, created_at, expires_at, hop_limit, bundle_json) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)",
          ).run(b.messageId, b.originNodeId, b.destinationNodeId, b.priority, 2, 1, 2, 1, "{}");
          db.prepare(
            "INSERT INTO outgoing_queue (message_id, next_hop_node_id, attempt_count, next_attempt_at, state) VALUES (?, ?, 0, 0, 'pending')",
          ).run(missing, HOP);
        })(),
      ).toThrow(/FOREIGN KEY/i);
      const count = db.prepare("SELECT COUNT(*) AS n FROM messages WHERE message_id = ?").get(b.messageId) as {
        n: number;
      };
      expect(count.n).toBe(0);
      const q = db.prepare("SELECT COUNT(*) AS n FROM outgoing_queue").get() as { n: number };
      expect(q.n).toBe(0);
    } finally {
      db.close();
    }
  });
});
