import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { openStorage, validateDeliveryReceipt, type Bundle, type Storage } from "@relaymesh/core";
import { handleIncomingBundle, type ReceiveOutcome } from "../receive-pipeline.js";
import { fakeMessageId, fakeNodeId, makeBundle, makeReceipt, rawBundle } from "./helpers/bundles.js";
import { createFailingStorage, type FailingStorage } from "./helpers/failing-storage.js";
import { createManualClock, type ManualClock } from "./helpers/manual-clock.js";
import { createTempDir, type TempDir } from "./helpers/temp.js";

const LOCAL = fakeNodeId(1);
const PEER = fakeNodeId(2);
const OTHER = fakeNodeId(3);

let dir: TempDir;
let real: Storage;
let fs: FailingStorage;
let clock: ManualClock;

beforeEach(async () => {
  dir = await createTempDir();
  const opened = openStorage({ path: dir.file("node.db"), localNodeId: LOCAL });
  if (!opened.ok) throw new Error(`openStorage failed: ${opened.error.kind}`);
  real = opened.value;
  fs = createFailingStorage(real);
  clock = createManualClock();
});

afterEach(async () => {
  real.close();
  await dir.cleanup();
});

function incoming(overrides: Partial<Parameters<typeof makeBundle>[0]> = {}): Bundle {
  return makeBundle({ originNodeId: PEER, destinationNodeId: LOCAL, ...overrides });
}

function receive(body: unknown, storage: Storage = fs.storage): ReceiveOutcome {
  return handleIncomingBundle(storage, LOCAL, clock.now(), body);
}

function expectAccepted(outcome: ReceiveOutcome, duplicate: boolean): Extract<ReceiveOutcome, { kind: "accepted" }> {
  if (outcome.kind !== "accepted") throw new Error(`expected accepted, got ${JSON.stringify(outcome)}`);
  expect(outcome.duplicate).toBe(duplicate);
  expect(outcome.status).toBe(200);
  expect(validateDeliveryReceipt(outcome.receipt).ok).toBe(true);
  expect(outcome.receipt.receiptType).toBe("hop");
  expect(outcome.receipt.issuingNodeId).toBe(LOCAL);
  return outcome;
}

function expectRejected(outcome: ReceiveOutcome, status: number, code: string, retryable: boolean): void {
  if (outcome.kind !== "rejected") throw new Error(`expected rejected, got ${JSON.stringify(outcome)}`);
  expect(outcome.status).toBe(status);
  expect(outcome.code).toBe(code);
  expect(outcome.retryable).toBe(retryable);
}

function receipts(id: string): unknown[] {
  const r = real.getDeliveryReceipts(id);
  if (!r.ok) throw new Error("getDeliveryReceipts failed");
  return r.value;
}

function incomingRows(): number {
  const r = real.listPendingIncoming();
  if (!r.ok) throw new Error("listPendingIncoming failed");
  return r.value.length;
}

function stored(id: string): Bundle | undefined {
  const r = real.getBundle(id);
  if (!r.ok) throw new Error("getBundle failed");
  return r.value;
}

function expectNothingStored(id: string): void {
  expect(stored(id)).toBeUndefined();
  expect(incomingRows()).toBe(0);
  expect(receipts(id)).toHaveLength(0);
}

