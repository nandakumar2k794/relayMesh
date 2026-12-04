import { describe, expect, it } from "vitest";
import type { DeliveryReceipt, OutgoingStatePatch } from "@relaymesh/core";
import { LedgerError, OutcomeLedger, type LedgerEntry } from "../outcome-ledger.js";
import { fakeMessageId, fakeNodeId, makeReceipt } from "./helpers/bundles.js";

const HOP = fakeNodeId(2);
const A = fakeMessageId(1);
const B = fakeMessageId(2);

type NewEntry = Omit<LedgerEntry, "unsettledPasses">;

function success(id = A, receipt?: DeliveryReceipt, ops?: Partial<LedgerEntry["ops"]>): NewEntry {
  return {
    messageId: id,
    outcome: {
      kind: "success",
      receipt: receipt ?? makeReceipt({ messageId: id, issuingNodeId: HOP }),
      nextHopNodeId: HOP,
    },
    ops: {
      receiptPersistence: "pending",
      historyPersistence: "pending",
      stateUpdate: "pending",
      ...ops,
    },
  };
}

const PATCH: OutgoingStatePatch = { state: "pending", attemptCount: 3, nextAttemptAt: 5000 };

function failure(id = A, patch: OutgoingStatePatch = PATCH): NewEntry {
  return { messageId: id, outcome: { kind: "failure", patch }, ops: { stateUpdate: "pending" } };
}

function codeOf(fn: () => void): string {
  try {
    fn();
  } catch (e) {
    if (e instanceof LedgerError) return e.code;
    throw e;
  }
  return "no_error";
}

function settle(l: OutcomeLedger, id = A): void {
  l.markOpCompleted(id, "receiptPersistence");
  l.markOpCompleted(id, "historyPersistence");
  l.markOpCompleted(id, "stateUpdate");
}

describe("OutcomeLedger creation and lookup", () => {
  it("creates a success entry with three pending ops and zero passes", () => {
    const l = new OutcomeLedger();
    l.create(success());
    expect(l.has(A)).toBe(true);
    expect(l.get(A)).toMatchObject({
      messageId: A,
      ops: { receiptPersistence: "pending", historyPersistence: "pending", stateUpdate: "pending" },
      unsettledPasses: 0,
    });
    expect(l.isUnsettled(A)).toBe(true);
    expect(l.isAwaitingSettlement(A)).toBe(true);
    expect(l.isProtected(A)).toBe(false);
    expect(l.hasProtected()).toBe(false);
  });

  it("creates a failure entry with only stateUpdate", () => {
    const l = new OutcomeLedger();
    l.create(failure());
    const e = l.get(A)!;
    expect(Object.keys(e.ops)).toEqual(["stateUpdate"]);
    expect(e.outcome).toEqual({ kind: "failure", patch: PATCH });
  });

  it("returns undefined / false for unknown ids", () => {
    const l = new OutcomeLedger();
    expect(l.get(A)).toBeUndefined();
    expect(l.has(A)).toBe(false);
    expect(l.isUnsettled(A)).toBe(false);
    expect(l.isProtected(A)).toBe(false);
    expect(l.entries()).toEqual([]);
  });

  it("rejects a duplicate create and keeps the original entry", () => {
    const l = new OutcomeLedger();
    l.create(failure());
    expect(codeOf(() => l.create(success()))).toBe("duplicate_entry");
    expect(l.get(A)!.outcome.kind).toBe("failure");
  });

  it("rejects inconsistent entries", () => {
    const l = new OutcomeLedger();
    const other = makeReceipt({ messageId: B, issuingNodeId: HOP });
    expect(codeOf(() => l.create(success(A, other)))).toBe("invalid_entry");
    const dest = makeReceipt({ messageId: A, issuingNodeId: HOP, receiptType: "destination" });
    expect(codeOf(() => l.create(success(A, dest)))).toBe("invalid_entry");
    const wrongIssuer = makeReceipt({ messageId: A, issuingNodeId: fakeNodeId(9) });
    expect(codeOf(() => l.create(success(A, wrongIssuer)))).toBe("invalid_entry");
    expect(codeOf(() => l.create(success(A, undefined, { historyPersistence: "completed" })))).toBe("invalid_entry");
    expect(codeOf(() => l.create(success(A, undefined, { stateUpdate: "completed" })))).toBe("invalid_entry");
    const bad = { ...failure(), ops: { receiptPersistence: "pending", stateUpdate: "pending" } } as NewEntry;
    expect(codeOf(() => l.create(bad))).toBe("invalid_entry");
    const missing = { ...success(), ops: { stateUpdate: "pending" } } as NewEntry;
    expect(codeOf(() => l.create(missing))).toBe("invalid_entry");
    const settled: NewEntry = { ...failure(), ops: { stateUpdate: "completed" } };
    expect(codeOf(() => l.create(settled))).toBe("already_settled");
    expect(l.entries()).toEqual([]);
  });

  it("accepts a reconstructed protected entry", () => {
    const l = new OutcomeLedger();
    l.create(success(A, undefined, { receiptPersistence: "completed" }));
    expect(l.isProtected(A)).toBe(true);
    expect(l.hasProtected()).toBe(true);
  });
});

