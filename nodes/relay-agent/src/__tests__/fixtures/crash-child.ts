import { writeSync } from "node:fs";
import { openStorage } from "@relaymesh/core";
import { createApp } from "../../app.js";
import { createFailingStorage } from "../helpers/failing-storage.js";

/**
 * Child-process fixture for restart-recovery.test.ts (task 15.4). It is NOT a test and is never imported by
 * one: the test spawns it with `node --import tsx crash-child.ts` and kills it with SIGKILL.
 *
 * It runs the real `createApp` on the database and key file given by the environment, with the real HTTP
 * transport against the stub neighbor of the parent test. When the first send succeeds it freezes the whole
 * process (a synchronous `Atomics.wait`, so no timer, no I/O callback and no further storage call can run)
 * at an exact point of the success Settlement, announces that point on stdout, and waits to be killed:
 *
 * - `RM_CRASH_POINT=after-receipt`: frozen at the start of the first `appendForwardingHistory` call, so
 *   Receipt_Persistence is committed and History_Persistence is not.
 * - `RM_CRASH_POINT=after-history`: frozen at the start of the second `updateOutgoingState` call (the first
 *   is the `in_flight` mark), so History_Persistence is committed and the `done` State_Update is not.
 *
 * Environment: RM_DB, RM_KEY, RM_NEIGHBOR_ID, RM_NEIGHBOR_URL, RM_CRASH_POINT. No key material is read here
 * or printed. Stdout carries only the marker lines `started`, `receipt-persisted` and `history-persisted`.
 */

const FREEZE_LIMIT_MS = 120_000;
const WATCHDOG_MS = 180_000;

function need(name: string): string {
  const value = process.env[name];
  if (value === undefined || value === "") {
    process.stderr.write(`crash-child: missing ${name}\n`);
    process.exit(64);
  }
  return value;
}

/** Synchronous write to fd 1, so the marker leaves the process before the freeze. */
function announce(marker: string): void {
  try {
    writeSync(1, `${marker}\n`);
  } catch {
    process.stdout.write(`${marker}\n`);
  }
}

/** Blocks this thread. Only SIGKILL (or the safety limit) ends it. */
function freeze(): never {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, FREEZE_LIMIT_MS);
  process.exit(3);
}

async function main(): Promise<void> {
  const crashPoint = need("RM_CRASH_POINT");
  if (crashPoint !== "after-receipt" && crashPoint !== "after-history") {
    process.stderr.write("crash-child: invalid RM_CRASH_POINT\n");
    process.exit(64);
  }
  const config = {
    port: 0,
    dbPath: need("RM_DB"),
    keyFilePath: need("RM_KEY"),
    neighbors: [{ nodeId: need("RM_NEIGHBOR_ID"), url: need("RM_NEIGHBOR_URL") }],
    sendTimeoutMs: 5000,
    pollIntervalMs: 20,
    backoffBaseMs: 1000,
    backoffMaxMs: 60_000,
    maxAttempts: 8,
    shutdownTimeoutMs: 1000,
  };

  const logger = {
    info: (): void => undefined,
    warn: (message: string): void => void process.stderr.write(`warn ${message}\n`),
    error: (message: string): void => void process.stderr.write(`error ${message}\n`),
  };

  const created = await createApp(config, {
    host: "127.0.0.1",
    logger,
    openStorage: (opts) => {
      const opened = openStorage(opts);
      if (!opened.ok) return opened;
      const wrapped = createFailingStorage(opened.value);
      if (crashPoint === "after-receipt") {
        wrapped.onCall("appendForwardingHistory", 1, () => {
          announce("receipt-persisted");
          freeze();
        });
      } else {
        wrapped.onCall("updateOutgoingState", 2, () => {
          announce("history-persisted");
          freeze();
        });
      }
      return { ok: true, value: wrapped.storage };
    },
  });
  if (!created.ok) {
    process.stderr.write(`crash-child: createApp failed: ${created.error}\n`);
    process.exit(1);
  }
  const started = await created.app.start();
  if (!started.ok) {
    process.stderr.write(`crash-child: start failed: ${started.error}\n`);
    process.exit(1);
  }
  announce("started");
  // Safety net if the parent test dies without killing this process.
  setTimeout(() => process.exit(3), WATCHDOG_MS);
}

main().catch((error: unknown) => {
  process.stderr.write(`crash-child: ${error instanceof Error ? error.name : "unknown error"}\n`);
  process.exit(1);
});