describe("handleIncomingBundle: new bundles", () => {
  it("stores a valid new bundle once and returns a stored hop receipt", () => {
    const bundle = incoming();
    const out = expectAccepted(receive(bundle), false);
    expect(out.receipt.messageId).toBe(bundle.messageId);
    expect(out.receipt.receiptTime).toBe(clock.now());
    expect(stored(bundle.messageId)).toEqual(bundle);
    expect(incomingRows()).toBe(1);
    expect(receipts(bundle.messageId)).toEqual([out.receipt]);
  });

  it("rejects an invalid schema with 400 invalid_bundle and issues, writing nothing", () => {
    const body = { ...rawBundle({ originNodeId: PEER, destinationNodeId: LOCAL }), hopLimit: -1 };
    const out = receive(body);
    expectRejected(out, 400, "invalid_bundle", false);
    if (out.kind === "rejected") expect(out.issues?.length).toBeGreaterThan(0);
    expect(fs.callCount("getBundle")).toBe(0);
    expect(incomingRows()).toBe(0);
  });

  it("rejects a wrong destination with 422 not_destination and stores nothing", () => {
    const bundle = incoming({ destinationNodeId: OTHER });
    expectRejected(receive(bundle), 422, "not_destination", false);
    expectNothingStored(bundle.messageId);
    expect(fs.callCount("getBundle")).toBe(0);
  });

  it("rejects an expired new bundle with 410", () => {
    const bundle = incoming({ createdAt: clock.now() - 2000, expiresAt: clock.now() });
    expectRejected(receive(bundle), 410, "expired", false);
    expectNothingStored(bundle.messageId);
  });

  it("rejects a new bundle at its hop limit with 422 hop_limit_exceeded", () => {
    const bundle = incoming({ hopLimit: 3, hopCount: 3 });
    expectRejected(receive(bundle), 422, "hop_limit_exceeded", false);
    expectNothingStored(bundle.messageId);
  });

  it("rejects a new ACK bundle with 422 unsupported_kind", () => {
    const bundle = incoming({ kind: "ACK", ackFor: fakeMessageId(900) });
    expectRejected(receive(bundle), 422, "unsupported_kind", false);
    expectNothingStored(bundle.messageId);
  });

  it("applies the kind check before expiry and expiry before hop limit", () => {
    const ackExpired = incoming({ kind: "ACK", ackFor: fakeMessageId(901), createdAt: clock.now() - 2000, expiresAt: clock.now() });
    expectRejected(receive(ackExpired), 422, "unsupported_kind", false);
    const expiredAndExhausted = incoming({ createdAt: clock.now() - 2000, expiresAt: clock.now(), hopLimit: 1, hopCount: 1 });
    expectRejected(receive(expiredAndExhausted), 410, "expired", false);
  });
});

describe("handleIncomingBundle: duplicates and conflicts", () => {
  it("answers an exact resend with the same receipt and creates no second row", () => {
    const bundle = incoming();
    const first = expectAccepted(receive(bundle), false);
    clock.advance(500);
    const second = expectAccepted(receive(bundle), true);
    expect(second.receipt).toEqual(first.receipt);
    expect(receipts(bundle.messageId)).toHaveLength(1);
    expect(incomingRows()).toBe(1);
    expect(fs.callCount("enqueueIncoming")).toBe(1);
    expect(fs.callCount("appendDeliveryReceipt")).toBe(1);
  });

  it("answers a duplicate after the bundle expired", () => {
    const bundle = incoming({ ttlMs: 1000 });
    const first = expectAccepted(receive(bundle), false);
    clock.advance(5000);
    const second = expectAccepted(receive(bundle), true);
    expect(second.receipt).toEqual(first.receipt);
  });

  it("answers a duplicate whose hop count has reached the hop limit, while a new id is rejected", () => {
    const bundle = incoming({ hopLimit: 2, hopCount: 2 });
    expect(real.enqueueIncoming(bundle)).toEqual({ ok: true, value: { duplicate: false } });
    expectAccepted(receive(bundle), true);
    expect(receipts(bundle.messageId)).toHaveLength(1);
    const fresh = incoming({ hopLimit: 2, hopCount: 2 });
    expectRejected(receive(fresh), 422, "hop_limit_exceeded", false);
  });

  it("recovers a missing receipt for a stored bundle", () => {
    const bundle = incoming();
    real.enqueueIncoming(bundle);
    expect(receipts(bundle.messageId)).toHaveLength(0);
    const out = expectAccepted(receive(bundle), true);
    expect(receipts(bundle.messageId)).toEqual([out.receipt]);
    expect(incomingRows()).toBe(1);
  });

  it.each([
    ["payload", { payload: { text: "different" } }],
    ["hopCount", { hopCount: 1 }],
    ["priority", { priority: "HIGH" as const }],
  ])("rejects the same messageId with different %s as 409 and changes nothing", (_name, change) => {
    const bundle = incoming();
    const first = expectAccepted(receive(bundle), false);
    const different = incoming({ messageId: bundle.messageId, ...change });
    expectRejected(receive(different), 409, "message_id_conflict", false);
    expect(stored(bundle.messageId)).toEqual(bundle);
    expect(receipts(bundle.messageId)).toEqual([first.receipt]);
    expect(incomingRows()).toBe(1);
  });

  it("answers an ACK that reuses a stored messageId with 409", () => {
    const bundle = incoming();
    expectAccepted(receive(bundle), false);
    const ack = incoming({ messageId: bundle.messageId, kind: "ACK", ackFor: fakeMessageId(902) });
    expectRejected(receive(ack), 409, "message_id_conflict", false);
    expect(receipts(bundle.messageId)).toHaveLength(1);
    expect(fs.callCount("appendDeliveryReceipt")).toBe(1);
    expect(stored(bundle.messageId)).toEqual(bundle);
    expect(incomingRows()).toBe(1);
  });

  it("issues no receipt on a conflict even when none is stored", () => {
    const bundle = incoming();
    real.enqueueIncoming(bundle);
    const different = incoming({ messageId: bundle.messageId, payload: { text: "other" } });
    expectRejected(receive(different), 409, "message_id_conflict", false);
    expect(fs.callCount("appendDeliveryReceipt")).toBe(0);
    expect(receipts(bundle.messageId)).toHaveLength(0);
  });
});

