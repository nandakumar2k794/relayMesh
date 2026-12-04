import {
  openStorage,
  type Bundle,
  type DeliveryReceipt,
  type ForwardingHistoryEntry,
  type NodeId,
  type OutgoingQueueRow,
  type Storage,
} from "@relaymesh/core";
import { createNeighborRegistry } from "../../neighbor-registry.js";
import { OutcomeLedger } from "../../outcome-ledger.js";
import { SenderLoop, type SenderConfig } from "../../sender-loop.js";
import type { TransportResult, sendBundle } from "../../transport.js";
import { fakeNodeId, makeBundle, makeReceipt, type BundleOptions } from "./bundles.js";
import { createFailingStorage, type FailingStorage } from "./failing-storage.js";
import { createManualClock, type ManualClock } from "./manual-clock.js";
import { createRecordingLogger, type RecordingLogger } from "./recording-logger.js";
import { createTempDir, type TempDir } from "./temp.js";

export const LOCAL = fakeNodeId(1);
export const PEER_B = fakeNodeId(2);
export const PEER_C = fakeNodeId(3);
export const STRANGER = fakeNodeId(9);
export const SECRET_PAYLOAD = "DISTINCTIVE-PAYLOAD-4f2e";

export const DEFAULT_SENDER_CONFIG: SenderConfig = {
  sendTimeoutMs: 5000,
  pollIntervalMs: 1000,
  backoffBaseMs: 1000,
  backoffMaxMs: 60_000,
  maxAttempts: 8,
};

export interface TransportCall {
  readonly bundle: Bundle;
  readonly url: string;
  readonly neighborNodeId: NodeId;
  /** Options the loop passed to the transport (timeout and `shutdownSignal`). */
  readonly opts?: Parameters<typeof sendBundle>[3];
}

export type TransportBehavior = (call: TransportCall) => TransportResult | Promise<TransportResult>;

export interface SenderHarness {
  readonly dir: TempDir;
  readonly real: Storage;
  readonly fs: FailingStorage;
  readonly ledger: OutcomeLedger;
  readonly logger: RecordingLogger;
  readonly clock: ManualClock;
  readonly loop: SenderLoop;
  readonly calls: TransportCall[];
  /** Replace the transport behavior. The default returns a valid hop receipt from the addressed neighbor. */
  setTransport(behavior: TransportBehavior): void;
  /** Enqueue a pending outgoing row and return its Bundle. */
  enqueue(options?: Partial<BundleOptions> & { nextHop?: NodeId }): Bundle;
  row(bundle: Bundle): OutgoingQueueRow;
  receipts(bundle: Bundle): DeliveryReceipt[];
  history(bundle: Bundle): ForwardingHistoryEntry[];
  callsFor(bundle: Bundle): TransportCall[];
  cleanup(): Promise<void>;
}

export interface SenderHarnessOptions {
  config?: Partial<SenderConfig>;
  /** Neighbors in the registry. Defaults to PEER_B only. */
  neighbors?: readonly NodeId[];
}

export function okFrom(call: TransportCall, duplicate = false): TransportResult {
  return {
    ok: true,
    receipt: makeReceipt({ messageId: call.bundle.messageId, issuingNodeId: call.neighborNodeId }),
    duplicate,
  };
}

/** Real temp-file SQLite, failing-storage wrapper, manual clock, recording logger and a scripted transport. */
export async function createSenderHarness(options: SenderHarnessOptions = {}): Promise<SenderHarness> {
  const dir = await createTempDir();
  const opened = openStorage({ path: dir.file("node.db"), localNodeId: LOCAL });
  if (!opened.ok) throw new Error(`openStorage failed: ${opened.error.kind}`);
  const real = opened.value;
  const fs = createFailingStorage(real);
  const ledger = new OutcomeLedger();
  const logger = createRecordingLogger();
  // Core stamps `next_attempt_at` with the wall clock when a row is enqueued, so the manual clock starts
  // just after the wall clock to make freshly enqueued rows due.
  const clock = createManualClock(Date.now() + 60_000);
  const calls: TransportCall[] = [];
  let behavior: TransportBehavior = (call) => okFrom(call);

  const transport: typeof sendBundle = async (bundle, url, neighborNodeId, opts) => {
    const call: TransportCall = { bundle, url, neighborNodeId, opts };
    calls.push(call);
    return behavior(call);
  };

  const neighborIds = options.neighbors ?? [PEER_B];
  const loop = new SenderLoop({
    storage: fs.storage,
    neighbors: createNeighborRegistry(neighborIds.map((nodeId) => ({ nodeId, url: `http://neighbor-${nodeId.slice(-2)}.invalid` }))),
    ledger,
    transport,
    clock: clock.now,
    config: { ...DEFAULT_SENDER_CONFIG, ...options.config },
    log: logger,
  });

  const unwrap = <T>(result: { ok: true; value: T } | { ok: false; error: { kind: string } }, what: string): T => {
    if (!result.ok) throw new Error(`${what} failed: ${result.error.kind}`);
    return result.value;
  };

  return {
    dir,
    real,
    fs,
    ledger,
    logger,
    clock,
    loop,
    calls,
    setTransport(next) {
      behavior = next;
    },
    enqueue(opts = {}) {
      const { nextHop = PEER_B, ...bundleOptions } = opts;
      const bundle = makeBundle({
        originNodeId: LOCAL,
        destinationNodeId: nextHop,
        createdAt: clock.now(),
        payload: { text: SECRET_PAYLOAD },
        ...bundleOptions,
      });
      unwrap(real.enqueueOutgoing(bundle, nextHop), "enqueueOutgoing");
      return bundle;
    },
    row(bundle) {
      const found = unwrap(real.listOutgoing(), "listOutgoing").find((r) => r.messageId === bundle.messageId);
      if (found === undefined) throw new Error("row missing");
      return found;
    },
    receipts: (bundle) => unwrap(real.getDeliveryReceipts(bundle.messageId), "getDeliveryReceipts"),
    history: (bundle) => unwrap(real.getForwardingHistory(bundle.messageId), "getForwardingHistory"),
    callsFor: (bundle) => calls.filter((c) => c.bundle.messageId === bundle.messageId),
    async cleanup() {
      real.close();
      await dir.cleanup();
    },
  };
}