describe("outcome is fixed at create", () => {
  it("stores the failure patch once; completion and passes never change it", () => {
    const l = new OutcomeLedger();
    const input: OutgoingStatePatch = { state: "pending", attemptCount: 3, nextAttemptAt: 5000 };
    l.create(failure(A, input));
    input.attemptCount = 99;
    expect(l.get(A)!.outcome).toEqual({ kind: "failure", patch: PATCH });
    l.recordUnsettledPass(A);
    l.recordUnsettledPass(A);
    expect(l.get(A)!.outcome).toEqual({ kind: "failure", patch: PATCH });
    const first = l.get(A)!.outcome;
    expect(l.get(A)!.outcome).toBe(first);
    expect(Object.isFrozen((first as { patch: object }).patch)).toBe(true);
  });

  it("does not change the stored receipt on completion", () => {
    const l = new OutcomeLedger();
    const receipt = makeReceipt({ messageId: A, issuingNodeId: HOP });
    l.create(success(A, receipt));
    const before = l.get(A)!.outcome;
    l.markOpCompleted(A, "receiptPersistence");
    expect(l.get(A)!.outcome).toBe(before);
    expect(l.get(A)!.outcome).toEqual({ kind: "success", receipt, nextHopNodeId: HOP });
  });

  it("returns snapshots that cannot mutate ledger state", () => {
    const l = new OutcomeLedger();
    l.create(success());
    const snap = l.get(A)!;
    (snap.ops as { stateUpdate: string }).stateUpdate = "completed";
    expect(l.get(A)!.ops.stateUpdate).toBe("pending");
  });
});

describe("operation progress", () => {
  it("tracks each operation independently and in order", () => {
    const l = new OutcomeLedger();
    l.create(success());
    l.markOpCompleted(A, "receiptPersistence");
    expect(l.get(A)!.ops).toEqual({
      receiptPersistence: "completed",
      historyPersistence: "pending",
      stateUpdate: "pending",
    });
    l.markOpCompleted(A, "historyPersistence");
    expect(l.get(A)!.ops.stateUpdate).toBe("pending");
    expect(l.isUnsettled(A)).toBe(true);
    l.markOpCompleted(A, "stateUpdate");
    expect(l.isUnsettled(A)).toBe(false);
    expect(l.isProtected(A)).toBe(false);
  });

  it("is idempotent for an already-completed op", () => {
    const l = new OutcomeLedger();
    l.create(success());
    l.markOpCompleted(A, "receiptPersistence");
    const before = l.get(A);
    l.markOpCompleted(A, "receiptPersistence");
    expect(l.get(A)).toEqual(before);
  });

  it("rejects out-of-order completion without changing state", () => {
    const l = new OutcomeLedger();
    l.create(success());
    expect(codeOf(() => l.markOpCompleted(A, "historyPersistence"))).toBe("op_out_of_order");
    expect(codeOf(() => l.markOpCompleted(A, "stateUpdate"))).toBe("op_out_of_order");
    l.markOpCompleted(A, "receiptPersistence");
    expect(codeOf(() => l.markOpCompleted(A, "stateUpdate"))).toBe("op_out_of_order");
    expect(l.get(A)!.ops).toEqual({
      receiptPersistence: "completed",
      historyPersistence: "pending",
      stateUpdate: "pending",
    });
  });

  it("rejects ops that do not exist for a failure entry and unknown ids", () => {
    const l = new OutcomeLedger();
    l.create(failure());
    expect(codeOf(() => l.markOpCompleted(A, "receiptPersistence"))).toBe("op_not_applicable");
    expect(codeOf(() => l.markOpCompleted(A, "historyPersistence"))).toBe("op_not_applicable");
    expect(codeOf(() => l.markOpCompleted(B, "stateUpdate"))).toBe("unknown_entry");
    l.markOpCompleted(A, "stateUpdate");
    expect(l.isUnsettled(A)).toBe(false);
    expect(l.isProtected(A)).toBe(false);
  });
});

