import type { NodeId, VersionVector } from "./schemas.js";

export type VectorComparison = "equal" | "before" | "after" | "concurrent";

/**
 * Compares two version vectors. An absent key counts as 0.
 * Detection only: no merge or resolution logic.
 */
export function compareVersionVectors(a: VersionVector, b: VersionVector): VectorComparison {
  let aLess = false;
  let aGreater = false;
  const keys = new Set([...Object.keys(a), ...Object.keys(b)]);
  for (const key of keys) {
    const av = a[key] ?? 0;
    const bv = b[key] ?? 0;
    if (av < bv) aLess = true;
    else if (av > bv) aGreater = true;
  }
  if (aLess && aGreater) return "concurrent";
  if (aLess) return "before";
  if (aGreater) return "after";
  return "equal";
}

/** Returns a new vector with the counter for `nodeId` increased by one. Does not mutate the input. */
export function incrementVersionVector(vector: VersionVector, nodeId: NodeId): VersionVector {
  return { ...vector, [nodeId]: (vector[nodeId] ?? 0) + 1 };
}
