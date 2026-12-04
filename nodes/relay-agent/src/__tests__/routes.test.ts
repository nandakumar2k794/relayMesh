import Fastify, { type FastifyInstance, type LightMyRequestResponse } from "fastify";
import { Writable } from "node:stream";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { openStorage, validateBundle, type Bundle, type Storage } from "@relaymesh/core";
import { createNeighborRegistry, type NeighborRegistry } from "../neighbor-registry.js";
import { BODY_LIMIT_BYTES, registerRoutes } from "../routes.js";
import { fakeMessageId, fakeNodeId, makeBundle } from "./helpers/bundles.js";
import { createFailingStorage, type FailingStorage } from "./helpers/failing-storage.js";
import { createManualClock, type ManualClock } from "./helpers/manual-clock.js";
import { createRecordingLogger, type RecordingLogger } from "./helpers/recording-logger.js";
import { createTempDir, type TempDir } from "./helpers/temp.js";

const LOCAL = fakeNodeId(1);
const PEER_B = fakeNodeId(2);
const STRANGER = fakeNodeId(9);
const SECRET = "DISTINCTIVE-PAYLOAD-7f3a9c";
const JSON_HEADERS = { "content-type": "application/json" };

const neighbors = createNeighborRegistry([{ nodeId: PEER_B, url: "http://127.0.0.1:9001" }]);

let dir: TempDir;
let real: Storage;
let fs: FailingStorage;
let clock: ManualClock;
let logger: RecordingLogger;
let app: FastifyInstance;
let fastifyLog: string[];
let idCounter: number;

async function build(registry: NeighborRegistry = neighbors, storage: Storage = fs.storage): Promise<FastifyInstance> {
  const lines: string[] = [];
  fastifyLog = lines;
  const stream = new Writable({
    write(chunk: Buffer, _enc, cb) {
      lines.push(chunk.toString("utf8"));
      cb();
    },
  });
  const instance = Fastify({ logger: { level: "trace", stream } });
  registerRoutes(instance, {
    storage,
    localNodeId: LOCAL,
    neighbors: registry,
    now: clock.now,
    newMessageId: () => fakeMessageId(++idCounter),
    logger,
  });
  await instance.ready();
  return instance;
}

beforeEach(async () => {
  dir = await createTempDir();
  const opened = openStorage({ path: dir.file("node.db"), localNodeId: LOCAL });
  if (!opened.ok) throw new Error(`openStorage failed: ${opened.error.kind}`);
  real = opened.value;
  fs = createFailingStorage(real);
  clock = createManualClock();
  logger = createRecordingLogger();
  idCounter = 100;
  app = await build();
});

afterEach(async () => {
  await app.close();
  real.close();
  await dir.cleanup();
});

function post(url: string, body: unknown, headers: Record<string, string> = JSON_HEADERS): Promise<LightMyRequestResponse> {
  return app.inject({
    method: "POST",
    url,
    headers,
    payload: typeof body === "string" ? body : JSON.stringify(body),
  });
}

function expectEnvelope(
  res: LightMyRequestResponse,
  status: number,
  code: string,
  retryable: boolean,
  withIssues = false,
): { code: string; message: string; retryable: boolean; issues?: unknown[] } {
  expect(res.statusCode).toBe(status);
  expect(res.headers["content-type"]).toMatch(/^application\/json/);
  const body = res.json<{ error: Record<string, unknown> }>();
  expect(Object.keys(body)).toEqual(["error"]);
  const keys = Object.keys(body.error).sort();
  expect(keys).toEqual(withIssues ? ["code", "issues", "message", "retryable"] : ["code", "message", "retryable"]);
  expect(body.error["code"]).toBe(code);
  expect(body.error["retryable"]).toBe(retryable);
  expect(typeof body.error["message"]).toBe("string");
  return body.error as { code: string; message: string; retryable: boolean; issues?: unknown[] };
}

