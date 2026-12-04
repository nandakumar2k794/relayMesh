import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { openStorage, type Bundle, type Storage } from "@relaymesh/core";
import { createNeighborRegistry } from "../neighbor-registry.js";
import { handleIncomingBundle } from "../receive-pipeline.js";
import { reconstructProtectedEntries } from "../recovery.js";
import { MAX_SETTLEMENT_PASSES, SenderLoop } from "../sender-loop.js";
import { fakeMessageId, makeReceipt } from "./helpers/bundles.js";
import {
  DEFAULT_SENDER_CONFIG,
  PEER_B,
  PEER_C,
  SECRET_PAYLOAD,
  createSenderHarness,
  okFrom,
  type SenderHarness,
} from "./helpers/sender-harness.js";

/**
 * Task 10.4 behavior: Safe_Recovery step 2, Receipt_Probe, deferred recovery step 2b and the error-level
 * logging of a still-failing entry. Counting convention: the creating pass (step 3 immediate attempt) counts
 * as pass 1, so an entry created in pass 1 has `unsettledPasses = k` after pass k, every failed pass logs an
 * error from pass 1, and the recovery attempt happens in pass 3.
 */

let h: SenderHarness;
let receiver: Storage | undefined;

beforeEach(async () => {
  h = await createSenderHarness();
});

afterEach(async () => {
  vi.restoreAllMocks();
  receiver?.close();
  receiver = undefined;
  await h.cleanup();
});

async function passes(n: number): Promise<void> {
  for (let i = 0; i < n; i++) await h.loop.runPass();
}

const STILL_FAILING = "settlement still failing";
const NOT_RUN = "recovery did not run";
const RETIRED = "ledger entry retired without settlement";

const notices = (message: string) => h.logger.records.filter((r) => r.message === message);

const ALL_PENDING = { receiptPersistence: "pending", historyPersistence: "pending", stateUpdate: "pending" } as const;

function seedInFlight(b: Bundle): void {
  const r = h.real.updateOutgoingState(b.messageId, { state: "in_flight" });
  if (!r.ok) throw new Error("seed failed");
}

function successEntry(
  b: Bundle,
  ops: { receiptPersistence: "pending" | "completed"; historyPersistence: "pending" | "completed"; stateUpdate: "pending" | "completed" } = ALL_PENDING,
): void {
  h.ledger.create({
    messageId: b.messageId,
    outcome: { kind: "success", receipt: makeReceipt({ messageId: b.messageId, issuingNodeId: PEER_B }), nextHopNodeId: PEER_B },
    ops,
  });
}

function storeHopReceipt(b: Bundle, issuer = PEER_B): void {
  const r = h.real.appendDeliveryReceipt(makeReceipt({ messageId: b.messageId, issuingNodeId: issuer }));
  if (!r.ok) throw new Error("store receipt failed");
}

describe("constants", () => {
  it("Max_Settlement_Passes is the constant 3", () => {
    expect(MAX_SETTLEMENT_PASSES).toBe(3);
  });
});

describe("pass counting and failure logging (creating pass counts as pass 1)", () => {
  /** Error-level "still failing" fields logged during one pass. */
  async function onePass(): Promise<Record<string, unknown>[]> {
    const start = h.logger.records.length;
    await h.loop.runPass();
    return h.logger.records
      .slice(start)
      .filter((r) => r.level === "error" && r.message === STILL_FAILING)
      .map((r) => r.fields);
  }

  it("a failed immediate attempt in the creating pass gives unsettledPasses 1 and exactly one error log", async () => {
    const a = h.enqueue();
    h.fs.fail("appendDeliveryReceipt", { always: true });

    const logged = await onePass();

    expect(h.ledger.get(a.messageId)?.unsettledPasses).toBe(1);
    expect(logged).toEqual([{ messageId: a.messageId, unsettledPasses: 1, protected: false }]);
  });

  it("an entry settled in its creating pass has no count and no error log", async () => {
    const a = h.enqueue();

    const logged = await onePass();

    expect(logged).toEqual([]);
    expect(h.ledger.has(a.messageId)).toBe(false);
    expect(h.row(a).state).toBe("done");
  });

  it("passes 1 and 2 log an error each and never reach the guard; pass 3 recovers after the retry and before listPendingOutgoing", async () => {
    const a = h.enqueue();
    h.fs.fail("appendDeliveryReceipt", { always: true });

    const p1 = await onePass();
    const mark2 = h.fs.methodOrder().length;
    const p2 = await onePass();
    const order2 = h.fs.methodOrder().slice(mark2);

    expect(p1.map((f) => f["unsettledPasses"])).toEqual([1]);
    expect(p2.map((f) => f["unsettledPasses"])).toEqual([2]);
    expect(h.fs.callCount("recoverInFlight")).toBe(0);
    expect(h.fs.callCount("getDeliveryReceipts")).toBe(0);
    expect(order2).toEqual(["appendDeliveryReceipt", "listOutgoing", "listPendingOutgoing"]);

    const mark3 = h.fs.methodOrder().length;
    const p3 = await onePass();
    const order3 = h.fs.methodOrder().slice(mark3);

    expect(p3[0]).toEqual({ messageId: a.messageId, unsettledPasses: 3, protected: false });
    expect(order3.indexOf("appendDeliveryReceipt")).toBe(0);
    expect(order3.indexOf("recoverInFlight")).toBeGreaterThan(order3.indexOf("appendDeliveryReceipt"));
    expect(order3.indexOf("recoverInFlight")).toBeLessThan(order3.indexOf("listPendingOutgoing"));
    expect(h.fs.callCount("recoverInFlight")).toBe(1);
  });

  it("counts and logs exactly once per pass per entry, including an entry created in step 3 of the same pass", async () => {
    const a = h.enqueue();
    h.fs.fail("appendDeliveryReceipt", { always: true });
    await h.loop.runPass(); // a: created and failed in pass 1 (count 1)
    const b = h.enqueue();

    const p2 = await onePass(); // a: step 1 retry (2); b: created in step 3, not retried again in this pass (1)

    expect(p2).toEqual([
      { messageId: a.messageId, unsettledPasses: 2, protected: false },
      { messageId: b.messageId, unsettledPasses: 1, protected: false },
    ]);
    expect(h.ledger.get(a.messageId)?.unsettledPasses).toBe(2);
    expect(h.ledger.get(b.messageId)?.unsettledPasses).toBe(1);
    expect(h.fs.callCount("appendDeliveryReceipt")).toBe(3); // a: 2 calls, b: 1 call
  });

  it("of two entries created in one pass only the one that stays unsettled counts and logs", async () => {
    const a = h.enqueue();
    const b = h.enqueue();
    h.fs.failNth("appendDeliveryReceipt", 1); // entry a

    const logged = await onePass();

    expect(logged).toEqual([{ messageId: a.messageId, unsettledPasses: 1, protected: false }]);
    expect(h.ledger.has(b.messageId)).toBe(false);
    expect(h.row(b).state).toBe("done");
  });

  it("a failure entry whose state update keeps failing follows the same counting and is recovered in pass 3", async () => {
    const a = h.enqueue();
    h.setTransport(() => ({ ok: false, kind: "permanent", reason: "http_404" }));
    h.fs.fail("updateOutgoingState", { calls: Array.from({ length: 30 }, (_, i) => i + 2) }); // call 1 is the in_flight mark

    const p1 = await onePass();
    const p2 = await onePass();
    expect(h.fs.callCount("recoverInFlight")).toBe(0);
    const p3 = await onePass();

    expect([...p1, ...p2, ...p3]).toEqual(
      [1, 2, 3].map((n) => ({ messageId: a.messageId, unsettledPasses: n, protected: false })),
    );
    expect(h.fs.callCount("recoverInFlight")).toBe(1);
    expect(notices(RETIRED)).toHaveLength(1);
    expect(h.callsFor(a)).toHaveLength(1); // the in_flight mark of the resend keeps failing, so no second send
  });

  it("error logs carry only messageId, unsettledPasses and protected, never the payload or an exception message", async () => {
    const a = h.enqueue();
    const throwing = new Proxy(h.fs.storage, {
      get(target, prop, receiver): unknown {
        if (prop === "appendDeliveryReceipt") {
          return () => {
            throw new Error(`leak ${SECRET_PAYLOAD}`);
          };
        }
        return Reflect.get(target, prop, receiver);
      },
    });
    const loop = new SenderLoop({
      storage: throwing,
      neighbors: createNeighborRegistry([{ nodeId: PEER_B, url: "http://neighbor-02.invalid" }]),
      ledger: h.ledger,
      transport: (bundle, _url, neighborNodeId) => Promise.resolve(okFrom({ bundle, url: "", neighborNodeId })),
      clock: h.clock.now,
      config: DEFAULT_SENDER_CONFIG,
      log: h.logger,
    });

    await loop.runPass();
    await loop.runPass();

    const errors = notices(STILL_FAILING);
    expect(errors.map((r) => r.fields)).toEqual([
      { messageId: a.messageId, unsettledPasses: 1, protected: false },
      { messageId: a.messageId, unsettledPasses: 2, protected: false },
    ]);
    expect(h.logger.contains(SECRET_PAYLOAD)).toBe(false);
  });
});

