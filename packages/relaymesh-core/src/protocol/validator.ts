import { z } from "zod";
import {
  ApplicationEventSchema,
  BundleSchema,
  DeliveryReceiptSchema,
  NeighborRecordSchema,
  NodeIdSchema,
  VersionVectorSchema,
  type ApplicationEvent,
  type Bundle,
  type DeliveryReceipt,
  type NeighborRecord,
  type NodeId,
  type VersionVector,
} from "./schemas";

export interface ValidationIssue {
  path: string;
  message: string;
}

export interface ValidationError {
  kind: "validation";
  issues: ValidationIssue[];
}

export type ValidationResult<T> = { ok: true; value: T } | { ok: false; error: ValidationError };

function formatPath(path: ReadonlyArray<string | number>): string {
  return path.join(".");
}

function validateWith<T>(schema: z.ZodType<T, z.ZodTypeDef, unknown>, input: unknown): ValidationResult<T> {
  try {
    const result = schema.safeParse(input);
    if (result.success) {
      return { ok: true, value: result.data };
    }
    const issues: ValidationIssue[] = result.error.issues.flatMap((issue) => {
      if (issue.code === "unrecognized_keys") {
        return issue.keys.map((key) => ({
          path: formatPath([...issue.path, key]),
          message: `Unrecognized key: "${key}"`,
        }));
      }
      return [{ path: formatPath(issue.path), message: issue.message }];
    });
    return { ok: false, error: { kind: "validation", issues } };
  } catch (cause) {
    // Defensive: validation must never throw (e.g. hostile getters or proxies).
    const message = cause instanceof Error ? cause.message : String(cause);
    return { ok: false, error: { kind: "validation", issues: [{ path: "", message }] } };
  }
}

export function validateBundle(input: unknown): ValidationResult<Bundle> {
  return validateWith<Bundle>(BundleSchema, input);
}

export function validateNodeId(input: unknown): ValidationResult<NodeId> {
  return validateWith<NodeId>(NodeIdSchema, input);
}

export function validateDeliveryReceipt(input: unknown): ValidationResult<DeliveryReceipt> {
  return validateWith<DeliveryReceipt>(DeliveryReceiptSchema, input);
}

export function validateNeighborRecord(input: unknown): ValidationResult<NeighborRecord> {
  return validateWith<NeighborRecord>(NeighborRecordSchema, input);
}

export function validateApplicationEvent(input: unknown): ValidationResult<ApplicationEvent> {
  return validateWith<ApplicationEvent>(ApplicationEventSchema, input);
}

export function validateVersionVector(input: unknown): ValidationResult<VersionVector> {
  return validateWith<VersionVector>(VersionVectorSchema, input);
}
