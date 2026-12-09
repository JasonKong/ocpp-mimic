import { describe, expect, it } from 'vitest';
import { clusterEvs, evOfSession, type MeterEntry, type SessionEv } from './calibrate-evs.js';

const sampled = (
  soc: number,
  wh: number,
  extra: Record<string, unknown>[] = [],
): Record<string, unknown>[] => [
  { measurand: 'SoC', value: String(soc), unit: 'Percent' },
  { measurand: 'Energy.Active.Import.Register', value: String(wh), unit: 'Wh' },
  ...extra,
];
const at = (minutes: number) => Date.UTC(2026, 0, 1, 0, minutes);

describe('evOfSession', () => {
  it('works out the initial SoC, the capacity from energy over the SoC change, power and phases', () => {
    const entries: MeterEntry[] = [
      {
        at: at(0),
        values: sampled(30, 1000, [
          { measurand: 'Power.Active.Import', value: '10500', unit: 'W' },
          { measurand: 'Current.Import', value: '15.2', unit: 'A', phase: 'L1' },
          { measurand: 'Current.Import', value: '15.1', unit: 'A', phase: 'L2' },
          { measurand: 'Current.Import', value: '15.0', unit: 'A', phase: 'L3' },
        ]),
      },
      {
        at: at(30),
        values: sampled(50, 13_000, [
          { measurand: 'Power.Active.Import', value: '11', unit: 'kW' },
        ]),
      },
    ];
    // 12 kWh for 20 points of SoC: a 60 kWh battery.
    expect(evOfSession(entries)).toEqual({
      initialSoc: 30,
      capacityKWh: 60,
      maxPowerW: 11_000,
      phases: 3,
    });
  });

  it('reads the 2.x shape (unitOfMeasure, numbers) and a single phase', () => {
    const entries: MeterEntry[] = [
      {
        at: at(0),
        values: [
          { measurand: 'SoC', value: 20, unitOfMeasure: { unit: 'Percent' } },
          { measurand: 'Energy.Active.Import.Register', value: 5, unitOfMeasure: { unit: 'kWh' } },
          { measurand: 'Current.Import', value: 32, phase: 'L1-N' },
          { measurand: 'Current.Import', value: 0.1, phase: 'L2-N' },
        ],
      },
      {
        at: at(20),
        values: [
          { measurand: 'SoC', value: 40, unitOfMeasure: { unit: 'Percent' } },
          { measurand: 'Energy.Active.Import.Register', value: 13, unitOfMeasure: { unit: 'kWh' } },
        ],
      },
    ];
    expect(evOfSession(entries)).toEqual({ initialSoc: 20, capacityKWh: 40, phases: 1 });
  });

  it('tells the phases from power over current when the currents carry no phase', () => {
    const at2 = (power: number, amps: number): MeterEntry[] =>
      [0, 10].map((minutes, i) => ({
        at: at(minutes),
        values: sampled(30 + i * 5, 1000 + i * 3000, [
          { measurand: 'Power.Active.Import', value: String(power), unit: 'W' },
          { measurand: 'Current.Import', value: String(amps), unit: 'A' },
        ]),
      }));
    // 7.36 kW at 32 A on 230 V is one phase; 11 kW at 15.9 A is three.
    expect(evOfSession(at2(7360, 32))?.phases).toBe(1);
    expect(evOfSession(at2(11_000, 15.9))?.phases).toBe(3);
  });

  it('needs two SoC samples, and a SoC change before it states a capacity', () => {
    expect(evOfSession([{ at: at(0), values: sampled(30, 0) }])).toBeUndefined();
    const flat = evOfSession([
      { at: at(0), values: sampled(30, 0) },
      { at: at(10), values: sampled(31, 500) },
    ]);
    expect(flat).toEqual({ initialSoc: 30 });
  });

  it('ignores a SoC outside 0 to 100, and samples without an energy register for the capacity', () => {
    expect(
      evOfSession([
        { at: at(0), values: sampled(140, 0) },
        { at: at(5), values: sampled(150, 5000) },
      ]),
    ).toBeUndefined();
    const noRegister = evOfSession([
      { at: at(0), values: [{ measurand: 'SoC', value: '10' }] },
      { at: at(10), values: [{ measurand: 'SoC', value: '40' }] },
    ]);
    expect(noRegister).toEqual({ initialSoc: 10 });
  });
});

const ev = (
  capacityKWh: number,
  maxPowerW: number,
  phases?: 1 | 3,
  initialSoc = 30,
): SessionEv => ({
  initialSoc,
  capacityKWh,
  maxPowerW,
  ...(phases !== undefined && { phases }),
});

describe('clusterEvs', () => {
  it('finds the cars of two kinds, with weights and sessions', () => {
    const sessions = [
      ...[39, 40, 41, 40.5].map((c) => ev(c, 7400, 1, 25)),
      ...[76, 77, 78, 77.5, 77, 76.5].map((c) => ev(c, 11_000, 3, 35)),
    ];
    const result = clusterEvs(sessions, 3);
    expect(result?.clusters.map((c) => [c.name, c.sessions, c.weight])).toEqual([
      ['ev-77kwh-3p', 6, 0.6],
      ['ev-40kwh-1p', 4, 0.4],
    ]);
    expect(result?.clusters[0]?.profile).toEqual({
      capacityKWh: 77,
      initialSoc: 35,
      maxPowerW: 11_000,
      phases: 3,
    });
    expect(result?.assumedPhases).toBe(false);
  });

  it('splits cars of one capacity by their maximum power', () => {
    const sessions = [
      ...[60, 61, 60.5].map((c) => ev(c, 7400, 3)),
      ...[60, 59, 60.5].map((c) => ev(c, 11_000, 3)),
    ];
    const clusters = clusterEvs(sessions, 3)?.clusters;
    expect(clusters?.map((c) => c.profile.maxPowerW).sort((a, b) => a - b)).toEqual([7400, 11_000]);
    // Two profiles that round to one name are numbered apart.
    expect(new Set(clusters?.map((c) => c.name)).size).toBe(2);
  });

  it('joins a group of fewer than the minimum sessions to the nearest profile', () => {
    const sessions = [...[40, 41, 40, 40.5].map((c) => ev(c, 7400, 3)), ev(45, 7400, 3)];
    // 45 is more than 15 % above 41, so it is a group of its own: too small, so it joins.
    const result = clusterEvs(sessions, 3);
    expect(result?.clusters).toHaveLength(1);
    expect(result?.clusters[0]?.sessions).toBe(5);
  });

  it('keeps at most four profiles, and notes assumed phases', () => {
    const sessions = [30, 45, 62, 80, 105].flatMap((c) =>
      [c, c * 1.01, c * 0.99].map((x) => ev(x, 11_000)),
    );
    const result = clusterEvs(sessions, 3);
    expect(result?.clusters.length).toBeLessThanOrEqual(4);
    expect(result?.clusters.reduce((sum, c) => sum + c.sessions, 0)).toBe(15);
    expect(result?.clusters.reduce((sum, c) => sum + c.weight, 0)).toBeCloseTo(1, 1);
    expect(result?.assumedPhases).toBe(true);
  });

  it('gives nothing when fewer sessions than the minimum can describe their EV', () => {
    expect(clusterEvs([ev(60, 11_000, 3), ev(61, 11_000, 3)], 3)).toBeUndefined();
    expect(
      clusterEvs([{ initialSoc: 30 }, { initialSoc: 31 }, { initialSoc: 32 }], 3),
    ).toBeUndefined();
  });
});
