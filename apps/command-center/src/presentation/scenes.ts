/**
 * Presentation scene data. Captions double as the narration script
 * (see buildNarrationScript), so edit wording here only.
 *
 * Honesty rules: nothing here claims multi-hop or end-to-end delivery is implemented.
 * A hop receipt means the next-hop neighbor stored the bundle.
 */

export type SceneId =
  | "problem"
  | "persistence"
  | "restoration"
  | "store-forward"
  | "hop-receipt"
  | "reliability"
  | "architecture";

/** "Live data" scenes include a panel fed by real GET /status data; "Illustrative" scenes are explanatory. */
export type SceneLabel = "Live data" | "Illustrative";

export interface Scene {
  id: SceneId;
  title: string;
  label: SceneLabel;
  caption: string;
}

export const SCENES: readonly Scene[] = [
  {
    id: "problem",
    title: "The Connectivity Problem",
    label: "Illustrative",
    caption:
      "Two relay nodes need to exchange information, but the link between them is unavailable. Most software stops working here. RelayMesh is built on the assumption that connectivity is opportunistic, not guaranteed.",
  },
  {
    id: "persistence",
    title: "Local Persistence",
    label: "Live data",
    caption:
      "A message is created at Node A and written to Node A's own SQLite database before any transmission is attempted. The outgoing queue is durable, so the message survives restarts while the link is down.",
  },
  {
    id: "restoration",
    title: "Connectivity Restoration",
    label: "Illustrative",
    caption:
      "The link becomes available. Node A did not lose anything while it waited. The stored message is now eligible to be sent to its neighbor.",
  },
  {
    id: "store-forward",
    title: "Store-and-Forward Delivery",
    label: "Live data",
    caption:
      "Node A transmits the bundle to Node B over HTTP. Node B validates it and stores it in its own database. Delivery is at-least-once, and Node B ignores duplicates by message identifier.",
  },
  {
    id: "hop-receipt",
    title: "Hop Receipt",
    label: "Live data",
    caption:
      "Node B returns a receipt, and Node A records it and settles the queue entry. This is a hop receipt: it proves the neighbor stored the bundle. It does not prove the message reached a final destination.",
  },
  {
    id: "reliability",
    title: "Engineering Reliability",
    label: "Illustrative",
    caption:
      "Implemented today: durable queues, restart recovery, retry with backoff, duplicate detection, schema validation, and signed node identities in the core package. The repository tests cover storage, validation, delivery between two agents, retries, restart recovery and shutdown. Test counts are not shown here because they are not measured by this dashboard.",
  },
  {
    id: "architecture",
    title: "Architecture and Future Work",
    label: "Illustrative",
    caption:
      "Today: independent relay agents, each with its own SQLite storage, a direct HTTP link to one neighbor, and a status API that this dashboard reads. Future work, not implemented yet: multi-hop forwarding, end-to-end acknowledgements, signing and encryption inside the delivery flow, and an application that consumes delivered messages.",
  },
];

export const SCENE_COUNT = SCENES.length;

/** Plain-text narration script, one block per scene, suitable for pasting into a voice tool. */
export function buildNarrationScript(scenes: readonly Scene[] = SCENES): string {
  return scenes.map((s, i) => `Scene ${i + 1}: ${s.title}\n${s.caption}`).join("\n\n");
}

export const IMPLEMENTED_FEATURES: readonly string[] = [
  "Durable SQLite outgoing and incoming queues",
  "Restart recovery of pending work",
  "Retry with backoff and expiry handling",
  "Duplicate detection by message ID",
  "Runtime validation of bundles and requests",
  "Hop receipts recorded and settled at the sender",
];

export const FUTURE_FEATURES: readonly string[] = [
  "Multi-hop forwarding",
  "End-to-end acknowledgements",
  "Signing and encryption in the delivery flow",
  "Application consumer of delivered messages",
];