describe("protected entries (receipt persisted)", () => {
  it.each(["appendForwardingHistory", "updateOutgoingState"] as const)(
    "%s failing for many passes: no recovery, never retired, never resent, error log on every failed pass from the first, done on first success",
    async (method) => {
      const a = h.enqueue();
      if (method === "appendForwardingHistory") h.fs.fail(method, { always: true });
      else h.fs.fail(method, { calls: Array.from({ length: 30 }, (_, i) => i + 2) }); // call 1 is the in_flight mark

      await passes(1); // the creating pass counts as the first failed pass
      expect(notices(STILL_FAILING).map((r) => r.fields)).toEqual([
        { messageId: a.messageId, unsettledPasses: 1, protected: true },
      ]);
      await passes(7); // passes 2 to 8

      const errors = notices(STILL_FAILING);
      expect(errors.map((r) => r.level)).toEqual(Array(8).fill("error"));
      expect(errors.map((r) => r.fields)).toEqual(
        [1, 2, 3, 4, 5, 6, 7, 8].map((n) => ({ messageId: a.messageId, unsettledPasses: n, protected: true })),
      );
      expect(h.ledger.isProtected(a.messageId)).toBe(true);
      expect(h.fs.callCount("recoverInFlight")).toBe(0);
      expect(h.callsFor(a)).toHaveLength(1);
      expect(h.row(a)).toMatchObject({ state: "in_flight", attemptCount: 0 });
      expect(h.receipts(a)).toHaveLength(1);
      expect(notices(RETIRED)).toEqual([]);

      h.fs.clearRules();
      await h.loop.runPass();

      expect(h.row(a).state).toBe("done");
      expect(h.ledger.entries()).toEqual([]);
      expect(h.callsFor(a)).toHaveLength(1);
      expect(h.fs.callCount("recoverInFlight")).toBe(0);
      expect(h.history(a)).toHaveLength(1);
      expect(h.logger.contains(SECRET_PAYLOAD)).toBe(false);
    },
  );

  it("is retained, not retired and not recovered when listOutgoing and recoverInFlight keep failing and getDeliveryReceipts fails", async () => {
    const a = h.enqueue();
    h.fs.fail("appendForwardingHistory", { always: true });
    h.fs.fail("listOutgoing", { always: true });
    h.fs.fail("recoverInFlight", { always: true });
    h.fs.fail("getDeliveryReceipts", { always: true });

    await passes(7);

    expect(h.fs.callCount("recoverInFlight")).toBe(0);
    expect(h.ledger.isProtected(a.messageId)).toBe(true);
    expect(h.callsFor(a)).toHaveLength(1);
    expect(h.row(a).state).toBe("in_flight");

    h.fs.clearRules();
    await h.loop.runPass();
    expect(h.row(a).state).toBe("done");
    expect(h.callsFor(a)).toHaveLength(1);
  });

  it("never retires a protected entry even when its row already shows the final state; Settlement completes it", async () => {
    const a = h.enqueue();
    seedInFlight(a);
    storeHopReceipt(a);
    h.real.appendForwardingHistory({ messageId: a.messageId, forwardedToNodeId: PEER_B, forwardTime: 5 });
    h.real.updateOutgoingState(a.messageId, { state: "done" }); // took effect although the call reported an error
    successEntry(a, { receiptPersistence: "completed", historyPersistence: "completed", stateUpdate: "pending" });
    h.fs.fail("updateOutgoingState", { always: true });

    await passes(2);

    expect(h.ledger.has(a.messageId)).toBe(true);
    expect(notices(RETIRED)).toEqual([]);
    expect(h.fs.callCount("recoverInFlight")).toBe(0);

    h.fs.clearRules();
    await h.loop.runPass();
    expect(h.ledger.entries()).toEqual([]);
    expect(h.row(a).state).toBe("done");
    expect(h.calls).toHaveLength(0);
  });
});