function snapshot(): string {
  const out = real.listOutgoing();
  const inc = real.listPendingIncoming();
  if (!out.ok || !inc.ok) throw new Error("snapshot failed");
  return JSON.stringify({ out: out.value, inc: inc.value });
}

function validBundleBody(overrides: Partial<Bundle> = {}): Bundle {
  return { ...makeBundle({ originNodeId: PEER_B, destinationNodeId: LOCAL, createdAt: clock.now() }), ...overrides };
}

describe("POST /messages", () => {
  it("responds 201, persists the bundle and enqueues exactly one outgoing row", async () => {
    const res = await post("/messages", { destinationNodeId: PEER_B, payload: { text: SECRET } });
    expect(res.statusCode).toBe(201);
    expect(res.json()).toEqual({ messageId: fakeMessageId(101), state: "queued", nextHopNodeId: PEER_B });

    const stored = real.getBundle(fakeMessageId(101));
    expect(stored.ok && stored.value?.payload).toEqual({ text: SECRET });
    expect(stored.ok && stored.value?.originNodeId).toBe(LOCAL);
    expect(stored.ok && stored.value?.createdAt).toBe(clock.now());
    const rows = real.listOutgoing();
    expect(rows.ok && rows.value).toHaveLength(1);
    expect(rows.ok && rows.value[0]).toMatchObject({ messageId: fakeMessageId(101), nextHopNodeId: PEER_B, state: "pending" });
  });

  it("stores a bundle that passes validateBundle for different bodies", async () => {
    const bodies = [
      { destinationNodeId: PEER_B, payload: "text" },
      { destinationNodeId: PEER_B, payload: [1, { a: null }], priority: "CRITICAL", ttlMs: 5000, hopLimit: 2 },
    ];
    for (const body of bodies) {
      const res = await post("/messages", body);
      expect(res.statusCode).toBe(201);
      const stored = real.getBundle(res.json<{ messageId: string }>().messageId);
      expect(stored.ok && stored.value !== undefined && validateBundle(stored.value).ok).toBe(true);
    }
  });

  it.each([
    ["unknown field", { destinationNodeId: PEER_B, payload: { text: SECRET }, extra: 1 }],
    ["bad priority", { destinationNodeId: PEER_B, payload: { text: SECRET }, priority: "URGENT" }],
    ["bad ttlMs", { destinationNodeId: PEER_B, payload: { text: SECRET }, ttlMs: 0 }],
    ["bad hopLimit", { destinationNodeId: PEER_B, payload: { text: SECRET }, hopLimit: 0 }],
    ["missing payload", { destinationNodeId: PEER_B }],
    ["bad destination", { destinationNodeId: "xyz", payload: { text: SECRET } }],
    ["non-object body", [1, 2]],
  ])("400 invalid_request with issues and no write: %s", async (_name, body) => {
    const before = snapshot();
    const res = await post("/messages", body);
    const error = expectEnvelope(res, 400, "invalid_request", false, true);
    expect(error.issues?.length).toBeGreaterThan(0);
    expect(res.body).not.toContain(SECRET);
    expect(snapshot()).toBe(before);
    expect(fs.callCount("enqueueOutgoing")).toBe(0);
  });

  it("400 invalid_request when a POST has no body", async () => {
    const res = await app.inject({ method: "POST", url: "/messages" });
    expectEnvelope(res, 400, "invalid_request", false, true);
  });

  it("422 no_direct_neighbor with no write", async () => {
    const before = snapshot();
    const res = await post("/messages", { destinationNodeId: STRANGER, payload: { text: SECRET } });
    expectEnvelope(res, 422, "no_direct_neighbor", false);
    expect(snapshot()).toBe(before);
    expect(fs.callCount("enqueueOutgoing")).toBe(0);
  });

  it("400 takes precedence over 422", async () => {
    const res = await post("/messages", { destinationNodeId: STRANGER, payload: 1, ttlMs: -1 });
    expectEnvelope(res, 400, "invalid_request", false, true);
  });

  it("500 storage_error (retryable) naming the error kind when enqueueOutgoing fails, nothing written", async () => {
    fs.fail("enqueueOutgoing", { always: true, error: { kind: "io", path: "x", cause: "boom" } });
    const res = await post("/messages", { destinationNodeId: PEER_B, payload: { text: SECRET } });
    const error = expectEnvelope(res, 500, "storage_error", true);
    expect(error.message).toContain("io");
    expect(res.body).not.toContain(SECRET);
    expect(real.listOutgoing()).toEqual({ ok: true, value: [] });
    expect(logger.contains(SECRET)).toBe(false);
  });

  it("500 internal_error (retryable) when enqueueOutgoing reports duplicate", async () => {
    fs.override("enqueueOutgoing", { calls: [1], result: { ok: true, value: { duplicate: true } } });
    const res = await post("/messages", { destinationNodeId: PEER_B, payload: { text: SECRET } });
    expectEnvelope(res, 500, "internal_error", true);
    expect(res.body).not.toContain(SECRET);
  });
});

