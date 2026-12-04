import { readFileSync } from "node:fs";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  openStorage,
  type Bundle,
  type OutgoingState,
  type Storage,
} from "@relaymesh/core";
import { createNeighborRegistry } from "../neighbor-registry.js";
import { buildStatus, type StatusBody } from "../status.js";
import { fakeNodeId, makeBundle, makeReceipt } from "./helpers/bundles.js";
import { createFailingStorage, type FailingStorage } from "./helpers/failing-storage.js";
import { createTempDir, type TempDir } from "./helpers/temp.js";

const LOCAL = fakeNodeId(1);
const PEER_B = fakeNodeId(2);
const PEER_C = fakeNodeId(3);
const SECRET_PAYLOAD = "DISTINCTIVE-PAYLOAD-7f3a9c";

const neighbors = createNeighborRegistry([
  { nodeId: PEER_B, url: "http://127.0.0.1:9001" },
  { nodeId: PEER_C, url: "http://127.0.0.1:9002" },
]);

let dir: TempDir;
let dbPath: string;
let real: Storage;
let fs: FailingStorage;

function open(): Storage {
  const opened = openStorage({ path: dbPath, localNodeId: LOCAL });
  if (!opened.ok) throw new Error(`openStorage failed: ${opened.error.kind}`);
  return opened.value;
}

beforeEach(async () => {
  dir = await createTempDir();
  dbPath = dir.file("node.db");
  real = open();
  fs = createFailingStorage(real);
});

afterEach(async () => {
  real.close();
  await dir.cleanup();
});

function outgoing(nextHop = PEER_B, payload: Bundle["payload"] = { text: SECRET_PAYLOAD }): Bundle {
  const bundle = makeBundle({ originNodeId: LOCAL, destinationNodeId: nextHop, payload });
  const r = real.enqueueOutgoing(bundle, nextHop);
  if (!r.ok) throw new Error(`enqueueOutgoing failed: ${r.error.kind}`);
  return bundle;
}

function setState(bundle: Bundle, state: OutgoingState): void {
  const r = real.updateOutgoingState(bundle.messageId, { state });
  if (!r.ok) throw new Error(`updateOutgoingState failed: ${r.error.kind}`);
}

function status(storage: Storage = fs.storage): StatusBody {
  const r = buildStatus(storage, neighbors, LOCAL);
  if (!r.ok) throw new Error(`buildStatus failed: ${r.code}`);
  return r.value;
}