describe("protected entries", () => {
  it("becomes protected when receiptPersistence completes, and stays protected until settled", () => {
    const l = new OutcomeLedger();
    l.create(success());
    expect(l.isProtected(A)).toBe(false);
    l.markOpCompleted(A, "receiptPersistence");
    expect(l.isProtected(A)).toBe(true);
    l.markOpCompleted(A, "historyPersistence");
    expect(l.isProtected(A)).toBe(true);
    expect(l.hasProtected()).toBe(true);
    expect(l.isAwaitingSettlement(A)).toBe(true);
  });

  it("is never protected for a failure entry", () => {
    const l = new OutcomeLedger();
    l.create(failure());
    expect(l.isProtected(A)).toBe(false);
    expect(l.hasProtected()).toBe(false);
  });

  it("cannot be retired by either path while operations are pending", () => {
    const l = new OutcomeLedger();
    l.create(success());
    l.markOpCompleted(A, "receiptPersistence");
    expect(codeOf(() => l.retire(A))).toBe("protected_entry");
    expect(codeOf(() => l.retireAfterSafeRecovery(A))).toBe("protected_entry");
    expect(l.has(A)).toBe(true);
    l.markOpCompleted(A, "historyPersistence");
    expect(codeOf(() => l.retire(A))).toBe("protected_entry");
    expect(l.isProtected(A)).toBe(true);
  });

  it("can be retired once all operations are completed", () => {
    const l = new OutcomeLedger();
    l.create(success());
    settle(l);
    l.retire(A);
    expect(l.has(A)).toBe(false);
    expect(l.hasProtected()).toBe(false);
    expect(l.isAwaitingSettlement(A)).toBe(false);
  });

  it("pass counting never retires or unprotects an entry", () => {
    const l = new OutcomeLedger();
    l.create(success(A, undefined, { receiptPersistence: "completed" }));
    for (let i = 1; i <= 10; i++) expect(l.recordUnsettledPass(A)).toBe(i);
    expect(l.get(A)!.unsettledPasses).toBe(10);
    expect(l.isProtected(A)).toBe(true);
    expect(l.has(A)).toBe(true);
  });
});

describe("retirement", () => {
  it("retire requires all operations completed", () => {
    const l = new OutcomeLedger();
    l.create(failure());
    expect(codeOf(() => l.retire(A))).toBe("not_settled");
    l.markOpCompleted(A, "stateUpdate");
    l.retire(A);
    expect(l.has(A)).toBe(false);
    expect(codeOf(() => l.retire(A))).toBe("unknown_entry");
  });

  it("retires an unprotected unsettled entry via the safe-recovery path", () => {
    const l = new OutcomeLedger();
    l.create(success());
    l.create(failure(B));
    l.retireAfterSafeRecovery(A);
    l.retireAfterSafeRecovery(B);
    expect(l.entries()).toEqual([]);
  });

  it("safe-recovery retirement rejects settled and unknown entries", () => {
    const l = new OutcomeLedger();
    l.create(failure());
    l.markOpCompleted(A, "stateUpdate");
    expect(codeOf(() => l.retireAfterSafeRecovery(A))).toBe("already_settled");
    expect(codeOf(() => l.retireAfterSafeRecovery(B))).toBe("unknown_entry");
  });

  it("rejects pass counting on a settled or unknown entry", () => {
    const l = new OutcomeLedger();
    l.create(failure());
    l.markOpCompleted(A, "stateUpdate");
    expect(codeOf(() => l.recordUnsettledPass(A))).toBe("already_settled");
    expect(codeOf(() => l.recordUnsettledPass(B))).toBe("unknown_entry");
  });
});

describe("multiple entries", () => {
  it("keeps entries isolated and lists in creation order", () => {
    const l = new OutcomeLedger();
    l.create(success(A));
    l.create(failure(B));
    l.markOpCompleted(A, "receiptPersistence");
    expect(l.isProtected(A)).toBe(true);
    expect(l.isProtected(B)).toBe(false);
    expect(l.hasProtected()).toBe(true);
    l.recordUnsettledPass(B);
    expect(l.get(A)!.unsettledPasses).toBe(0);
    expect(l.entries().map((e) => e.messageId)).toEqual([A, B]);

    l.markOpCompleted(B, "stateUpdate");
    expect(l.unsettledEntries().map((e) => e.messageId)).toEqual([A]);
    l.retire(B);
    expect(l.has(A)).toBe(true);
    expect(l.hasProtected()).toBe(true);
    settle(l, A);
    l.retire(A);
    expect(l.hasProtected()).toBe(false);
  });
});