describe("unprotected entries reaching Max_Settlement_Passes", () => {
  it("sends nothing while unsettled, then recovers through the guard in pass 3 in the documented call order, retires and resends", async () => {
    const a = h.enqueue();
    h.fs.fail("appendDeliveryReceipt", { calls: [1, 2, 3] });

    await passes(1);
    expect(h.fs.methodOrder()).not.toContain("listOutgoing"); // empty ledger when step 2 ran
    const pass2Start = h.fs.methodOrder().length;
    await passes(1);
    expect(h.fs.methodOrder().slice(pass2Start)).toEqual([
      "appendDeliveryReceipt", // step 1: Settlement retry (fails, count 2)
      "listOutgoing", // step 2: row check only, count 2 < 3: no probe, no guard scan, no reset
      "listPendingOutgoing", // step 3
    ]);
    expect(h.fs.callCount("recoverInFlight")).toBe(0);
    expect(h.callsFor(a)).toHaveLength(1);
    expect(h.row(a).state).toBe("in_flight");
    expect(h.ledger.isUnsettled(a.messageId)).toBe(true);
    expect(h.ledger.isProtected(a.messageId)).toBe(false);
    expect(notices(STILL_FAILING).map((r) => r.fields)).toEqual([
      { messageId: a.messageId, unsettledPasses: 1, protected: false },
      { messageId: a.messageId, unsettledPasses: 2, protected: false },
    ]);

    const mark = h.fs.methodOrder().length;
    let sendAt = -1;
    h.setTransport((call) => {
      sendAt = h.fs.methodOrder().length;
      return okFrom(call);
    });
    await h.loop.runPass();

    const order = h.fs.methodOrder().slice(mark);
    expect(order.slice(0, 7)).toEqual([
      "appendDeliveryReceipt", // step 1: Settlement retry (fails)
      "listOutgoing", // step 2: row check
      "getDeliveryReceipts", // step 2: Receipt_Probe (clean)
      "listOutgoing", // guard: scan
      "recoverInFlight", // guard: the single reset
      "listOutgoing", // step 2: confirmation
      "listPendingOutgoing", // step 3
    ]);
    expect(sendAt - mark).toBeGreaterThan(order.indexOf("listPendingOutgoing"));
    expect(h.fs.callCount("recoverInFlight")).toBe(1);
    expect(notices(RETIRED).map((r) => r.fields)).toEqual([{ messageId: a.messageId, reason: "row_pending_after_recovery" }]);
    expect(h.callsFor(a)).toHaveLength(2);
    expect(h.row(a)).toMatchObject({ state: "done", attemptCount: 0 });
    expect(h.receipts(a)).toHaveLength(1);
    expect(h.history(a)).toHaveLength(1);
    expect(h.ledger.entries()).toEqual([]);
    expect(notices(STILL_FAILING).map((r) => r.fields["unsettledPasses"])).toEqual([1, 2, 3]); // pass 3 logs too
    expect(h.logger.contains(SECRET_PAYLOAD)).toBe(false);
  });

  it("retains the entry and resends nothing when the confirming listOutgoing fails; attemptCount and nextAttemptAt are untouched; Settlement then finishes the row", async () => {
    const a = h.enqueue();
    h.real.updateOutgoingState(a.messageId, { attemptCount: 2 });
    const before = h.row(a);
    h.fs.fail("appendDeliveryReceipt", { calls: [1, 2, 3] });
    h.fs.fail("listOutgoing", { calls: [4] }); // pass 2 row check, then pass 3: row check, guard scan, confirmation

    await passes(3);

    expect(h.fs.callCount("recoverInFlight")).toBe(1);
    expect(h.row(a)).toEqual({ ...before, state: "pending" });
    expect(h.ledger.isUnsettled(a.messageId)).toBe(true);
    expect(h.callsFor(a)).toHaveLength(1);
    expect(notices(RETIRED)).toEqual([]);
    expect(h.logger.at("warn").some((r) => r.message === "safe recovery: listOutgoing after recovery failed" && r.fields["kind"] === "io")).toBe(true);

    await h.loop.runPass(); // pass 4: step 1 persists the receipt, history and done; the ledger guard skipped the pending row

    expect(h.callsFor(a)).toHaveLength(1);
    expect(h.row(a)).toMatchObject({ state: "done", attemptCount: 2 });
    expect(h.ledger.entries()).toEqual([]);
  });

  it("retains every entry, logs the kind and sends nothing when recoverInFlight fails, then recovers on the next pass", async () => {
    const a = h.enqueue();
    h.fs.fail("appendDeliveryReceipt", { calls: [1, 2, 3, 4] });
    h.fs.fail("recoverInFlight", { calls: [1] });

    await passes(3);

    expect(h.fs.callCount("recoverInFlight")).toBe(1);
    expect(h.callsFor(a)).toHaveLength(1);
    expect(h.row(a).state).toBe("in_flight");
    expect(h.ledger.isUnsettled(a.messageId)).toBe(true);
    expect(notices(NOT_RUN).map((r) => r.fields)).toEqual([{ step: "safe_recovery", reason: "recover_error", kind: "io" }]);

    await h.loop.runPass();

    expect(h.fs.callCount("recoverInFlight")).toBe(2);
    expect(h.callsFor(a)).toHaveLength(2);
    expect(h.row(a).state).toBe("done");
  });

  it("retains every entry and calls no recoverInFlight while listOutgoing keeps failing, logging the kind each pass", async () => {
    const a = h.enqueue();
    h.fs.fail("appendDeliveryReceipt", { always: true });
    h.fs.fail("listOutgoing", { always: true });

    await passes(6);

    expect(h.fs.callCount("recoverInFlight")).toBe(0);
    expect(h.callsFor(a)).toHaveLength(1);
    expect(h.row(a).state).toBe("in_flight");
    const warns = h.logger.records.filter((r) => r.message === "safe recovery: listOutgoing failed");
    expect(warns).toHaveLength(5); // passes 2 to 6
    expect(warns.every((r) => r.fields["kind"] === "io")).toBe(true);

    h.fs.clearRules();
    await h.loop.runPass();
    expect(h.row(a).state).toBe("done");
    expect(h.callsFor(a)).toHaveLength(1);
  });

  it("retains every entry when the row is missing from listOutgoing", async () => {
    const a = h.enqueue();
    h.fs.fail("appendDeliveryReceipt", { always: true });
    h.fs.override("listOutgoing", { calls: [2], result: { ok: true, value: [] } }); // pass 3 row check

    await passes(3);

    expect(h.fs.callCount("recoverInFlight")).toBe(0);
    expect(h.ledger.isUnsettled(a.messageId)).toBe(true);
    expect(h.callsFor(a)).toHaveLength(1);
    expect(h.logger.at("warn").some((r) => r.message === "safe recovery: outgoing row missing" && r.fields["messageId"] === a.messageId)).toBe(true);
  });

  it("retires a permanent-failure entry whose state update keeps failing only after recovery reset the row; the Bundle is sent again", async () => {
    const a = h.enqueue();
    h.setTransport(() => ({ ok: false, kind: "permanent", reason: "http_404" }));
    h.fs.fail("updateOutgoingState", { calls: [2, 3, 4] }); // call 1 is the in_flight mark

    await passes(2);
    expect(h.fs.callCount("recoverInFlight")).toBe(0);
    expect(h.callsFor(a)).toHaveLength(1);

    await h.loop.runPass(); // pass 3: recovery, retirement, second send, new failure entry settled

    expect(h.fs.callCount("recoverInFlight")).toBe(1);
    expect(h.callsFor(a)).toHaveLength(2);
    expect(h.row(a)).toMatchObject({ state: "failed", attemptCount: 1 }); // the first classification was lost with the entry
    expect(notices(RETIRED)).toHaveLength(1);
  });

  it("retires an entry at once, without recovery, when listOutgoing shows its intended final state", async () => {
    const a = h.enqueue();
    seedInFlight(a);
    h.real.updateOutgoingState(a.messageId, { state: "failed", attemptCount: 1 }); // took effect although the call reported an error
    h.ledger.create({
      messageId: a.messageId,
      outcome: { kind: "failure", patch: { state: "failed", attemptCount: 1 } },
      ops: { stateUpdate: "pending" },
    });
    h.fs.fail("updateOutgoingState", { always: true });

    await h.loop.runPass();

    expect(h.ledger.entries()).toEqual([]);
    expect(notices(RETIRED).map((r) => r.fields)).toEqual([{ messageId: a.messageId, reason: "intended_final_state" }]);
    expect(h.fs.callCount("recoverInFlight")).toBe(0);
    expect(h.calls).toHaveLength(0);
    expect(h.row(a)).toMatchObject({ state: "failed", attemptCount: 1 });
  });
});