describe("handleIncomingBundle: concurrent enqueue race", () => {
  function raceSetup(storedBundle: Bundle): void {
    // getBundle misses once; enqueueIncoming reports a duplicate because another request stored it.
    real.enqueueIncoming(storedBundle);
    fs.override("getBundle", { calls: [1], result: { ok: true, value: undefined } });
    fs.override("enqueueIncoming", { calls: [1], result: { ok: true, value: { duplicate: true } } });
  }

  it("returns the recovered receipt as a duplicate when the re-read bundle matches, with no second row", () => {
    const bundle = incoming();
    raceSetup(bundle);
    const out = expectAccepted(receive(bundle), true);
    expect(fs.callCount("getBundle")).toBe(2);
    expect(receipts(bundle.messageId)).toEqual([out.receipt]);
    expect(incomingRows()).toBe(1);
  });



  it("returns 409 when the re-read bundle differs", () => {
    const storedBundle = incoming();
    raceSetup(storedBundle);
    const different = incoming({ messageId: storedBundle.messageId, payload: { text: "race" } });
    expectRejected(receive(different), 409, "message_id_conflict", false);
    expect(receipts(storedBundle.messageId)).toHaveLength(0);
    expect(incomingRows()).toBe(1);
  });

  it("returns a 500 when the re-read finds no bundle", () => {
    const bundle = incoming();
    fs.override("enqueueIncoming", { calls: [1], result: { ok: true, value: { duplicate: true } } });
    expectRejected(receive(bundle), 500, "internal_error", true);
    expect(fs.callCount("appendDeliveryReceipt")).toBe(0);
  });

  it("returns a retryable storage_error when the re-read fails", () => {
    const bundle = incoming();
    fs.override("enqueueIncoming", { calls: [1], result: { ok: true, value: { duplicate: true } } });
    fs.failNth("getBundle", 2);
    expectRejected(receive(bundle), 500, "storage_error", true);
    expect(fs.callCount("appendDeliveryReceipt")).toBe(0);
  });
});

