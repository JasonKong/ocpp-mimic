/**
 * EV profiles from a log (docs/design.md, "M4 scale", #127): for each transaction with
 * at least two SoC samples, the EV's initial SoC, its battery capacity (the energy
 * delivered over the SoC change), its maximum power and the phases it charges on (from
 * the currents). The EVs are then clustered into a few profiles, each with a weight for
 * the usage model's `evs` and the number of sessions it rests on.
 */
import type { EvProfile } from './ev.js';

/** One sampled value of a MeterValue, in the shape of either version. */
export type SampledLike = Record<string, unknown>;

/** The sampled values of one MeterValue, with when they were taken (ms since the epoch). */
export interface MeterEntry {
  at: number;
  values: readonly SampledLike[];
}

/** What one transaction says about its EV. */
export interface SessionEv {
  initialSoc: number;
  /** From the energy delivered over the SoC change; undefined when the log cannot say. */
  capacityKWh?: number;
  maxPowerW?: number;
  phases?: 1 | 3;
}

/** A cluster of similar EVs: a profile for the persona, and its weight and sessions. */
export interface EvCluster {
  name: string;
  profile: Pick<EvProfile, 'capacityKWh' | 'initialSoc' | 'maxPowerW' | 'phases'>;
  /** Share of the sessions that had enough data to describe their EV. */
  weight: number;
  sessions: number;
  /** p10 to p90 of the capacities in the cluster, in kWh. */
  capacitySpread: [number, number];
}

/** The smallest SoC change (percentage points) a capacity is worked out from. */
const MIN_SOC_CHANGE = 2;
/** The voltage per phase assumed when a log does not sample it (V). */
const DEFAULT_VOLTAGE = 230;
/** A current below this (A) is noise on a phase that is not used. */
const PHASE_CURRENT_MIN = 1;
/** EVs whose capacities differ by more than this share are different profiles. */
const CAPACITY_GAP = 0.15;
/** So are EVs whose maximum powers do, within one capacity class. */
const POWER_GAP = 0.25;
/** At most this many profiles; the smallest are merged into their nearest. */
const MAX_PROFILES = 4;

const num = (value: unknown): number | undefined => {
  const n = typeof value === 'number' ? value : typeof value === 'string' ? Number(value) : NaN;
  return Number.isFinite(n) ? n : undefined;
};
const measurandOf = (v: SampledLike) => String(v.measurand ?? 'Energy.Active.Import.Register');
/** 1.6 has the unit on the sampled value, 2.x in unitOfMeasure. */
const unitOf = (v: SampledLike) =>
  String(v.unit ?? (v.unitOfMeasure as SampledLike | undefined)?.unit ?? '').toLowerCase();

const watts = (v: SampledLike): number | undefined => {
  const value = num(v.value);
  return value === undefined ? undefined : value * (unitOf(v) === 'kw' ? 1000 : 1);
};
const wattHours = (v: SampledLike): number | undefined => {
  const value = num(v.value);
  return value === undefined ? undefined : value * (unitOf(v) === 'kwh' ? 1000 : 1);
};

function quantile(values: readonly number[], q: number): number {
  const sorted = [...values].sort((a, b) => a - b);
  if (sorted.length === 0) return Number.NaN;
  const at = (sorted.length - 1) * q;
  const low = Math.floor(at);
  const high = Math.ceil(at);
  return (sorted[low] ?? 0) + ((sorted[high] ?? 0) - (sorted[low] ?? 0)) * (at - low);
}
const median = (values: readonly number[]) => quantile(values, 0.5);
const round = (value: number, digits = 1) => Number(value.toFixed(digits));

/**
 * What a transaction's meter values say about its EV, or undefined when it has fewer than
 * two SoC samples. The capacity needs a SoC and an energy register sampled together.
 */
export function evOfSession(entries: readonly MeterEntry[]): SessionEv | undefined {
  const sorted = [...entries].sort((a, b) => a.at - b.at);
  const points = sorted.flatMap((entry) => {
    const soc = entry.values.map((v) => (measurandOf(v) === 'SoC' ? num(v.value) : undefined));
    const socValue = soc.find((v) => v !== undefined);
    if (socValue === undefined) return [];
    const register = entry.values
      .filter((v) => measurandOf(v) === 'Energy.Active.Import.Register')
      .map(wattHours)
      .find((v) => v !== undefined);
    return [{ soc: socValue, ...(register !== undefined && { wh: register }) }];
  });
  const first = points[0];
  const last = points.at(-1);
  if (points.length < 2 || first === undefined || last === undefined) return undefined;
  if (first.soc < 0 || first.soc > 100) return undefined;

  const result: SessionEv = { initialSoc: first.soc };
  const paired = points.filter((p) => p.wh !== undefined);
  const from = paired[0];
  const to = paired.at(-1);
  if (from?.wh !== undefined && to?.wh !== undefined) {
    const change = to.soc - from.soc;
    const delivered = to.wh - from.wh;
    if (change >= MIN_SOC_CHANGE && delivered > 0) {
      result.capacityKWh = delivered / 1000 / (change / 100);
    }
  }

  const powers = sorted.flatMap((e) =>
    e.values
      .filter((v) => measurandOf(v) === 'Power.Active.Import')
      .map(watts)
      .filter((w): w is number => w !== undefined && w > 0),
  );
  if (powers.length > 0) result.maxPowerW = Math.max(...powers);

  const usedPhases = new Set<string>();
  // A current without a phase (a single-phase station may report it so) says how many
  // phases carry the power: power over voltage over current is about 1 or about 3.
  const ratios: number[] = [];
  for (const entry of sorted) {
    const power = entry.values
      .filter((v) => measurandOf(v) === 'Power.Active.Import')
      .map(watts)
      .find((w) => w !== undefined && w > 0);
    const voltage =
      entry.values
        .map((v) => (measurandOf(v) === 'Voltage' ? num(v.value) : undefined))
        .find((v) => v !== undefined) ?? DEFAULT_VOLTAGE;
    for (const v of entry.values) {
      if (measurandOf(v) !== 'Current.Import') continue;
      const phase = typeof v.phase === 'string' ? v.phase.slice(0, 2) : undefined;
      const amps = num(v.value);
      if (amps === undefined || amps < PHASE_CURRENT_MIN) continue;
      if (phase !== undefined) usedPhases.add(phase);
      else if (power !== undefined) ratios.push(power / (voltage * amps));
    }
  }
  if (usedPhases.has('L2') || usedPhases.has('L3')) result.phases = 3;
  else if (usedPhases.has('L1')) result.phases = 1;
  else if (ratios.length > 0) result.phases = median(ratios) >= 2 ? 3 : 1;
  return result;
}