describe("Receipt_Probe", () => {
  it("a probe error retains the entry, calls no recoverInFlight and sends nothing", async () => {
    const a = h.enqueue();
    h.fs.fail("appendDeliveryReceipt", { always: true });
    h.fs.fail("getDeliveryReceipts", { always: true });

    await passes(6);

    expect(h.fs.callCount("recoverInFlight")).toBe(0);
    expect(h.callsFor(a)).toHaveLength(1);
    expect(h.row(a).state).toBe("in_flight");
    expect(h.ledger.isUnsettled(a.messageId)).toBe(true);
    expect(h.logger.at("warn").filter((r) => r.message.startsWith("receipt probe failed"))).toHaveLength(4); // passes 3 to 6
    expect(h.fs.callCount("getDeliveryReceipts")).toBe(4);
  });

  it("a stored hop receipt from the next hop blocks recovery; the receipt write that took effect becomes completed on the next retry", async () => {
    const a = h.enqueue();
    h.fs.fail("appendDeliveryReceipt", { always: true });
    await passes(1);
    storeHopReceipt(a); // the failed call had in fact written it

    await passes(5);

    expect(h.fs.callCount("recoverInFlight")).toBe(0);
    expect(h.callsFor(a)).toHaveLength(1);
    expect(h.row(a).state).toBe("in_flight");
    expect(h.logger.at("warn").some((r) => r.message.startsWith("receipt probe found a stored hop receipt"))).toBe(true);

    h.fs.clearRules();
    await h.loop.runPass();

    expect(h.row(a).state).toBe("done");
    expect(h.receipts(a)).toHaveLength(1);
    expect(h.history(a)).toHaveLength(1);
    expect(h.callsFor(a)).toHaveLength(1);
    expect(h.fs.callCount("recoverInFlight")).toBe(0);
  });

  it.each([
    ["issued by another node", (b: Bundle) => storeHopReceipt(b, PEER_C)],
    [
      "of type destination",
      (b: Bundle) => {
        h.real.appendDeliveryReceipt(makeReceipt({ messageId: b.messageId, issuingNodeId: PEER_B, receiptType: "destination" }));
      },
    ],
    [
      "for a different messageId",
      (_b: Bundle) => {
        h.fs.override("getDeliveryReceipts", {
          calls: [1],
          result: { ok: true, value: [makeReceipt({ messageId: fakeMessageId(999_001), issuingNodeId: PEER_B })] },
        });
      },
    ],
    [
      "failing validation",
      (b: Bundle) => {
        h.fs.override("getDeliveryReceipts", { calls: [1], result: { ok: true, value: [{ messageId: b.messageId, receiptType: "hop" }] } });
      },
    ],
  ] as const)("a stored receipt %s does not protect the entry: recovery runs and the Bundle is resent", async (_name, setup) => {
    const a = h.enqueue();
    setup(a);
    h.fs.fail("appendDeliveryReceipt", { calls: [1, 2, 3] });

    await passes(3);

    expect(h.fs.callCount("recoverInFlight")).toBe(1);
    expect(h.callsFor(a)).toHaveLength(2);
    expect(h.row(a).state).toBe("done");
  });

  it("also probes an entry that has not reached the pass gate, because the reset covers every in_flight row", async () => {
    const y = h.enqueue();
    seedInFlight(y);
    h.ledger.create({
      messageId: y.messageId,
      outcome: { kind: "failure", patch: { state: "pending", attemptCount: 1, nextAttemptAt: h.clock.now() + 99_000 } },
      ops: { stateUpdate: "pending" },
    });
    h.fs.fail("updateOutgoingState", { always: true });
    h.fs.fail("appendDeliveryReceipt", { always: true });
    await passes(2); // y has counted 2 passes

    const x = h.enqueue();
    seedInFlight(x);
    storeHopReceipt(x); // the receipt write that reported an error had taken effect
    successEntry(x);
    await h.loop.runPass(); // y reaches 3, x counts 1

    expect(h.ledger.get(y.messageId)?.unsettledPasses).toBe(3);
    expect(h.ledger.get(x.messageId)?.unsettledPasses).toBe(1);
    expect(h.fs.callCount("recoverInFlight")).toBe(0);
    expect(h.row(x).state).toBe("in_flight");
    expect(h.row(y).state).toBe("in_flight");
  });
});

describe("one protected and one unprotected entry stuck", () => {
  it("calls no recoverInFlight until the protected entry settles, then recovers and resends only the unprotected row", async () => {
    const a = h.enqueue(); // unprotected: receipt write failing
    const b = h.enqueue(); // protected: history write failing
    seedInFlight(a);
    seedInFlight(b);
    storeHopReceipt(b);
    successEntry(a);
    successEntry(b, { receiptPersistence: "completed", historyPersistence: "pending", stateUpdate: "pending" });
    h.fs.fail("appendDeliveryReceipt", { always: true });
    h.fs.fail("appendForwardingHistory", { always: true });

    await passes(6);

    expect(h.fs.callCount("recoverInFlight")).toBe(0);
    expect(h.calls).toHaveLength(0);
    expect(h.row(a).state).toBe("in_flight");
    expect(h.row(b).state).toBe("in_flight");
    expect(h.ledger.get(a.messageId)?.unsettledPasses).toBeGreaterThanOrEqual(MAX_SETTLEMENT_PASSES);

    h.fs.clearRules();
    h.fs.fail("appendDeliveryReceipt", { always: true }); // a stays stuck, b can settle
    await h.loop.runPass();

    expect(h.row(b).state).toBe("done");
    expect(h.callsFor(b)).toHaveLength(0);
    expect(h.fs.callCount("recoverInFlight")).toBe(1);
    expect(h.callsFor(a)).toHaveLength(1);
    expect(h.history(b)).toHaveLength(1);
  });
});

