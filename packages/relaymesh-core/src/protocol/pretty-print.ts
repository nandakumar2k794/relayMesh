import type { Bundle, JsonValue } from "./schemas.js";

function canonicalize(value: JsonValue): JsonValue {
  if (Array.isArray(value)) {
    return value.map(canonicalize);
  }
  if (value !== null && typeof value === "object") {
    const sorted: { [key: string]: JsonValue } = {};
    for (const key of Object.keys(value).sort()) {
      const child = value[key];
      // Absent optional fields are dropped, as JSON.stringify would do.
      if (child !== undefined) {
        sorted[key] = canonicalize(child);
      }
    }
    return sorted;
  }
  return value;
}

/** Serializes a JSON value with object keys sorted ascending at every depth. Array order is kept. */
export function canonicalJson(value: JsonValue): string {
  return JSON.stringify(canonicalize(value));
}

function bundleAsJson(bundle: Bundle): JsonValue {
  // Bundle's fields are all JSON-compatible; optional fields may be undefined and are dropped.
  return bundle as unknown as JsonValue;
}

/** Canonical JSON of the whole Bundle. */
export function printBundle(bundle: Bundle): string {
  return canonicalJson(bundleAsJson(bundle));
}

/**
 * UTF-8 bytes of the canonical JSON of the Bundle without `signature` and `hopCount`.
 * `hopCount` changes at every relay hop, so it must not be covered by an origin signature.
 */
export function signableBytes(bundle: Bundle): Uint8Array {
  const { signature: _signature, hopCount: _hopCount, ...rest } = bundle;
  return new TextEncoder().encode(canonicalJson(bundleAsJson(rest as Bundle)));
}