describe("buildStatus", () => {
  it("reports empty queues and the configured neighbors", () => {
    const s = status();
    expect(s.nodeId).toBe(LOCAL);
    expect(s.neighbors).toEqual([
      { nodeId: PEER_B, url: "http://127.0.0.1:9001" },
      { nodeId: PEER_C, url: "http://127.0.0.1:9002" },
    ]);
    expect(s.queues.outgoing).toEqual({ pending: 0, in_flight: 0, done: 0, failed: 0, rows: [] });
    expect(s.queues.incoming).toEqual({ pending: 0 });
  });

  it("tallies each outgoing state and lists every row with its fields", () => {
    const a = outgoing();
    const b = outgoing();
    const c = outgoing();
    const d = outgoing();
    const e = outgoing();
    setState(b, "in_flight");
    setState(c, "done");
    setState(d, "failed");
    setState(e, "failed");

    const s = status();
    expect(s.queues.outgoing).toMatchObject({ pending: 1, in_flight: 1, done: 1, failed: 2 });
    expect(s.queues.outgoing.rows).toHaveLength(5);

    const listed = real.listOutgoing();
    if (!listed.ok) throw new Error("listOutgoing failed");
    expect(s.queues.outgoing.rows.map(({ receipts: _r, ...row }) => row)).toEqual(listed.value);

    const rowA = s.queues.outgoing.rows.find((r) => r.messageId === a.messageId);
    expect(rowA).toMatchObject({ nextHopNodeId: PEER_B, state: "pending", attemptCount: 0 });
    expect(typeof rowA?.nextAttemptAt).toBe("number");
  });

  it("counts pending incoming rows", () => {
    for (let i = 0; i < 3; i += 1) {
      const r = real.enqueueIncoming(makeBundle({ originNodeId: PEER_B, destinationNodeId: LOCAL }));
      if (!r.ok) throw new Error("enqueueIncoming failed");
    }
    expect(status().queues.incoming.pending).toBe(3);
  });

  it("classifies receipts by type: hop only, destination only, both, none", () => {
    const hopOnly = outgoing();
    const destOnly = outgoing();
    const both = outgoing();
    const none = outgoing();
    const add = (b: Bundle, receiptType: "hop" | "destination", issuer: string): void => {
      const r = real.appendDeliveryReceipt(
        makeReceipt({ messageId: b.messageId, issuingNodeId: issuer, receiptType }),
      );
      if (!r.ok) throw new Error(`appendDeliveryReceipt failed: ${r.error.kind}`);
    };
    add(hopOnly, "hop", PEER_B);
    add(destOnly, "destination", PEER_B);
    add(both, "hop", PEER_B);
    add(both, "destination", PEER_C);
    setState(hopOnly, "done");

    const rows = status().queues.outgoing.rows;
    const types = (b: Bundle): string[] =>
      (rows.find((r) => r.messageId === b.messageId)?.receipts ?? []).map((r) => r.receiptType).sort();
    expect(types(hopOnly)).toEqual(["hop"]);
    expect(types(destOnly)).toEqual(["destination"]);
    expect(types(both)).toEqual(["destination", "hop"]);
    expect(types(none)).toEqual([]);

    // Each row carries only its own receipts.
    for (const row of rows) {
      for (const receipt of row.receipts) expect(receipt.messageId).toBe(row.messageId);
    }
  });

  it("never uses 'delivered' or 'delivery' wording in field names", () => {
    const b = outgoing();
    real.appendDeliveryReceipt(makeReceipt({ messageId: b.messageId, issuingNodeId: PEER_B }));
    setState(b, "done");
    const keys = new Set<string>();
    const walk = (v: unknown): void => {
      if (Array.isArray(v)) v.forEach(walk);
      else if (v !== null && typeof v === "object") {
        for (const [k, inner] of Object.entries(v)) {
          keys.add(k);
          walk(inner);
        }
      }
    };
    walk(status());
    for (const key of keys) expect(key.toLowerCase()).not.toMatch(/deliver/);
  });

  it("does not expose payloads or key material", () => {
    const b = outgoing();
    real.appendDeliveryReceipt(makeReceipt({ messageId: b.messageId, issuingNodeId: PEER_B }));
    real.enqueueIncoming(
      makeBundle({ originNodeId: PEER_B, destinationNodeId: LOCAL, payload: { text: SECRET_PAYLOAD } }),
    );
    const json = JSON.stringify(status());
    expect(json).not.toContain(SECRET_PAYLOAD);
    expect(json).not.toMatch(/payload|privateKey|seed|secret|keyFile/i);
  });

  it("makes exactly one listOutgoing and one listPendingIncoming call, and one getDeliveryReceipts per row", () => {
    outgoing();
    outgoing();
    outgoing();
    fs.resetCounts();
    status();
    expect(fs.callCount("listOutgoing")).toBe(1);
    expect(fs.callCount("listPendingIncoming")).toBe(1);
    expect(fs.callCount("getDeliveryReceipts")).toBe(3);
    expect(fs.callCount("listPendingOutgoing")).toBe(0);
  });

  it("reflects persistent state after closing and reopening the database", () => {
    const a = outgoing();
    const b = outgoing(PEER_C);
    setState(a, "done");
    real.appendDeliveryReceipt(makeReceipt({ messageId: a.messageId, issuingNodeId: PEER_B }));
    real.enqueueIncoming(makeBundle({ originNodeId: PEER_B, destinationNodeId: LOCAL }));
    const before = status();

    real.close();
    real = open();
    fs = createFailingStorage(real);
    const after = status();

    expect(after).toEqual(before);
    expect(after.queues.outgoing).toMatchObject({ pending: 1, done: 1 });
    expect(after.queues.outgoing.rows.map((r) => r.messageId).sort()).toEqual(
      [a.messageId, b.messageId].sort(),
    );
  });

  it("reports identical done and failed counts after closing and reopening the database", () => {
    const a = outgoing();
    const b = outgoing();
    const c = outgoing();
    setState(a, "done");
    setState(b, "failed");
    setState(c, "failed");
    const before = status().queues.outgoing;
    expect(before).toMatchObject({ done: 1, failed: 2 });

    real.close();
    real = open();
    fs = createFailingStorage(real);
    const after = status().queues.outgoing;

    expect(after).toMatchObject({ pending: 0, in_flight: 0, done: 1, failed: 2 });
    expect(after).toEqual(before);
  });

  it("does not depend on the Outcome_Ledger", () => {
    const source = readFileSync(new URL("../status.ts", import.meta.url), "utf8");
    expect(source).not.toMatch(/outcome-ledger|OutcomeLedger/i);
    expect(buildStatus.length).toBe(3);
  });

  describe("storage failures", () => {
    it("returns storage_error when listOutgoing fails", () => {
      fs.fail("listOutgoing", { always: true });
      expect(buildStatus(fs.storage, neighbors, LOCAL)).toEqual({ ok: false, code: "storage_error" });
    });

    it("returns storage_error when listPendingIncoming fails", () => {
      fs.fail("listPendingIncoming", { always: true });
      expect(buildStatus(fs.storage, neighbors, LOCAL)).toEqual({ ok: false, code: "storage_error" });
    });

    it("returns storage_error (no partial status) when getDeliveryReceipts fails for one row", () => {
      outgoing();
      outgoing();
      outgoing();
      fs.failNth("getDeliveryReceipts", 2);
      expect(buildStatus(fs.storage, neighbors, LOCAL)).toEqual({ ok: false, code: "storage_error" });
    });

    it("never throws when a storage method throws", () => {
      const throwing = new Proxy(real, {
        get(target, prop, receiver): unknown {
          if (prop === "listOutgoing") {
            return () => {
              throw new Error("boom");
            };
          }
          return Reflect.get(target, prop, receiver) as unknown;
        },
      });
      expect(buildStatus(throwing, neighbors, LOCAL)).toEqual({ ok: false, code: "storage_error" });
    });
  });
});