describe("handleIncomingBundle: hop receipt reuse and recovery", () => {
  it("reuses an existing valid local hop receipt verbatim", () => {
    const bundle = incoming();
    real.enqueueIncoming(bundle);
    const existing = makeReceipt({ messageId: bundle.messageId, issuingNodeId: LOCAL, receiptTime: 12345 });
    real.appendDeliveryReceipt(existing);
    const out = expectAccepted(receive(bundle), true);
    expect(out.receipt).toEqual(existing);
    expect(fs.callCount("appendDeliveryReceipt")).toBe(0);
  });

  it.each([
    ["destination type", (id: string) => makeReceipt({ messageId: id, issuingNodeId: LOCAL, receiptType: "destination" })],
    ["other issuer", (id: string) => makeReceipt({ messageId: id, issuingNodeId: OTHER })],
  ])("does not reuse a stored receipt with %s and issues a fresh hop receipt", (_name, build) => {
    const bundle = incoming();
    real.enqueueIncoming(bundle);
    const wrong = build(bundle.messageId);
    real.appendDeliveryReceipt(wrong);
    const out = expectAccepted(receive(bundle), true);
    expect(out.receipt).not.toEqual(wrong);
    expect(out.receipt.receiptTime).toBe(clock.now());
    expect(fs.callCount("appendDeliveryReceipt")).toBe(1);
    expect(receipts(bundle.messageId)).toHaveLength(2);
    expect(receipts(bundle.messageId)).toContainEqual(wrong);
    expect(incomingRows()).toBe(1);
  });

  it("does not reuse a stored receipt for a different messageId", () => {
    const bundle = incoming();
    real.enqueueIncoming(bundle);
    const mismatched = makeReceipt({ messageId: fakeMessageId(777), issuingNodeId: LOCAL });
    fs.override("getDeliveryReceipts", { calls: [1], result: { ok: true, value: [mismatched] } });
    const out = expectAccepted(receive(bundle), true);
    expect(out.receipt.messageId).toBe(bundle.messageId);
    expect(fs.callCount("appendDeliveryReceipt")).toBe(1);
  });

  it("returns 500 and no receipt when the stored receipt has an invalid shape and no valid one exists after the re-read", () => {
    const bundle = incoming();
    real.enqueueIncoming(bundle);
    const invalid = { messageId: bundle.messageId, receiptType: "hop", issuingNodeId: LOCAL, receiptTime: -1 };
    fs.override("getDeliveryReceipts", { calls: [1, 2], result: { ok: true, value: [invalid] } });
    expectRejected(receive(bundle), 500, "storage_error", true);
    expect(fs.callCount("appendDeliveryReceipt")).toBe(1);
    expect(receipts(bundle.messageId)).toHaveLength(1);
    expect(stored(bundle.messageId)).toEqual(bundle);
    expect(incomingRows()).toBe(1);
  });

  it("returns a retryable 500 and no receipt when appendDeliveryReceipt fails, then recovers on retry", () => {
    const bundle = incoming();
    fs.failNth("appendDeliveryReceipt", 1);
    expectRejected(receive(bundle), 500, "storage_error", true);
    expect(stored(bundle.messageId)).toEqual(bundle);
    expect(receipts(bundle.messageId)).toHaveLength(0);
    const retry = expectAccepted(receive(bundle), true);
    expect(receipts(bundle.messageId)).toEqual([retry.receipt]);
    expect(incomingRows()).toBe(1);
  });

  it("returns a retryable 500 when the re-read after append is empty", () => {
    const bundle = incoming();
    fs.override("getDeliveryReceipts", { calls: [2], result: { ok: true, value: [] } });
    expectRejected(receive(bundle), 500, "storage_error", true);
    expect(fs.callCount("appendDeliveryReceipt")).toBe(1);
  });

  it("returns a retryable 500 when the re-read after append fails", () => {
    const bundle = incoming();
    fs.failNth("getDeliveryReceipts", 2);
    expectRejected(receive(bundle), 500, "storage_error", true);
    expect(fs.callCount("appendDeliveryReceipt")).toBe(1);
  });

  it("returns a retryable 500 when the first receipt read fails", () => {
    const bundle = incoming();
    fs.failNth("getDeliveryReceipts", 1);
    expectRejected(receive(bundle), 500, "storage_error", true);
    expect(fs.callCount("appendDeliveryReceipt")).toBe(0);
  });
});

describe("handleIncomingBundle: storage failures and ordering", () => {
  it("maps a getBundle failure to retryable storage_error with no write", () => {
    const bundle = incoming();
    fs.failNth("getBundle", 1);
    expectRejected(receive(bundle), 500, "storage_error", true);
    expect(fs.callCount("enqueueIncoming")).toBe(0);
    expectNothingStored(bundle.messageId);
  });

  it("maps an enqueueIncoming failure to retryable storage_error with no receipt", () => {
    const bundle = incoming();
    fs.failNth("enqueueIncoming", 1);
    expectRejected(receive(bundle), 500, "storage_error", true);
    expect(fs.callCount("appendDeliveryReceipt")).toBe(0);
    expectNothingStored(bundle.messageId);
  });

  it("persists the bundle before reading or writing any receipt, and appends at most once", () => {
    const bundle = incoming();
    expectAccepted(receive(bundle), false);
    const order = fs.methodOrder();
    expect(order).toEqual([
      "getBundle",
      "enqueueIncoming",
      "getDeliveryReceipts",
      "appendDeliveryReceipt",
      "getDeliveryReceipts",
    ]);
    expect(fs.callCount("appendDeliveryReceipt")).toBe(1);
  });

  it("never forwards, consumes the incoming row or touches forwarding history", () => {
    expectAccepted(receive(incoming()), false);
    expect(fs.callCount("markIncomingDone")).toBe(0);
    expect(fs.callCount("enqueueOutgoing")).toBe(0);
    expect(fs.callCount("appendForwardingHistory")).toBe(0);
    expect(incomingRows()).toBe(1);
  });
});