describe("Recovery_Deferred (step 2b)", () => {
  function startupLike(): { p: Bundle; u: Bundle } {
    const p = h.enqueue();
    const u = h.enqueue();
    seedInFlight(p);
    seedInFlight(u);
    storeHopReceipt(p);
    const scan = reconstructProtectedEntries(h.fs.storage, h.ledger, h.clock.now, h.logger);
    if (!scan.ok) throw new Error("scan failed");
    h.loop.markRecoveryDeferred();
    h.fs.resetCounts();
    return { p, u };
  }

  it("with a stuck protected entry sends nothing and resets nothing; after Settlement the same pass recovers the unprotected row and sends it once", async () => {
    const { p, u } = startupLike();
    h.fs.fail("appendForwardingHistory", { always: true });

    await passes(3);

    expect(h.calls).toHaveLength(0);
    expect(h.fs.callCount("recoverInFlight")).toBe(0);
    expect(h.row(p).state).toBe("in_flight");
    expect(h.row(u).state).toBe("in_flight");
    expect(h.loop.isRecoveryDeferred()).toBe(true);

    h.fs.clearRules();
    const mark = h.fs.methodOrder().length;
    await h.loop.runPass();

    expect(h.fs.methodOrder().slice(mark, mark + 6)).toEqual([
      "appendForwardingHistory",
      "updateOutgoingState",
      "listOutgoing",
      "getDeliveryReceipts",
      "recoverInFlight",
      "listPendingOutgoing",
    ]);
    expect(h.row(p).state).toBe("done");
    expect(h.callsFor(p)).toHaveLength(0);
    expect(h.callsFor(u)).toHaveLength(1);
    expect(h.row(u).state).toBe("done");
    expect(h.fs.callCount("recoverInFlight")).toBe(1);
    expect(h.loop.isRecoveryDeferred()).toBe(false);
    expect(h.ledger.entries()).toEqual([]);
    expect(h.history(p)).toHaveLength(1);
    expect(h.logger.contains(SECRET_PAYLOAD)).toBe(false);
  });

  it.each([
    ["scan_error", () => h.fs.fail("listOutgoing", { calls: [1] }), "io"],
    ["recover_error", () => h.fs.fail("recoverInFlight", { calls: [1] }), "io"],
  ] as const)("keeps the flag and sends no in_flight row when the guard reports %s; clears only after it runs", async (reason, arm, kind) => {
    const u = h.enqueue();
    seedInFlight(u);
    h.loop.markRecoveryDeferred();
    arm();

    await h.loop.runPass();

    expect(h.loop.isRecoveryDeferred()).toBe(true);
    expect(h.row(u).state).toBe("in_flight");
    expect(h.calls).toHaveLength(0);
    expect(notices(NOT_RUN).map((r) => r.fields)).toEqual([{ step: "deferred_recovery", reason, kind }]);

    await h.loop.runPass();

    expect(h.loop.isRecoveryDeferred()).toBe(false);
    expect(h.callsFor(u)).toHaveLength(1);
    expect(h.row(u).state).toBe("done");
  });

  it("keeps the flag with protected_entries when the guard scan finds a stored receipt for an in_flight row; that row settles next pass and the other is then recovered", async () => {
    const v = h.enqueue();
    const u = h.enqueue();
    seedInFlight(v);
    seedInFlight(u);
    storeHopReceipt(v); // no ledger entry: startup did not reconstruct it
    h.loop.markRecoveryDeferred();

    await h.loop.runPass();

    expect(notices(NOT_RUN).map((r) => r.fields["reason"])).toEqual(["protected_entries"]);
    expect(h.loop.isRecoveryDeferred()).toBe(true);
    expect(h.fs.callCount("recoverInFlight")).toBe(0);
    expect(h.calls).toHaveLength(0);
    expect(h.ledger.isProtected(v.messageId)).toBe(true);

    await h.loop.runPass();

    expect(h.row(v).state).toBe("done");
    expect(h.callsFor(v)).toHaveLength(0);
    expect(h.loop.isRecoveryDeferred()).toBe(false);
    expect(h.callsFor(u)).toHaveLength(1);
    expect(h.fs.callCount("recoverInFlight")).toBe(1);
  });

  it("is not attempted while any entry is unsettled, even an unprotected one that has not reached the gate", async () => {
    const a = h.enqueue();
    seedInFlight(a);
    successEntry(a);
    h.fs.fail("appendDeliveryReceipt", { always: true });
    h.loop.markRecoveryDeferred();

    await passes(2);

    expect(h.fs.callCount("recoverInFlight")).toBe(0);
    expect(h.loop.isRecoveryDeferred()).toBe(true);
    expect(notices(NOT_RUN)).toEqual([]);
  });

  it("a successful guarded recovery from step 2 also clears the flag", async () => {
    const a = h.enqueue();
    h.fs.fail("appendDeliveryReceipt", { calls: [1, 2, 3, 4] });
    await passes(1);
    h.loop.markRecoveryDeferred();

    await passes(3);

    expect(h.fs.callCount("recoverInFlight")).toBe(1);
    expect(h.loop.isRecoveryDeferred()).toBe(false);
    expect(h.row(a).state).toBe("done");
  });
});

