/** Deterministic clock for tests. Time only moves through `advance` and `set`. */
export interface ManualClock {
  /** Current time in epoch milliseconds. Usable as an injectable `now` function. */
  now(): number;
  advance(ms: number): number;
  set(ms: number): void;
}

export const DEFAULT_CLOCK_START = 1_700_000_000_000;

export function createManualClock(start: number = DEFAULT_CLOCK_START): ManualClock {
  let current = start;
  return {
    now: () => current,
    advance(ms: number): number {
      if (!Number.isFinite(ms) || ms < 0) {
        throw new RangeError("advance requires a non-negative finite number of milliseconds");
      }
      current += ms;
      return current;
    },
    set(ms: number): void {
      current = ms;
    },
  };
}
