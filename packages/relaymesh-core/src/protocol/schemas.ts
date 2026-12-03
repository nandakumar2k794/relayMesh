import { z } from "zod";

/** Message priority levels, highest first. */
export const PrioritySchema = z.enum(["CRITICAL", "HIGH", "NORMAL", "LOW"]);
export type Priority = z.infer<typeof PrioritySchema>;

/** Node identifier: lowercase hex encoding of a 32-byte Ed25519 public key. */
export const NodeIdSchema = z.string().regex(/^[0-9a-f]{64}$/, "must be 64 lowercase hexadecimal characters");
export type NodeId = z.infer<typeof NodeIdSchema>;

/** Globally unique bundle identifier (UUID). */
export const MessageIdSchema = z.string().uuid();
export type MessageId = z.infer<typeof MessageIdSchema>;

/** Map from NodeId to a non-negative integer counter. */
export const VersionVectorSchema = z.record(NodeIdSchema, z.number().int().nonnegative());
export type VersionVector = z.infer<typeof VersionVectorSchema>;

export type JsonValue =
  | null
  | boolean
  | number
  | string
  | JsonValue[]
  | { [key: string]: JsonValue };

/** Recursive JSON value schema. Numbers must be finite. */
export const JsonValueSchema: z.ZodType<JsonValue> = z.lazy(() =>
  z.union([
    z.null(),
    z.boolean(),
    z.number().finite(),
    z.string(),
    z.array(JsonValueSchema),
    z.record(z.string(), JsonValueSchema),
  ]),
);

export const BundleKindSchema = z.enum(["DATA", "ACK"]);
export type BundleKind = z.infer<typeof BundleKindSchema>;

/**
 * Protocol message envelope. `signature` is only type-checked here;
 * signing and verification are out of scope for this phase.
 */
export const BundleSchema = z
  .strictObject({
    messageId: MessageIdSchema,
    originNodeId: NodeIdSchema,
    destinationNodeId: NodeIdSchema,
    priority: PrioritySchema,
    createdAt: z.number().int().nonnegative(),
    expiresAt: z.number().int().nonnegative(),
    hopLimit: z.number().int().nonnegative(),
    hopCount: z.number().int().nonnegative(),
    payload: JsonValueSchema,
    kind: BundleKindSchema.default("DATA"),
    ackFor: MessageIdSchema.optional(),
    signature: z.string().optional(),
  })
  .superRefine((bundle, ctx) => {
    if (bundle.expiresAt <= bundle.createdAt) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ["expiresAt"],
        message: "expiresAt must be greater than createdAt",
      });
    }
    if (bundle.hopCount > bundle.hopLimit) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ["hopCount"],
        message: "hopCount must not exceed hopLimit",
      });
    }
    if (bundle.kind === "ACK" && bundle.ackFor === undefined) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ["ackFor"],
        message: "ackFor is required when kind is ACK",
      });
    }
    if (bundle.kind === "DATA" && bundle.ackFor !== undefined) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ["ackFor"],
        message: "ackFor is not allowed when kind is DATA",
      });
    }
  });
export type Bundle = z.infer<typeof BundleSchema>;

/** Hop-level or end-to-end delivery receipt. */
export const DeliveryReceiptSchema = z.strictObject({
  messageId: MessageIdSchema,
  receiptType: z.enum(["hop", "destination"]),
  issuingNodeId: NodeIdSchema,
  receiptTime: z.number().int().nonnegative(),
});
export type DeliveryReceipt = z.infer<typeof DeliveryReceiptSchema>;

export const NeighborRecordSchema = z.strictObject({
  nodeId: NodeIdSchema,
  lastSeenAt: z.number().int().nonnegative().optional(),
});
export type NeighborRecord = z.infer<typeof NeighborRecordSchema>;

export const ApplicationEventSchema = z.strictObject({
  eventId: z.string().uuid(),
  recordId: z.string().min(1),
  originNodeId: NodeIdSchema,
  payload: JsonValueSchema,
  versionVector: VersionVectorSchema,
});
export type ApplicationEvent = z.infer<typeof ApplicationEventSchema>;

/** One forwarding record for a bundle. Shared with the storage module. */
export const ForwardingHistoryEntrySchema = z.strictObject({
  messageId: MessageIdSchema,
  forwardedToNodeId: NodeIdSchema,
  forwardTime: z.number().int().nonnegative(),
});
export type ForwardingHistoryEntry = z.infer<typeof ForwardingHistoryEntrySchema>;