describe("sender-active guard", () => {
  it("step 2: with isActive() true the guard makes no storage call, nothing is retired or sent and the flag is kept", async () => {
    const a = h.enqueue();
    h.fs.fail("appendDeliveryReceipt", { calls: [1, 2, 3, 4, 5] });
    await passes(1); // creates the unsettled entry
    h.loop.markRecoveryDeferred();
    await passes(1); // pass 2: count 2, not yet eligible
    const listOutgoingBefore = h.fs.callCount("listOutgoing");
    const spy = vi.spyOn(h.loop, "isActive").mockReturnValue(true);
    const mark = h.fs.methodOrder().length;

    await h.loop.runPass();

    const order = h.fs.methodOrder().slice(mark);
    expect(order).not.toContain("recoverInFlight");
    expect(h.fs.callCount("listOutgoing")).toBe(listOutgoingBefore + 1); // only the loop's own row check
    expect(order.filter((m) => m === "getDeliveryReceipts")).toHaveLength(1); // the loop's own probe, not the guard
    expect(notices(NOT_RUN).map((r) => r.fields)).toEqual([{ step: "safe_recovery", reason: "sender_active" }]);
    expect(h.ledger.isUnsettled(a.messageId)).toBe(true);
    expect(h.callsFor(a)).toHaveLength(1);
    expect(h.row(a).state).toBe("in_flight");
    expect(h.loop.isRecoveryDeferred()).toBe(true);
    expect(notices(RETIRED)).toEqual([]);
    expect(spy).toHaveBeenCalled();

    spy.mockRestore();
    await h.loop.runPass();
    expect(h.fs.callCount("recoverInFlight")).toBe(1);
    expect(h.loop.isRecoveryDeferred()).toBe(false);
  });

  it("step 2b: with isActive() true the whole pass makes no storage call except listPendingOutgoing and the row stays in_flight", async () => {
    const u = h.enqueue();
    seedInFlight(u);
    h.loop.markRecoveryDeferred();
    vi.spyOn(h.loop, "isActive").mockReturnValue(true);
    h.fs.resetCounts();

    await h.loop.runPass();

    expect(h.fs.methodOrder()).toEqual(["listPendingOutgoing"]);
    expect(notices(NOT_RUN).map((r) => r.fields)).toEqual([{ step: "deferred_recovery", reason: "sender_active" }]);
    expect(h.loop.isRecoveryDeferred()).toBe(true);
    expect(h.row(u).state).toBe("in_flight");
    expect(h.calls).toHaveLength(0);
  });

  it("is false while step 2 and step 2b run: the loop does not hold an operation across its own pass", async () => {
    const u = h.enqueue();
    seedInFlight(u);
    h.loop.markRecoveryDeferred();
    const seen: boolean[] = [];
    const original = h.real.recoverInFlight.bind(h.real);
    vi.spyOn(h.real, "recoverInFlight").mockImplementation(() => {
      seen.push(h.loop.isActive());
      return original();
    });

    await h.loop.runPass();

    expect(seen).toEqual([false]);
    expect(h.row(u).state).toBe("done");
  });
});

describe("safeRecoveryStep finalize flag (used by task 10.6)", () => {
  const finalize = (flag: boolean): void => h.loop["safeRecoveryStep"](flag);

  it("with an empty ledger a running pass makes no storage call, finalize restores a leftover in_flight row and clears the flag", () => {
    const u = h.enqueue();
    seedInFlight(u);
    h.loop.markRecoveryDeferred();
    h.fs.resetCounts();

    finalize(false);
    expect(h.fs.methodOrder()).toEqual([]);

    finalize(true);
    expect(h.fs.callCount("recoverInFlight")).toBe(1);
    expect(h.row(u).state).toBe("pending");
    expect(h.loop.isRecoveryDeferred()).toBe(false);
  });

  it("lifts the pass gate for an unprotected entry", () => {
    const a = h.enqueue();
    seedInFlight(a);
    h.ledger.create({
      messageId: a.messageId,
      outcome: { kind: "failure", patch: { state: "pending", attemptCount: 1, nextAttemptAt: h.clock.now() + 5000 } },
      ops: { stateUpdate: "pending" },
    });

    finalize(false);
    expect(h.fs.callCount("recoverInFlight")).toBe(0);

    finalize(true);
    expect(h.fs.callCount("recoverInFlight")).toBe(1);
    expect(h.row(a).state).toBe("pending");
    expect(h.ledger.entries()).toEqual([]);
  });

  it("never calls recoverInFlight while a protected entry exists", () => {
    const a = h.enqueue();
    seedInFlight(a);
    storeHopReceipt(a);
    successEntry(a, { receiptPersistence: "completed", historyPersistence: "pending", stateUpdate: "pending" });

    finalize(true);

    expect(h.fs.callCount("recoverInFlight")).toBe(0);
    expect(h.row(a).state).toBe("in_flight");
    expect(h.ledger.isProtected(a.messageId)).toBe(true);
  });
});

describe("logging and exceptions", () => {
  it("absorbs an exception from a recovery read, logs only the error name and still runs step 3", async () => {
    const a = h.enqueue();
    h.fs.fail("appendDeliveryReceipt", { calls: [1, 2] }); // pass 1 and the retry in the next pass fail; later calls succeed
    await passes(1);
    const b = h.enqueue();
    const throwing = new Proxy(h.fs.storage, {
      get(target, prop, receiver): unknown {
        if (prop === "listOutgoing") {
          return () => {
            throw new Error(`leak ${SECRET_PAYLOAD}`);
          };
        }
        return Reflect.get(target, prop, receiver);
      },
    });
    const loop = new SenderLoop({
      storage: throwing,
      neighbors: createNeighborRegistry([{ nodeId: PEER_B, url: "http://neighbor-02.invalid" }]),
      ledger: h.ledger,
      transport: (bundle, _url, neighborNodeId) => Promise.resolve(okFrom({ bundle, url: "", neighborNodeId })),
      clock: h.clock.now,
      config: DEFAULT_SENDER_CONFIG,
      log: h.logger,
    });

    await expect(loop.runPass()).resolves.toBeUndefined();

    expect(h.logger.at("error").some((r) => r.message === "safe recovery step threw" && r.fields["errorName"] === "Error")).toBe(true);
    expect(h.logger.contains(SECRET_PAYLOAD)).toBe(false);
    expect(h.row(b).state).toBe("done");
    expect(h.ledger.isUnsettled(a.messageId)).toBe(true);
    expect(h.fs.callCount("recoverInFlight")).toBe(0);
  });

  it("recoverInFlight is reached only through the guard: always right after the guard's scan and never while the predicate is true", async () => {
    const a = h.enqueue();
    h.fs.fail("appendDeliveryReceipt", { calls: [1, 2, 3] });

    await passes(3);

    const order = h.fs.methodOrder();
    const at = order.indexOf("recoverInFlight");
    expect(at).toBeGreaterThan(0);
    expect(order[at - 1]).toBe("listOutgoing");
    expect(order.filter((m) => m === "recoverInFlight")).toHaveLength(1);
    expect(h.row(a).state).toBe("done");
  });
});

// ---------------------------------------------------------------------------------------------
// Task 10.5 coverage-audit additions