/** One EV that can be told apart: it has a capacity and a maximum power. */
interface Describable {
  initialSoc: number;
  capacityKWh: number;
  maxPowerW: number;
  phases: 1 | 3;
}

/**
 * The EVs of a log as a few profiles. `minSamples` is the fewest sessions a profile may
 * rest on: smaller groups join the nearest one. Undefined when fewer sessions than that can
 * describe their EV at all.
 */
export function clusterEvs(
  sessions: readonly SessionEv[],
  minSamples: number,
): { clusters: EvCluster[]; describable: number; assumedPhases: boolean } | undefined {
  const complete = sessions.filter((s) => s.capacityKWh !== undefined && s.maxPowerW !== undefined);
  if (complete.length < minSamples) return undefined;
  const assumedPhases = complete.some((s) => s.phases === undefined);
  const evs: Describable[] = complete.map((s) => ({
    initialSoc: s.initialSoc,
    capacityKWh: s.capacityKWh ?? 0,
    maxPowerW: s.maxPowerW ?? 0,
    // A log without currents does not say; the generic AC charger has three phases.
    phases: s.phases ?? 3,
  }));

  // Split by phases, then capacity gaps, then power gaps within a capacity class.
  let groups: Describable[][] = [];
  for (const phases of [1, 3] as const) {
    const sameCapacity = splitByGap(
      evs.filter((e) => e.phases === phases),
      (e) => e.capacityKWh,
      CAPACITY_GAP,
    );
    for (const group of sameCapacity) {
      groups.push(...splitByGap(group, (e) => e.maxPowerW, POWER_GAP));
    }
  }

  // Merge the groups that are too small, then the smallest ones beyond the maximum.
  const nearest = (group: Describable[], among: Describable[][]) =>
    among
      .filter((other) => other !== group)
      .sort(
        (a, b) =>
          Math.abs(median(a.map((e) => e.capacityKWh)) - median(group.map((e) => e.capacityKWh))) -
          Math.abs(median(b.map((e) => e.capacityKWh)) - median(group.map((e) => e.capacityKWh))),
      )[0];
  const mergeSmallest = (small: (group: Describable[]) => boolean) => {
    for (;;) {
      const smallest = [...groups].sort((a, b) => a.length - b.length).find(small);
      if (smallest === undefined || groups.length === 1) return;
      const into = nearest(smallest, groups);
      if (into === undefined) return;
      into.push(...smallest);
      groups = groups.filter((g) => g !== smallest);
    }
  };
  mergeSmallest((group) => group.length < minSamples);
  mergeSmallest(() => groups.length > MAX_PROFILES);

  const clusters = groups
    .map((group): EvCluster => {
      const capacities = group.map((e) => e.capacityKWh);
      const capacityKWh = round(median(capacities), 1);
      const phases = (median(group.map((e) => e.phases)) >= 2 ? 3 : 1) as 1 | 3;
      return {
        name: `ev-${Math.round(capacityKWh)}kwh-${phases}p`,
        profile: {
          capacityKWh,
          initialSoc: Math.round(median(group.map((e) => e.initialSoc))),
          maxPowerW: Math.round(median(group.map((e) => e.maxPowerW)) / 100) * 100,
          phases,
        },
        weight: round(group.length / evs.length, 2),
        sessions: group.length,
        capacitySpread: [round(quantile(capacities, 0.1), 1), round(quantile(capacities, 0.9), 1)],
      };
    })
    .sort((a, b) => b.sessions - a.sessions || a.profile.capacityKWh - b.profile.capacityKWh);
  // Two clusters may round to the same name: number them apart.
  const seen = new Map<string, number>();
  for (const cluster of clusters) {
    const n = (seen.get(cluster.name) ?? 0) + 1;
    seen.set(cluster.name, n);
    if (n > 1) cluster.name = `${cluster.name}-${n}`;
  }
  return { clusters, describable: evs.length, assumedPhases };
}

/** Cuts a list sorted by `by` wherever a value is more than `gap` above the previous one. */
function splitByGap<T>(items: readonly T[], by: (item: T) => number, gap: number): T[][] {
  const sorted = [...items].sort((a, b) => by(a) - by(b));
  const groups: T[][] = [];
  for (const item of sorted) {
    const current = groups.at(-1);
    const previous = current?.at(-1);
    if (current !== undefined && previous !== undefined && by(item) <= by(previous) * (1 + gap)) {
      current.push(item);
    } else groups.push([item]);
  }
  return groups;
}
