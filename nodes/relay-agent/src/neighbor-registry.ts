import type { NodeId } from "@relaymesh/core";

export interface NeighborConfig {
  nodeId: NodeId;
  url: string;
}

/** In-memory map of configured Neighbors. URLs are never persisted. */
export interface NeighborRegistry {
  get(nodeId: NodeId): NeighborConfig | undefined;
  all(): NeighborConfig[];
}

export function createNeighborRegistry(neighbors: readonly NeighborConfig[]): NeighborRegistry {
  const map = new Map<NodeId, NeighborConfig>();
  for (const neighbor of neighbors) {
    map.set(neighbor.nodeId, { nodeId: neighbor.nodeId, url: neighbor.url });
  }
  return {
    get: (nodeId) => {
      const found = map.get(nodeId);
      return found === undefined ? undefined : { ...found };
    },
    all: () => Array.from(map.values(), (n) => ({ ...n })),
  };
}