describe("POST /bundles", () => {
  it("accepts a new bundle: 200, hop receipt, duplicate false, stored once", async () => {
    const bundle = validBundleBody();
    const res = await post("/bundles", bundle);
    expect(res.statusCode).toBe(200);
    expect(res.json()).toEqual({
      receipt: { messageId: bundle.messageId, receiptType: "hop", issuingNodeId: LOCAL, receiptTime: clock.now() },
      duplicate: false,
    });
    const incoming = real.listPendingIncoming();
    expect(incoming.ok && incoming.value).toHaveLength(1);
  });

  it("answers an identical resend with 200 duplicate true and no second row or receipt", async () => {
    const bundle = validBundleBody();
    await post("/bundles", bundle);
    clock.advance(1000);
    const res = await post("/bundles", bundle);
    expect(res.statusCode).toBe(200);
    expect(res.json<{ duplicate: boolean }>().duplicate).toBe(true);
    const incoming = real.listPendingIncoming();
    expect(incoming.ok && incoming.value).toHaveLength(1);
    const receipts = real.getDeliveryReceipts(bundle.messageId);
    expect(receipts.ok && receipts.value).toHaveLength(1);
  });

  it("400 invalid_bundle with issues and no write", async () => {
    const before = snapshot();
    const res = await post("/bundles", { messageId: "nope", payload: SECRET });
    expectEnvelope(res, 400, "invalid_bundle", false, true);
    expect(snapshot()).toBe(before);
  });

  it("422 not_destination, 409 message_id_conflict, 410 expired, 422 unsupported_kind, 422 hop_limit_exceeded", async () => {
    const before = snapshot();
    expectEnvelope(
      await post("/bundles", { ...validBundleBody(), destinationNodeId: STRANGER }),
      422,
      "not_destination",
      false,
    );
    expectEnvelope(
      await post("/bundles", validBundleBody({ messageId: fakeMessageId(500), createdAt: clock.now() - 2000, expiresAt: clock.now() - 1000 })),
      410,
      "expired",
      false,
    );
    expectEnvelope(
      await post("/bundles", validBundleBody({ messageId: fakeMessageId(501), hopCount: 8 })),
      422,
      "hop_limit_exceeded",
      false,
    );
    const ack = { ...validBundleBody({ messageId: fakeMessageId(502) }), kind: "ACK", ackFor: fakeMessageId(1) };
    expectEnvelope(await post("/bundles", ack), 422, "unsupported_kind", false);
    expect(snapshot()).toBe(before);

    const stored = validBundleBody({ messageId: fakeMessageId(503) });
    await post("/bundles", stored);
    const afterStore = snapshot();
    expectEnvelope(await post("/bundles", { ...stored, payload: { text: "other" } }), 409, "message_id_conflict", false);
    expect(snapshot()).toBe(afterStore);
  });

  it("500 storage_error (retryable) when getBundle or enqueueIncoming fails, no receipt", async () => {
    const first = validBundleBody({ messageId: fakeMessageId(600) });
    fs.fail("getBundle", { always: true });
    expectEnvelope(await post("/bundles", first), 500, "storage_error", true);
    fs.clearRules();
    fs.fail("enqueueIncoming", { always: true });
    expectEnvelope(await post("/bundles", first), 500, "storage_error", true);
    const receipts = real.getDeliveryReceipts(first.messageId);
    expect(receipts.ok && receipts.value).toEqual([]);
  });
});

