import fc from "fast-check";
import type {
  Bundle,
  JsonValue,
  MessageId,
  NodeId,
  Priority,
  VersionVector,
} from "../protocol/schemas.js";

/** 64 lowercase hex characters. */
export const nodeIdArb: fc.Arbitrary<NodeId> = fc.hexaString({ minLength: 64, maxLength: 64 }).map((s) => s.toLowerCase());

/** UUID message identifier. */
export const messageIdArb: fc.Arbitrary<MessageId> = fc.uuid();

/** Version vector with a small number of nodes and non-negative integer counters. */
export const versionVectorArb: fc.Arbitrary<VersionVector> = fc
  .array(fc.tuple(nodeIdArb, fc.integer({ min: 0, max: 1000 })), { maxLength: 5 })
  .map((entries) => {
    const vector: VersionVector = {};
    for (const [nodeId, counter] of entries) {
      vector[nodeId] = counter;
    }
    return vector;
  });

const jsonKeyArb: fc.Arbitrary<string> = fc.string({ maxLength: 8 }).filter((k) => k !== "__proto__");

const jsonNumberArb: fc.Arbitrary<number> = fc.oneof(
  fc.integer(),
  fc.double({ noNaN: true, noDefaultInfinity: true }),
).map((n) => (Object.is(n, -0) ? 0 : n));

/** Nested JSON values. Numbers are finite and never negative zero, so JSON round trips are exact. */
export const jsonValueArb: fc.Arbitrary<JsonValue> = fc.letrec<{ json: JsonValue }>((tie) => ({
  json: fc.oneof(
    { depthSize: "small", maxDepth: 3 },
    fc.constant(null),
    fc.boolean(),
    jsonNumberArb,
    fc.string({ maxLength: 16 }),
    fc.array(tie("json"), { maxLength: 4 }),
    fc.dictionary(jsonKeyArb, tie("json"), { maxKeys: 4 }),
  ),
})).json;

/** Valid Bundle: expiresAt > createdAt, hopCount <= hopLimit, DATA without ackFor, ACK with ackFor. */
export const bundleArb: fc.Arbitrary<Bundle> = fc
  .record({
    messageId: messageIdArb,
    originNodeId: nodeIdArb,
    destinationNodeId: nodeIdArb,
    priority: fc.constantFrom<Priority[]>("CRITICAL", "HIGH", "NORMAL", "LOW"),
    createdAt: fc.integer({ min: 0, max: 2 ** 40 }),
    ttl: fc.integer({ min: 1, max: 2 ** 30 }),
    hopLimit: fc.integer({ min: 0, max: 32 }),
    hopFraction: fc.double({ min: 0, max: 1, noNaN: true }),
    payload: jsonValueArb,
    ackFor: fc.option(messageIdArb, { nil: undefined }),
    signature: fc.option(fc.base64String({ minLength: 4, maxLength: 88 }), { nil: undefined }),
  })
  .map((r): Bundle => {
    const hopCount = Math.min(r.hopLimit, Math.floor(r.hopFraction * (r.hopLimit + 1)));
    const base = {
      messageId: r.messageId,
      originNodeId: r.originNodeId,
      destinationNodeId: r.destinationNodeId,
      priority: r.priority,
      createdAt: r.createdAt,
      expiresAt: r.createdAt + r.ttl,
      hopLimit: r.hopLimit,
      hopCount,
      payload: r.payload,
      ...(r.signature !== undefined ? { signature: r.signature } : {}),
    };
    return r.ackFor === undefined
      ? { ...base, kind: "DATA" }
      : { ...base, kind: "ACK", ackFor: r.ackFor };
  });
