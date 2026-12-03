/** Public entry point of @relaymesh/core. */
export const CORE_PACKAGE_NAME = "@relaymesh/core";

// Protocol: schemas and types
export {
  PrioritySchema,
  NodeIdSchema,
  MessageIdSchema,
  VersionVectorSchema,
  JsonValueSchema,
  BundleKindSchema,
  BundleSchema,
  DeliveryReceiptSchema,
  NeighborRecordSchema,
  ApplicationEventSchema,
  ForwardingHistoryEntrySchema,
} from "./protocol/schemas.js";
export type {
  Priority,
  NodeId,
  MessageId,
  VersionVector,
  JsonValue,
  BundleKind,
  Bundle,
  DeliveryReceipt,
  NeighborRecord,
  ApplicationEvent,
  ForwardingHistoryEntry,
} from "./protocol/schemas.js";

// Protocol: validators
export {
  validateBundle,
  validateNodeId,
  validateDeliveryReceipt,
  validateNeighborRecord,
  validateApplicationEvent,
  validateVersionVector,
} from "./protocol/validator.js";
export type { ValidationIssue, ValidationError, ValidationResult } from "./protocol/validator.js";

// Protocol: canonical printing and signable bytes
export { canonicalJson, printBundle, signableBytes } from "./protocol/pretty-print.js";

// Protocol: version vectors
export { compareVersionVectors, incrementVersionVector } from "./protocol/version-vector.js";
export type { VectorComparison } from "./protocol/version-vector.js";

// Identity (identityFromSeed and getIdentitySeed are module-internal)
export { generateIdentity } from "./identity/identity.js";
export type { NodeIdentity } from "./identity/identity.js";
export { saveIdentity, loadIdentity } from "./identity/key-file.js";
export type {
  IdentityError,
  SaveIdentityError,
  SaveIdentityResult,
  LoadIdentityResult,
} from "./identity/key-file.js";

// Storage
export { openStorage } from "./storage/storage.js";
export type { StorageError, StorageResult } from "./storage/errors.js";
export type {
  Storage,
  OpenStorageOptions,
  OutgoingState,
  OutgoingQueueRow,
  OutgoingStatePatch,
  IncomingQueueRow,
} from "./storage/types.js";
