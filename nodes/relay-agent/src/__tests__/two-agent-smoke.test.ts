import { readFile } from "node:fs/promises";
import { afterEach, describe, expect, it, vi } from "vitest";
import { validateBundle, validateDeliveryReceipt } from "@relaymesh/core";
import { startTwoAgents, type AgentName, type TwoAgents } from "./helpers/two-agents.js";

// Task 15.1 (Requirements 10.1, 10.2, 10.16): the single smoke run of the two-node scenario.
// Exactly one `it` in this file, per the workspace rule scope-24h. No browser-based test.
//
// "done" on A means only that B stored the Bundle and returned a hop-level receipt.

const PAYLOAD_MARKER = "SMOKE-PAYLOAD-MARKER-7f3a";

let harness: TwoAgents | undefined;

afterEach(async () => {
  await harness?.dispose();
  harness = undefined;
});

describe("two-agent smoke run", { timeout: 15_000 }, () => {
  it("stores a message created on A at B and settles A's row from B's hop receipt", async () => {
    // Evidence that the Bundle crossed the real HTTP boundary: B's Fastify records every POST /bundles response.
    const bundlePosts: Array<{ agent: AgentName; status: number }> = [];
    const h = await startTwoAgents({
      onAppCreated: (name, app) => {
        app.fastify.addHook("onResponse", async (request, reply) => {
          if (request.method === "POST" && request.url === "/bundles") {
            bundlePosts.push({ agent: name, status: reply.statusCode });
          }
        });
      },
    });
    harness = h;
    const { a, b } = h;

    // Two independent agents: distinct identities, ports and database files.
    expect(a.nodeId).not.toBe(b.nodeId);
    expect(a.port).not.toBe(b.port);
    expect(a.config.dbPath).not.toBe(b.config.dbPath);
    expect(a.config.neighbors).toEqual([{ nodeId: b.nodeId, url: `http://127.0.0.1:${b.port}` }]);
    expect(b.config.neighbors).toEqual([{ nodeId: a.nodeId, url: `http://127.0.0.1:${a.port}` }]);

    // POST /messages on A for B.
    const payload = { text: PAYLOAD_MARKER, n: 1 };
    const created = await h.createMessage(a, b.nodeId, payload);
    expect(created).toEqual({ messageId: created.messageId, state: "queued", nextHopNodeId: b.nodeId });
    const { messageId } = created;

    // A persisted the message (persistence, not the transient queue state).
    const bundleOnA = a.storage.getBundle(messageId);
    expect(bundleOnA.ok && bundleOnA.value).toBeTruthy();
    const outgoingOnA = a.storage.listOutgoing();
    expect(outgoingOnA.ok && outgoingOnA.value.some((r) => r.messageId === messageId)).toBe(true);

    // The real sender loop transmits over HTTP: wait (bounded) until A's GET /status reports the row as done.
    await vi.waitFor(
      async () => {
        const status = await h.status(a);
        expect(status.queues.outgoing.rows.find((r) => r.messageId === messageId)?.state).toBe("done");
      },
      { timeout: 10_000, interval: 20 },
    );

    // B persisted exactly one copy, equal to the Bundle created on A.
    const bundleA = a.storage.getBundle(messageId);
    const bundleB = b.storage.getBundle(messageId);
    if (!bundleA.ok || !bundleB.ok || bundleA.value === undefined || bundleB.value === undefined) {
      throw new Error("expected the Bundle on both A and B");
    }
    expect(bundleB.value).toEqual(bundleA.value);
    expect(validateBundle(bundleB.value).ok).toBe(true);
    expect(bundleB.value).toMatchObject({
      messageId,
      kind: "DATA",
      originNodeId: a.nodeId,
      destinationNodeId: b.nodeId,
      payload,
      priority: "NORMAL",
      hopCount: 0,
      hopLimit: 8,
    });
    expect(bundleB.value.expiresAt).toBe(bundleB.value.createdAt + 86_400_000);

    const incomingB = b.storage.listPendingIncoming();
    if (!incomingB.ok) throw new Error("listPendingIncoming failed on B");
    expect(incomingB.value.filter((r) => r.messageId === messageId)).toHaveLength(1);
    expect(incomingB.value).toHaveLength(1);

    // A holds exactly one hop receipt issued by B; B holds the same single stored receipt.
    const receiptsA = a.storage.getDeliveryReceipts(messageId);
    const receiptsB = b.storage.getDeliveryReceipts(messageId);
    if (!receiptsA.ok || !receiptsB.ok) throw new Error("getDeliveryReceipts failed");
    expect(receiptsA.value).toHaveLength(1);
    const receipt = receiptsA.value[0];
    expect(validateDeliveryReceipt(receipt).ok).toBe(true);
    expect(receipt).toMatchObject({ messageId, receiptType: "hop", issuingNodeId: b.nodeId });
    expect(receiptsB.value).toEqual(receiptsA.value);

    // A's sender-side settlement: row done, one forwarding history entry to B, ledger empty.
    const rowsA = a.storage.listOutgoing();
    if (!rowsA.ok) throw new Error("listOutgoing failed on A");
    expect(rowsA.value.filter((r) => r.messageId === messageId)).toMatchObject([
      { messageId, nextHopNodeId: b.nodeId, state: "done" },
    ]);
    const historyA = a.storage.getForwardingHistory(messageId);
    if (!historyA.ok) throw new Error("getForwardingHistory failed on A");
    expect(historyA.value).toHaveLength(1);
    expect(historyA.value[0]).toMatchObject({ messageId, forwardedToNodeId: b.nodeId });
    expect(a.app.ledger.entries()).toEqual([]);

    // GET /status on both agents.
    const statusA = await h.status(a);
    expect(statusA.queues.outgoing).toMatchObject({ pending: 0, in_flight: 0, done: 1, failed: 0 });
    expect(statusA.queues.outgoing.rows).toHaveLength(1);
    expect(statusA.queues.outgoing.rows[0]?.receipts).toEqual(receiptsA.value);
    const statusB = await h.status(b);
    expect(statusB.queues.incoming.pending).toBe(1);
    expect(statusB.queues.outgoing).toMatchObject({ pending: 0, in_flight: 0, done: 0, failed: 0 });

    // The Bundle really crossed HTTP: B's Fastify answered exactly one POST /bundles with 200, and A's Fastify none.
    expect(bundlePosts).toEqual([{ agent: "B", status: 200 }]);

    // Neither agent logged the payload or key material.
    for (const agent of [a, b]) {
      const key = JSON.parse(await readFile(agent.config.keyFilePath, "utf8")) as Record<string, unknown>;
      const logs = agent.logger.serialized();
      expect(logs).not.toContain(PAYLOAD_MARKER);
      for (const value of Object.values(key)) {
        if (typeof value === "string" && value.length >= 16) expect(logs).not.toContain(value);
      }
    }

    // Clean shutdown of both agents.
    expect(await h.stopAgent(a)).toBe(0);
    expect(await h.stopAgent(b)).toBe(0);
    expect(a.app.lastShutdownResult()).toEqual({ exitCode: 0, causes: [] });
    expect(b.app.lastShutdownResult()).toEqual({ exitCode: 0, causes: [] });
  });
});