describe("Receipt_Probe and ambiguous receipt persistence (additional)", () => {
  it.each([
    [
      "returns a storage error",
      () => h.fs.fail("getDeliveryReceipts", { calls: [1] }),
      "receipt probe failed; entry treated as protected for this pass",
      "warn",
      { kind: "io" },
    ],
    [
      "throws",
      () => h.fs.override("getDeliveryReceipts", { calls: [1], result: undefined }),
      "receipt probe threw; entry treated as protected for this pass",
      "error",
      { errorName: "TypeError" },
    ],
  ] as const)(
    "a probe that %s retains the entry, logs it and sends nothing; the next clean probe lets recovery run and the Bundle is resent",
    async (_name, arm, message, level, extra) => {
      const a = h.enqueue();
      h.fs.fail("appendDeliveryReceipt", { calls: [1, 2, 3, 4] });
      arm();

      await passes(3); // the probe runs for the first time in pass 3

      expect(h.logger.at(level).filter((r) => r.message === message).map((r) => r.fields)).toEqual([
        { messageId: a.messageId, ...extra },
      ]);
      expect(h.fs.callCount("recoverInFlight")).toBe(0);
      expect(h.callsFor(a)).toHaveLength(1);
      expect(h.row(a).state).toBe("in_flight");
      expect(h.ledger.isUnsettled(a.messageId)).toBe(true);
      expect(notices(RETIRED)).toEqual([]);

      await h.loop.runPass(); // pass 4: clean probe

      expect(h.fs.callCount("recoverInFlight")).toBe(1);
      expect(h.callsFor(a)).toHaveLength(2);
      expect(h.row(a).state).toBe("done");
      expect(h.ledger.entries()).toEqual([]);
    },
  );

  it("a receipt write that failed but took effect becomes completed on the next retry, which makes the entry protected: no recovery, no resend, error logs turn protected true", async () => {
    const a = h.enqueue();
    h.fs.fail("appendDeliveryReceipt", { calls: [1] });
    await passes(1);
    const stored = makeReceipt({ messageId: a.messageId, issuingNodeId: PEER_B });
    storeHopReceipt(a); // the failed call had in fact written it
    expect(h.ledger.isProtected(a.messageId)).toBe(false);
    h.fs.fail("appendForwardingHistory", { always: true });

    await passes(6); // pass 2: the receipt retry succeeds, history fails

    expect(h.ledger.get(a.messageId)?.ops).toEqual({
      receiptPersistence: "completed",
      historyPersistence: "pending",
      stateUpdate: "pending",
    });
    expect(h.ledger.isProtected(a.messageId)).toBe(true);
    expect(notices(STILL_FAILING).map((r) => r.fields)).toEqual([
      { messageId: a.messageId, unsettledPasses: 1, protected: false },
      ...[2, 3, 4, 5, 6, 7].map((n) => ({ messageId: a.messageId, unsettledPasses: n, protected: true })),
    ]);
    expect(h.fs.callCount("recoverInFlight")).toBe(0);
    expect(h.callsFor(a)).toHaveLength(1);
    expect(h.row(a).state).toBe("in_flight");
    expect(h.receipts(a)).toEqual([stored]);

    h.fs.clearRules();
    await h.loop.runPass();

    expect(h.row(a).state).toBe("done");
    expect(h.receipts(a)).toEqual([stored]);
    expect(h.history(a)).toHaveLength(1);
    expect(h.callsFor(a)).toHaveLength(1);
  });
});

describe("recovery scan and retirement details (additional)", () => {
  it.each([
    ["the guard's listOutgoing scan", false, () => h.fs.fail("listOutgoing", { calls: [3] })],
    ["a guard receipt scan of another in_flight row", true, () => h.fs.fail("getDeliveryReceipts", { calls: [2] })],
  ] as const)(
    "%s failing in pass 3 retains every entry, logs scan_error with the kind, resets nothing and sends nothing; the next pass recovers",
    async (_name, withStray, arm) => {
      const a = h.enqueue();
      h.fs.fail("appendDeliveryReceipt", { calls: [1, 2, 3, 4] });
      await passes(1);
      let stray: Bundle | undefined;
      if (withStray) {
        stray = h.enqueue();
        seedInFlight(stray); // an in_flight row without a ledger entry: the guard scan must read its receipts
      }
      await passes(1);
      arm();

      await h.loop.runPass();

      expect(h.fs.callCount("recoverInFlight")).toBe(0);
      expect(notices(NOT_RUN).map((r) => r.fields)).toEqual([{ step: "safe_recovery", reason: "scan_error", kind: "io" }]);
      expect(h.ledger.isUnsettled(a.messageId)).toBe(true);
      expect(h.row(a).state).toBe("in_flight");
      expect(h.callsFor(a)).toHaveLength(1);
      expect(notices(RETIRED)).toEqual([]);
      if (stray !== undefined) {
        expect(h.row(stray).state).toBe("in_flight");
        expect(h.callsFor(stray)).toHaveLength(0);
      }

      await h.loop.runPass();

      expect(h.fs.callCount("recoverInFlight")).toBe(1);
      expect(h.callsFor(a)).toHaveLength(2);
      expect(h.row(a).state).toBe("done");
      if (stray !== undefined) {
        expect(h.callsFor(stray)).toHaveLength(1);
        expect(h.row(stray).state).toBe("done");
      }
    },
  );

  it.each([
    ["still in_flight", (a: Bundle) => [{ ...h.row(a) }]],
    ["missing", (_a: Bundle) => []],
  ] as const)(
    "retains the entry and sends nothing when listOutgoing after a successful recoverInFlight shows the row %s; Settlement then finishes the row without a resend",
    async (_name, confirmation) => {
      const a = h.enqueue();
      h.fs.fail("appendDeliveryReceipt", { calls: [1, 2, 3] });
      await passes(2);
      // Pass 3 reads listOutgoing four times: row check, guard scan, then this confirmation (the fourth).
      h.fs.override("listOutgoing", { calls: [4], result: { ok: true, value: confirmation(a) } });

      await h.loop.runPass();

      expect(h.fs.callCount("recoverInFlight")).toBe(1);
      expect(h.fs.callCount("listOutgoing")).toBe(4);
      expect(h.row(a).state).toBe("pending"); // the real reset happened; only the confirmation disagrees
      expect(h.ledger.isUnsettled(a.messageId)).toBe(true);
      expect(notices(RETIRED)).toEqual([]);
      expect(h.callsFor(a)).toHaveLength(1); // the ledger guard keeps skipping the pending row

      await h.loop.runPass(); // pass 4: Settlement completes the entry

      expect(h.row(a).state).toBe("done");
      expect(h.callsFor(a)).toHaveLength(1);
      expect(h.receipts(a)).toHaveLength(1);
      expect(h.history(a)).toHaveLength(1);
      expect(h.fs.callCount("recoverInFlight")).toBe(1);
      expect(h.ledger.entries()).toEqual([]);
    },
  );

  it("step 2 reads protection from storage: a stored hop receipt of an in_flight row without a ledger entry blocks recoverInFlight; that row settles without a send and recovery follows", async () => {
    const a = h.enqueue();
    h.fs.fail("appendDeliveryReceipt", { calls: [1, 2, 3, 4] });
    await passes(1);
    const stray = h.enqueue();
    seedInFlight(stray);
    storeHopReceipt(stray); // no ledger entry: the ledger alone would not show that this row is protected
    await passes(1); // pass 2: a has counted 2, the guard is not reached

    await h.loop.runPass(); // pass 3: a is eligible, the guard's scan reconstructs stray as protected

    expect(notices(NOT_RUN).map((r) => r.fields)).toEqual([{ step: "safe_recovery", reason: "protected_entries" }]);
    expect(h.fs.callCount("recoverInFlight")).toBe(0);
    expect(h.ledger.isProtected(stray.messageId)).toBe(true);
    expect(h.ledger.isUnsettled(a.messageId)).toBe(true);
    expect(h.row(stray).state).toBe("in_flight");
    expect(h.row(a).state).toBe("in_flight");
    expect(h.callsFor(a)).toHaveLength(1);
    expect(h.callsFor(stray)).toHaveLength(0);
    expect(notices(RETIRED)).toEqual([]);

    await h.loop.runPass(); // pass 4: stray settles in step 1, then no protected entry remains and a is recovered

    expect(h.row(stray).state).toBe("done");
    expect(h.history(stray)).toHaveLength(1);
    expect(h.callsFor(stray)).toHaveLength(0);
    expect(h.fs.callCount("recoverInFlight")).toBe(1);
    expect(h.callsFor(a)).toHaveLength(2);
    expect(h.row(a).state).toBe("done");
    expect(h.ledger.entries()).toEqual([]);
  });

  it("retires an unprotected success entry at once, without a probe or recovery, when listOutgoing shows the row already done", async () => {
    const a = h.enqueue();
    seedInFlight(a);
    h.real.updateOutgoingState(a.messageId, { state: "done" }); // took effect although the entry never persisted its receipt
    successEntry(a);
    h.fs.fail("appendDeliveryReceipt", { always: true });

    await h.loop.runPass();

    expect(h.ledger.entries()).toEqual([]);
    expect(notices(RETIRED).map((r) => r.fields)).toEqual([{ messageId: a.messageId, reason: "intended_final_state" }]);
    expect(h.fs.callCount("recoverInFlight")).toBe(0);
    expect(h.fs.callCount("getDeliveryReceipts")).toBe(0); // the row is not in_flight, so no Receipt_Probe is needed
    expect(h.calls).toHaveLength(0);
    expect(h.row(a).state).toBe("done");
  });
});

