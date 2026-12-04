import type { Storage, StorageError } from "@relaymesh/core";

/** Every Storage method the wrapper can intercept. */
export type StorageMethodName = {
  [K in keyof Storage]: Storage[K] extends (...args: never[]) => unknown ? K : never;
}[keyof Storage];

export interface CallLogEntry {
  readonly method: StorageMethodName;
  /** 1-based call number for this method. */
  readonly call: number;
  readonly outcome: "real" | "failed" | "overridden";
}

export interface FailureRule {
  /** 1-based call numbers that fail. Omit together with `always` to fail the next call only. */
  calls?: readonly number[];
  /** Fail every call. */
  always?: boolean;
  /** Error returned as `{ ok: false, error }`. Defaults to an `io` error. For `close`, the error is thrown. */
  error?: StorageError;
}

export interface OverrideRule {
  /** 1-based call numbers whose result is replaced. The real method is not called. */
  calls: readonly number[];
  /** Result returned instead (for example `{ ok: true, value: { duplicate: true } }`). */
  result: unknown;
}

export interface FailingStorage {
  /** Use this wherever a Storage is expected. Delegates to the wrapped real Storage. */
  readonly storage: Storage;
  readonly real: Storage;
  /** Fail calls of `method` according to `rule`. Replaces any earlier failure rule for that method. */
  fail(method: StorageMethodName, rule?: FailureRule): void;
  /** Fail only the Nth (1-based) future-or-past-numbered call of `method`. */
  failNth(method: StorageMethodName, n: number, error?: StorageError): void;
  /** Replace the result of selected calls without touching the real storage. */
  override(method: StorageMethodName, rule: OverrideRule): void;
  clearRules(): void;
  /**
   * Run `hook` synchronously at the start of the Nth (1-based) call of `method`, before the call is logged or
   * executed. Storage is synchronous, so a hook is the way to act (call `drain`, `isActive`, ...) at a
   * precise point inside a running pass.
   */
  onCall(method: StorageMethodName, n: number, hook: () => void): void;
  /** Number of calls made so far for `method` (failed and overridden calls included). */
  callCount(method: StorageMethodName): number;
  /** Ordered log of all intercepted calls. */
  readonly log: readonly CallLogEntry[];
  /** Method names in call order, for ordering assertions. */
  methodOrder(): StorageMethodName[];
  resetCounts(): void;
}

const DEFAULT_ERROR: StorageError = { kind: "io", path: "failing-storage", cause: "injected failure" };

/**
 * Wrap a real Storage with per-method call counting and injectable failures.
 * Rules are keyed by call number, so tests are deterministic.
 */
export function createFailingStorage(real: Storage): FailingStorage {
  const counts = new Map<StorageMethodName, number>();
  const failRules = new Map<StorageMethodName, FailureRule>();
  const overrides = new Map<StorageMethodName, OverrideRule>();
  const log: CallLogEntry[] = [];
  const hooks: Array<{ method: StorageMethodName; n: number; hook: () => void }> = [];

  const intercept = (method: StorageMethodName, original: (...args: unknown[]) => unknown) =>
    (...args: unknown[]): unknown => {
      const call = (counts.get(method) ?? 0) + 1;
      counts.set(method, call);
      for (const h of hooks) if (h.method === method && h.n === call) h.hook();

      const override = overrides.get(method);
      if (override !== undefined && override.calls.includes(call)) {
        log.push({ method, call, outcome: "overridden" });
        return override.result;
      }

      const rule = failRules.get(method);
      if (rule !== undefined && (rule.always === true || (rule.calls ?? []).includes(call))) {
        log.push({ method, call, outcome: "failed" });
        const error = rule.error ?? DEFAULT_ERROR;
        if (method === "close") {
          throw new Error(`injected close failure: ${error.kind}`);
        }
        return { ok: false, error };
      }

      log.push({ method, call, outcome: "real" });
      return original(...args);
    };

  const storage = new Proxy(real, {
    get(target, prop, receiver): unknown {
      const value: unknown = Reflect.get(target, prop, receiver);
      if (typeof prop !== "string" || typeof value !== "function") return value;
      const original = (value as (...a: unknown[]) => unknown).bind(target);
      return intercept(prop as StorageMethodName, original);
    },
  });

  return {
    storage,
    real,
    fail(method, rule) {
      const effective: FailureRule = rule ?? { calls: [(counts.get(method) ?? 0) + 1] };
      failRules.set(method, effective);
    },
    failNth(method, n, error) {
      failRules.set(method, { calls: [n], ...(error !== undefined ? { error } : {}) });
    },
    override(method, rule) {
      overrides.set(method, rule);
    },
    clearRules() {
      failRules.clear();
      overrides.clear();
    },
    onCall(method, n, hook) {
      hooks.push({ method, n, hook });
    },
    callCount: (method) => counts.get(method) ?? 0,
    log,
    methodOrder: () => log.map((e) => e.method),
    resetCounts() {
      counts.clear();
      log.length = 0;
    },
  };
}