describe("GET /status", () => {
  it("returns 200 with the status body derived from storage and no payload or key material", async () => {
    await post("/messages", { destinationNodeId: PEER_B, payload: { text: SECRET } });
    const res = await app.inject({ method: "GET", url: "/status" });
    expect(res.statusCode).toBe(200);
    const body = res.json<{
      nodeId: string;
      neighbors: unknown[];
      queues: { outgoing: { pending: number; rows: Array<Record<string, unknown>> }; incoming: { pending: number } };
    }>();
    expect(body.nodeId).toBe(LOCAL);
    expect(body.neighbors).toEqual([{ nodeId: PEER_B, url: "http://127.0.0.1:9001" }]);
    expect(body.queues.outgoing.pending).toBe(1);
    expect(Object.keys(body.queues.outgoing.rows[0] ?? {}).sort()).toEqual(
      ["attemptCount", "messageId", "nextAttemptAt", "nextHopNodeId", "receipts", "state"],
    );
    expect(body.queues.incoming.pending).toBe(0);
    expect(res.body).not.toContain(SECRET);
    expect(res.body.toLowerCase()).not.toMatch(/privatekey|secretkey|delivered/);
  });

  it("500 storage_error (retryable) when a storage read fails", async () => {
    fs.fail("listOutgoing", { always: true });
    expectEnvelope(await app.inject({ method: "GET", url: "/status" }), 500, "storage_error", true);
  });
});