describe("resend after Safe_Recovery against a real receiver (additional)", () => {
  function openReceiver(): Storage {
    const opened = openStorage({ path: h.dir.file("receiver.db"), localNodeId: PEER_B });
    if (!opened.ok) throw new Error(`openStorage failed: ${opened.error.kind}`);
    receiver = opened.value;
    return opened.value;
  }

  function incomingCount(rx: Storage): number {
    const listed = rx.listPendingIncoming();
    if (!listed.ok) throw new Error("listPendingIncoming failed");
    return listed.value.length;
  }

  function storedReceipts(rx: Storage, b: Bundle) {
    const stored = rx.getDeliveryReceipts(b.messageId);
    if (!stored.ok) throw new Error("getDeliveryReceipts failed");
    return stored.value;
  }

  it("unprotected success entry: the Bundle is resent only after recovery and the receiver answers duplicate true with the stored hop receipt and one row", async () => {
    const rx = openReceiver();
    const duplicates: boolean[] = [];
    h.setTransport((call) => {
      const outcome = handleIncomingBundle(rx, PEER_B, h.clock.now(), call.bundle);
      if (outcome.kind !== "accepted") throw new Error(`receiver rejected: ${outcome.code}`);
      duplicates.push(outcome.duplicate);
      return { ok: true, receipt: outcome.receipt, duplicate: outcome.duplicate };
    });
    const a = h.enqueue();
    h.fs.fail("appendDeliveryReceipt", { calls: [1, 2, 3] });

    await passes(2);

    expect(duplicates).toEqual([false]); // no second send while the entry is unsettled
    const [firstReceipt] = storedReceipts(rx, a);
    expect(firstReceipt).toBeDefined();
    expect(h.receipts(a)).toEqual([]); // the sender never persisted it
    expect(h.fs.callCount("recoverInFlight")).toBe(0);

    h.clock.advance(5000); // a freshly issued receipt would carry a later receiptTime
    await h.loop.runPass(); // pass 3: recovery, retirement, resend

    expect(h.fs.callCount("recoverInFlight")).toBe(1);
    expect(duplicates).toEqual([false, true]);
    expect(h.callsFor(a)).toHaveLength(2);
    expect(incomingCount(rx)).toBe(1);
    expect(rx.getBundle(a.messageId)).toEqual({ ok: true, value: a });
    expect(storedReceipts(rx, a)).toEqual([firstReceipt]);
    expect(h.receipts(a)).toEqual([firstReceipt]); // the stored receipt came back verbatim
    expect(h.row(a)).toMatchObject({ state: "done", attemptCount: 0 });
    expect(h.history(a)).toHaveLength(1);
    expect(h.ledger.entries()).toEqual([]);
  });

  it("permanent-failure entry whose state update keeps failing: recovery resets the row, the Bundle is resent and the receiver stays at one row", async () => {
    const rx = openReceiver();
    const duplicates: boolean[] = [];
    h.setTransport((call) => {
      const outcome = handleIncomingBundle(rx, PEER_B, h.clock.now(), call.bundle);
      if (outcome.kind !== "accepted") throw new Error(`receiver rejected: ${outcome.code}`);
      duplicates.push(outcome.duplicate);
      // The first response is lost to the sender and classified as a permanent failure.
      if (duplicates.length === 1) return { ok: false, kind: "permanent", reason: "http_404" };
      return { ok: true, receipt: outcome.receipt, duplicate: outcome.duplicate };
    });
    const a = h.enqueue();
    h.fs.fail("updateOutgoingState", { calls: [2, 3, 4] }); // call 1 is the in_flight mark

    await passes(2);

    expect(duplicates).toEqual([false]);
    expect(incomingCount(rx)).toBe(1);
    expect(h.row(a).state).toBe("in_flight");
    const [stored] = storedReceipts(rx, a);

    h.clock.advance(5000);
    await h.loop.runPass(); // pass 3: recovery resets the row, the Bundle is sent again

    expect(h.fs.callCount("recoverInFlight")).toBe(1);
    expect(duplicates).toEqual([false, true]);
    expect(incomingCount(rx)).toBe(1);
    expect(rx.getBundle(a.messageId)).toEqual({ ok: true, value: a });
    expect(storedReceipts(rx, a)).toEqual([stored]);
    expect(h.receipts(a)).toEqual([stored]);
    expect(h.row(a)).toMatchObject({ state: "done", attemptCount: 0 }); // the lost classification is not replayed
    expect(h.ledger.entries()).toEqual([]);
  });
});
