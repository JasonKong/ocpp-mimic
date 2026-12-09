import { describe, expect, it } from 'vitest';
import {
  describeWindow,
  heapFloor,
  heapWindows,
  STEADY_CHANGE,
  type HeapSample,
} from './heap-window.js';

const HOUR = 3_600_000;
/** A run's samples every 5 s, with `charging(t)` connectors charging and `heap(t)` bytes. */
const run = (
  durationMs: number,
  charging: (atS: number) => number,
  heap: (atS: number) => number = () => 100,
): HeapSample[] =>
  Array.from({ length: durationMs / 5000 + 1 }, (_, i) => ({
    at: i * 5000,
    charging: charging(i * 5),
    heap: heap(i * 5),
  }));

describe('heapWindows (#133)', () => {
  it('keeps the fixed window when occupancy is already steady after warm-up', () => {
    const w = heapWindows(
      run(HOUR, () => 500),
      HOUR,
    );
    expect(w.basis).toBe('steady');
    expect(w.warm).toEqual({ from: 600_000, to: 900_000 });
    expect(w.end).toEqual({ from: HOUR - 300_000, to: Infinity });
  });

  it('starts the window later while charging connectors are still rising', () => {
    // Filling up for 30 minutes (300 to 540), then steady.
    const filling = (atS: number) => (atS < 1800 ? 300 + (240 * atS) / 1800 : 540);
    const w = heapWindows(run(HOUR, filling), HOUR);
    expect(w.basis).toBe('steady');
    expect(w.warm.from).toBeGreaterThan(1800 * 1000 - 300_000);
    // The occupancy over the window changed by less than 5 %.
    const at = (ms: number) => filling(ms / 1000);
    expect(Math.abs(at(w.warm.to) - at(w.warm.from))).toBeLessThan(STEADY_CHANGE * 540);
    expect(w.warm.to).toBeLessThanOrEqual(w.end.from);
  });

  it('falls back to the fixed window when occupancy never settles in time', () => {
    const rising = (atS: number) => atS; // 0 to 3600, always rising fast
    const w = heapWindows(run(HOUR, rising), HOUR);
    expect(w.basis).toBe('fixed');
    expect(w.warm).toEqual({ from: 600_000, to: 900_000 });
  });

  it('scales the windows down for a short run', () => {
    const w = heapWindows(
      run(120_000, () => 10),
      120_000,
    );
    // A quarter of the run for warm-up, an eighth for a window.
    expect(w.warm).toEqual({ from: 30_000, to: 45_000 });
    expect(w.end.from).toBe(105_000);
  });

  it('finds the lowest heap in a window, and compares like the old fixed windows when steady', () => {
    const samples = run(
      HOUR,
      () => 500,
      (atS) => 100 + atS / 100,
    );
    const w = heapWindows(samples, HOUR);
    expect(heapFloor(samples, w.warm)).toBe(100 + 600 / 100);
    expect(heapFloor(samples, w.end)).toBe(100 + 3300 / 100);
    expect(heapFloor([], w.warm)).toBe(Infinity);
  });

  it('describes a window as minutes and seconds', () => {
    expect(describeWindow({ from: 600_000, to: 900_000 })).toBe('10:00-15:00');
    expect(describeWindow({ from: 3_300_000, to: Infinity })).toBe('55:00-end');
  });
});