describe("Error_Envelope for Fastify-generated and unexpected errors", () => {
  it("400 invalid_json for malformed JSON, without echoing the body", async () => {
    const res = await post("/messages", `{"payload": "${SECRET}`);
    expectEnvelope(res, 400, "invalid_json", false);
    expect(res.body).not.toContain(SECRET);
    expect(fs.callCount("enqueueOutgoing")).toBe(0);
  });

  it("400 invalid_json for an empty body with a JSON content type", async () => {
    expectEnvelope(await post("/bundles", ""), 400, "invalid_json", false);
  });

  it("415 unsupported_media_type for a non-JSON content type", async () => {
    const res = await post("/bundles", "hello", { "content-type": "text/plain" });
    expectEnvelope(res, 415, "unsupported_media_type", false);
  });

  it("413 payload_too_large above 1048576 bytes, nothing stored", async () => {
    expect(BODY_LIMIT_BYTES).toBe(1_048_576);
    const before = snapshot();
    const res = await post("/messages", { destinationNodeId: PEER_B, payload: "a".repeat(BODY_LIMIT_BYTES + 1) });
    expectEnvelope(res, 413, "payload_too_large", false);
    expect(snapshot()).toBe(before);
  });

  it("404 not_found for unknown routes and wrong methods", async () => {
    expectEnvelope(await app.inject({ method: "GET", url: "/nope" }), 404, "not_found", false);
    expectEnvelope(await app.inject({ method: "GET", url: "/messages" }), 404, "not_found", false);
    expectEnvelope(await app.inject({ method: "POST", url: "/status", headers: JSON_HEADERS, payload: "{}" }), 404, "not_found", false);
    expectEnvelope(await app.inject({ method: "DELETE", url: "/bundles" }), 404, "not_found", false);
  });

  it("500 internal_error (retryable) for an unexpected exception, with no leakage", async () => {
    await app.close();
    const throwing: NeighborRegistry = {
      get: () => {
        throw new Error(`boom ${SECRET}`);
      },
      all: () => [],
    };
    app = await build(throwing);
    const res = await post("/messages", { destinationNodeId: PEER_B, payload: { text: SECRET } });
    const error = expectEnvelope(res, 500, "internal_error", true);
    expect(res.body).not.toContain(SECRET);
    expect(res.body).not.toContain("boom");
    expect(res.body).not.toMatch(/\bat \S+ \(|\.ts:\d+/);
    expect(error.message).not.toContain(SECRET);
    expect(logger.at("error")).toHaveLength(1);
    expect(logger.contains(SECRET)).toBe(false);
    expect(fs.callCount("enqueueOutgoing")).toBe(0);
  });

  it("500 internal_error when storage throws on POST /bundles", async () => {
    await app.close();
    const throwing = new Proxy(real, {
      get(target, prop, receiver): unknown {
        if (prop === "getBundle") {
          return () => {
            throw new Error(`explode ${SECRET}`);
          };
        }
        const value: unknown = Reflect.get(target, prop, receiver);
        return typeof value === "function" ? (value as (...a: unknown[]) => unknown).bind(target) : value;
      },
    });
    app = await build(neighbors, throwing);
    const res = await post("/bundles", validBundleBody());
    expectEnvelope(res, 500, "internal_error", true);
    expect(res.body).not.toContain("explode");
    expect(logger.contains(SECRET)).toBe(false);
  });

  it("never logs payload content through Fastify's logger or the route logger", async () => {
    await post("/messages", { destinationNodeId: PEER_B, payload: { text: SECRET } });
    await post("/messages", `{"payload":"${SECRET}`);
    await post("/bundles", validBundleBody({ payload: { text: SECRET } }));
    fs.fail("enqueueOutgoing", { always: true });
    await post("/messages", { destinationNodeId: PEER_B, payload: { text: SECRET } });
    expect(fastifyLog.length).toBeGreaterThan(0);
    expect(fastifyLog.join("")).not.toContain(SECRET);
    expect(logger.contains(SECRET)).toBe(false);
  });
});

describe("Task 6.2 additional route coverage", () => {
  it("success responses on all three routes are application/json", async () => {
    const created = await post("/messages", { destinationNodeId: PEER_B, payload: 1 });
    const accepted = await post("/bundles", validBundleBody());
    const status = await app.inject({ method: "GET", url: "/status" });
    for (const res of [created, accepted, status]) {
      expect(res.headers["content-type"]).toMatch(/^application\/json/);
    }
  });

  it("accepts 'application/json; charset=utf-8' on both POST routes", async () => {
    const headers = { "content-type": "application/json; charset=utf-8" };
    expect((await post("/messages", { destinationNodeId: PEER_B, payload: 1 }, headers)).statusCode).toBe(201);
    expect((await post("/bundles", validBundleBody(), headers)).statusCode).toBe(200);
  });

  it.each([
    ["text/plain; charset=utf-8", "text/plain; charset=utf-8"],
    ["application/xml", "application/xml"],
    ["application/x-www-form-urlencoded", "application/x-www-form-urlencoded"],
  ])("415 unsupported_media_type for %s on /messages with no write and no payload echo", async (_n, type) => {
    const before = snapshot();
    const res = await post("/messages", `{"destinationNodeId":"${PEER_B}","payload":"${SECRET}"}`, { "content-type": type });
    expectEnvelope(res, 415, "unsupported_media_type", false);
    expect(res.body).not.toContain(SECRET);
    expect(snapshot()).toBe(before);
  });

  it("rejects a body sent without any content-type as an Error_Envelope with no write", async () => {
    const before = snapshot();
    const res = await app.inject({ method: "POST", url: "/bundles", payload: JSON.stringify(validBundleBody()) });
    expect(res.statusCode).toBeGreaterThanOrEqual(400);
    expect(res.statusCode).toBeLessThan(500);
    expect(res.headers["content-type"]).toMatch(/^application\/json/);
    expect(res.json<{ error: { retryable: boolean } }>().error.retryable).toBe(false);
    expect(snapshot()).toBe(before);
  });

  it.each([
    ["null", "null"],
    ["number", "42"],
    ["string", JSON.stringify(SECRET)],
    ["array", "[]"],
    ["boolean", "true"],
  ])("400 invalid_request for a %s JSON body on /messages", async (_n, raw) => {
    const before = snapshot();
    const res = await post("/messages", raw);
    expectEnvelope(res, 400, "invalid_request", false, true);
    expect(res.body).not.toContain(SECRET);
    expect(snapshot()).toBe(before);
  });

  it.each([
    ["null", "null"],
    ["number", "42"],
    ["string", JSON.stringify(SECRET)],
    ["array", "[]"],
    ["empty object", "{}"],
  ])("400 invalid_bundle for a %s JSON body on /bundles", async (_n, raw) => {
    const before = snapshot();
    const res = await post("/bundles", raw);
    expectEnvelope(res, 400, "invalid_bundle", false, true);
    expect(res.body).not.toContain(SECRET);
    expect(snapshot()).toBe(before);
  });

  it("400 invalid_json for malformed JSON on /bundles, without echoing the body", async () => {
    const res = await post("/bundles", `{"payload": "${SECRET}`);
    expectEnvelope(res, 400, "invalid_json", false);
    expect(res.body).not.toContain(SECRET);
  });

  it("body of exactly 1048576 bytes passes the size limit; one byte more is 413 (both POST routes)", async () => {
    const atLimit = `{"x":"${"a".repeat(BODY_LIMIT_BYTES - 8)}"}`;
    expect(Buffer.byteLength(atLimit)).toBe(BODY_LIMIT_BYTES);
    expectEnvelope(await post("/bundles", atLimit), 400, "invalid_bundle", false, true);
    expectEnvelope(await post("/messages", atLimit), 400, "invalid_request", false, true);

    const over = `{"x":"${"a".repeat(BODY_LIMIT_BYTES - 7)}"}`;
    expect(Buffer.byteLength(over)).toBe(BODY_LIMIT_BYTES + 1);
    const before = snapshot();
    expectEnvelope(await post("/bundles", over), 413, "payload_too_large", false);
    expectEnvelope(await post("/messages", over), 413, "payload_too_large", false);
    expect(snapshot()).toBe(before);
  });

  it.each([
    ["PUT", "/messages"],
    ["PUT", "/bundles"],
    ["PATCH", "/status"],
    ["OPTIONS", "/bundles"],
    ["DELETE", "/messages"],
    ["GET", "/bundles"],
  ])("404 not_found Error_Envelope for %s %s", async (method, url) => {
    const res = await app.inject({ method: method as "PUT", url });
    expectEnvelope(res, 404, "not_found", false);
  });

  it("HEAD on an unregistered method/path is 404 with application/json and an empty body", async () => {
    const res = await app.inject({ method: "HEAD", url: "/messages" });
    expect(res.statusCode).toBe(404);
    expect(res.headers["content-type"]).toMatch(/^application\/json/);
    expect(res.body).toBe("");
  });

  it("unknown path with a valid JSON body is 404; with malformed JSON Fastify parses first and the answer is a 400 invalid_json envelope", async () => {
    const before = snapshot();
    expectEnvelope(await post("/nope", { payload: SECRET }), 404, "not_found", false);
    const res = await post("/nope", `{"payload":"${SECRET}`);
    expectEnvelope(res, 400, "invalid_json", false);
    expect(res.body).not.toContain(SECRET);
    expect(snapshot()).toBe(before);
  });

  it("stored bundles round-trip through validateBundle for defaults, every priority and awkward payloads", async () => {
    const bodies: Array<Record<string, unknown>> = [
      { destinationNodeId: PEER_B, payload: null },
      { destinationNodeId: PEER_B, payload: {} },
      { destinationNodeId: PEER_B, payload: "ünïcödé ✓ \u0000 \"quoted\"" },
      { destinationNodeId: PEER_B, payload: { deep: { list: [1, 2.5, true, null, "x"] } }, priority: "LOW" },
      { destinationNodeId: PEER_B, payload: 0, priority: "HIGH", ttlMs: 1, hopLimit: 1 },
      { destinationNodeId: PEER_B, payload: 1, priority: "NORMAL", ttlMs: 86_400_000, hopLimit: 8 },
    ];
    for (const body of bodies) {
      const res = await post("/messages", body);
      expect(res.statusCode).toBe(201);
      const stored = real.getBundle(res.json<{ messageId: string }>().messageId);
      expect(stored.ok).toBe(true);
      if (!stored.ok || stored.value === undefined) throw new Error("bundle not stored");
      expect(validateBundle(stored.value).ok).toBe(true);
      expect(stored.value).toMatchObject({
        kind: "DATA",
        originNodeId: LOCAL,
        destinationNodeId: PEER_B,
        hopCount: 0,
        priority: body["priority"] ?? "NORMAL",
        hopLimit: body["hopLimit"] ?? 8,
      });
      expect(stored.value.expiresAt).toBe(stored.value.createdAt + ((body["ttlMs"] as number | undefined) ?? 86_400_000));
    }
    const rows = real.listOutgoing();
    expect(rows.ok && rows.value).toHaveLength(bodies.length);
  });

  it("every POST /bundles rejection omits payload content and writes nothing", async () => {
    const before = snapshot();
    const bodies: unknown[] = [
      { ...validBundleBody({ payload: { text: SECRET } }), destinationNodeId: STRANGER },
      validBundleBody({ messageId: fakeMessageId(700), payload: { text: SECRET }, createdAt: clock.now() - 2000, expiresAt: clock.now() - 1000 }),
      validBundleBody({ messageId: fakeMessageId(701), payload: { text: SECRET }, hopCount: 8 }),
      { ...validBundleBody({ messageId: fakeMessageId(702), payload: { text: SECRET } }), kind: "ACK", ackFor: fakeMessageId(1) },
      { ...validBundleBody({ messageId: fakeMessageId(703), payload: { text: SECRET } }), hopLimit: "x" },
    ];
    for (const body of bodies) {
      const res = await post("/bundles", body);
      expect(res.statusCode).toBeGreaterThanOrEqual(400);
      expect(res.statusCode).toBeLessThan(500);
      expect(res.body).not.toContain(SECRET);
      expect(res.headers["content-type"]).toMatch(/^application\/json/);
    }
    expect(snapshot()).toBe(before);
    expect(logger.contains(SECRET)).toBe(false);
    expect(fastifyLog.join("")).not.toContain(SECRET);
  });

  it("409 message_id_conflict for differing hopCount, priority and kind ACK keeps stored data unchanged", async () => {
    const stored = validBundleBody({ messageId: fakeMessageId(710) });
    await post("/bundles", stored);
    const after = snapshot();
    const variants: unknown[] = [
      { ...stored, hopCount: 1 },
      { ...stored, priority: stored.priority === "LOW" ? "HIGH" : "LOW" },
      { ...stored, kind: "ACK", ackFor: fakeMessageId(1) },
    ];
    for (const v of variants) {
      const res = await post("/bundles", v);
      const error = expectEnvelope(res, 409, "message_id_conflict", false);
      expect(res.json()).not.toHaveProperty("receipt");
      expect(error.message).not.toContain(SECRET);
    }
    expect(snapshot()).toBe(after);
  });

  it("500 storage_error (retryable) when appendDeliveryReceipt fails; the retry answers 200 duplicate true with a hop receipt", async () => {
    const bundle = validBundleBody({ messageId: fakeMessageId(720) });
    fs.failNth("appendDeliveryReceipt", 1);
    const first = await post("/bundles", bundle);
    const error = expectEnvelope(first, 500, "storage_error", true);
    expect(error.message).not.toContain(SECRET);
    expect(first.json()).not.toHaveProperty("receipt");

    const retry = await post("/bundles", bundle);
    expect(retry.statusCode).toBe(200);
    expect(retry.json()).toEqual({
      receipt: { messageId: bundle.messageId, receiptType: "hop", issuingNodeId: LOCAL, receiptTime: clock.now() },
      duplicate: true,
    });
    const incoming = real.listPendingIncoming();
    expect(incoming.ok && incoming.value).toHaveLength(1);
    const receipts = real.getDeliveryReceipts(bundle.messageId);
    expect(receipts.ok && receipts.value).toHaveLength(1);
  });

  it("500 storage_error (retryable) when getDeliveryReceipts fails after the bundle was stored", async () => {
    const bundle = validBundleBody({ messageId: fakeMessageId(721) });
    fs.fail("getDeliveryReceipts", { always: true });
    expectEnvelope(await post("/bundles", bundle), 500, "storage_error", true);
    fs.clearRules();
    const retry = await post("/bundles", bundle);
    expect(retry.statusCode).toBe(200);
    expect(retry.json<{ duplicate: boolean }>().duplicate).toBe(true);
  });

  it("GET /status reports a done row with its hop receipt and no 'delivered' wording", async () => {
    const created = await post("/messages", { destinationNodeId: PEER_B, payload: { text: SECRET } });
    const { messageId } = created.json<{ messageId: string }>();
    const receipt = { messageId, receiptType: "hop", issuingNodeId: PEER_B, receiptTime: clock.now() } as const;
    expect(real.appendDeliveryReceipt(receipt).ok).toBe(true);
    expect(real.updateOutgoingState(messageId, { state: "done" }).ok).toBe(true);

    const res = await app.inject({ method: "GET", url: "/status" });
    expect(res.statusCode).toBe(200);
    const body = res.json<{
      queues: { outgoing: { pending: number; done: number; rows: Array<{ state: string; receipts: unknown[] }> } };
    }>();
    expect(body.queues.outgoing).toMatchObject({ pending: 0, done: 1 });
    expect(body.queues.outgoing.rows[0]).toMatchObject({ state: "done", receipts: [receipt] });
    expect(res.body).not.toContain(SECRET);
    expect(res.body.toLowerCase()).not.toContain("delivered");
  });

  it("GET /status is 500 storage_error (retryable) when listPendingIncoming or getDeliveryReceipts fails", async () => {
    await post("/messages", { destinationNodeId: PEER_B, payload: 1 });
    fs.fail("listPendingIncoming", { always: true });
    expectEnvelope(await app.inject({ method: "GET", url: "/status" }), 500, "storage_error", true);
    fs.clearRules();
    fs.fail("getDeliveryReceipts", { always: true });
    expectEnvelope(await app.inject({ method: "GET", url: "/status" }), 500, "storage_error", true);
  });

  it("GET /status does not write to storage", async () => {
    await post("/messages", { destinationNodeId: PEER_B, payload: 1 });
    const before = snapshot();
    fs.resetCounts();
    await app.inject({ method: "GET", url: "/status" });
    expect(snapshot()).toBe(before);
    const writers = ["enqueueOutgoing", "enqueueIncoming", "appendDeliveryReceipt", "updateOutgoingState"] as const;
    for (const w of writers) expect(fs.callCount(w)).toBe(0);
  });

  it("an error response never contains key material or stack traces", async () => {
    fs.fail("enqueueOutgoing", { always: true, error: { kind: "io", path: "/secret/path/node.db", cause: "EACCES stack at x.ts:1" } });
    const res = await post("/messages", { destinationNodeId: PEER_B, payload: 1 });
    expectEnvelope(res, 500, "storage_error", true);
    expect(res.body).not.toContain("/secret/path");
    expect(res.body).not.toContain("EACCES");
    expect(res.body).not.toMatch(/privateKey|secretKey|\.ts:\d+|\bat \S+ \(/i);
  });
});
