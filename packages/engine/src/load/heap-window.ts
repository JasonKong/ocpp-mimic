/**
 * Which stretches of a load run the heap threshold compares (#133). The heap floor
 * of a window after warm-up is compared with the floor of the last window. While the
 * fleet is still filling up, sessions are added and the heap grows without a leak, so
 * the first window starts once the number of charging connectors has stopped rising.
 */

export interface HeapSample {
  /** Milliseconds since the run started. */
  at: number;
  heap: number;
  /** Connectors charging at that moment. */
  charging: number;
}

export interface HeapWindows {
  /** The window after warm-up, in milliseconds since the start. */
  warm: { from: number; to: number };
  /** The last window. */
  end: { from: number; to: number };
  /**
   * `steady`: the first window starts where the number of charging connectors changed by
   * less than STEADY_CHANGE over one window. `fixed`: it starts after the fixed warm-up,
   * because occupancy never settled early enough for a window to fit.
   */
  basis: 'steady' | 'fixed';
}

/** The change in charging connectors over a window below which occupancy counts as steady. */
export const STEADY_CHANGE = 0.05;

/** The windows of a run of `durationMs`, from its samples. */
export function heapWindows(samples: readonly HeapSample[], durationMs: number): HeapWindows {
  const fixedFrom = Math.min(600_000, durationMs / 4);
  const window = Math.min(300_000, durationMs / 8);
  const end = { from: durationMs - window, to: Infinity };
  const fixed: HeapWindows = {
    warm: { from: fixedFrom, to: fixedFrom + window },
    end,
    basis: 'fixed',
  };
  const chargingAt = (at: number) => samples.filter((s) => s.at <= at).at(-1)?.charging ?? 0;
  // The latest start that leaves the window clear of the last one.
  const latest = durationMs - 2 * window;
  for (const sample of samples) {
    if (sample.at < fixedFrom) continue;
    if (sample.at > latest) break;
    const before = chargingAt(sample.at);
    const after = chargingAt(sample.at + window);
    if (Math.abs(after - before) < STEADY_CHANGE * Math.max(before, after, 1)) {
      return {
        warm: { from: sample.at, to: sample.at + window },
        end,
        basis: 'steady',
      };
    }
  }
  return fixed;
}

/** The lowest heap in a window; Infinity when no sample falls in it. */
export const heapFloor = (
  samples: readonly HeapSample[],
  window: { from: number; to: number },
): number =>
  Math.min(
    ...samples.filter((s) => s.at >= window.from && s.at <= window.to).map((s) => s.heap),
    Infinity,
  );

const minutes = (ms: number) => {
  const total = Math.round(ms / 1000);
  return `${Math.floor(total / 60)}:${String(total % 60).padStart(2, '0')}`;
};

/** A window as `10:00-15:00`. */
export const describeWindow = (window: { from: number; to: number }): string =>
  `${minutes(window.from)}-${Number.isFinite(window.to) ? minutes(window.to) : 'end'}`;
