/**
 * Fuzzing the readers of files people write and share (T145): whatever a
 * scenario, persona, load plan, tariff, usage model or log contains, the
 * reader answers with problems instead of throwing.
 */
import fc from 'fast-check';
import { describe, expect, it } from 'vitest';
import { parseLoadPlan } from './load-plan.js';
import { parseLog } from './log-format.js';
import { resolvePersonas } from './persona.js';
import { parseScenario } from './scenario.js';
import { tariffProblems } from './tariff.js';
import { resolveUsage, type UsageDefinition, type UsageOverride } from './usage.js';

/** Longer runs (FUZZ_RUNS) get the time they need. */
const timeout = process.env.FUZZ_RUNS === undefined ? 60_000 : 3_600_000;

fc.configureGlobal({
  numRuns: Number(process.env.FUZZ_RUNS ?? 300),
  seed: process.env.FUZZ_SEED === undefined ? 20261129 : Number(process.env.FUZZ_SEED),
});

/** Keys these files use, so random documents reach past the first check. */
const KEYS = [
  'name',
  'id',
  'ocpp',
  'extends',
  'stations',
  'steps',
  'persona',
  'csms',
  'connectors',
  'power',
  'boot',
  'config',
  'deviceModel',
  'ev',
  'usage',
  'arrivals',
  'duration',
  'tariff',
  'currency',
  'energy',
  'prices',
  'priceKwh',
  'fixedFee',
  'idleTime',
  'taxRates',
  'minCost',
  'maxCost',
  'conditions',
  'startTimeOfDay',
  'expect',
  'within',
  'action',
  'payload',
  'station',
  'count',
  'rampUp',
  'template',
  'firmware',
  'security',
  'behaviour',
  'tags',
  'vars',
];
const key = fc.oneof(fc.constantFrom(...KEYS), fc.string({ maxLength: 12 }));
const { tree } = fc.letrec<{ tree: unknown }>((tie) => ({
  tree: fc.oneof(
    { depthSize: 'small' },
    fc.oneof(
      fc.string({ maxLength: 30 }),
      fc.integer(),
      fc.double(),
      fc.boolean(),
      fc.constant(null),
      fc.constantFrom('1.6', '2.0.1', '2.1', '10s', '5m', 'generic-1.6', 'Accepted', 'NZD'),
    ),
    fc.array(tie('tree'), { maxLength: 4 }),
    fc.dictionary(key, tie('tree'), { maxKeys: 6 }),
  ),
}));

const never = (read: (document: unknown) => unknown) => () =>
  fc.assert(
    fc.property(tree, (document) => {
      expect(() => read(document)).not.toThrow();
    }),
  );

describe('readers under random documents', { timeout }, () => {
  it(
    'parseScenario never throws',
    never((document) => parseScenario(document, 'fuzz.yaml')),
  );
  it(
    'resolvePersonas never throws',
    never((document) => resolvePersonas([{ source: 'fuzz.yaml', data: document }])),
  );
  it(
    'parseLoadPlan never throws',
    never((document) => parseLoadPlan(document)),
  );
  it(
    'tariffProblems never throws',
    never((document) => tariffProblems(document)),
  );
  // A station's usage override comes from the API or a scenario as it was written.
  it(
    'resolveUsage never throws on a station override',
    never((document) => {
      resolveUsage({ sessionsPerHour: 2 } as UsageDefinition, document as UsageOverride);
      resolveUsage(undefined, document as UsageOverride);
    }),
  );
  it('parseLog never throws, line by line', () => {
    fc.assert(
      fc.property(
        fc.array(
          fc.oneof(
            fc.string({ maxLength: 80 }),
            tree.map((value) => JSON.stringify(value) ?? 'null'),
            fc
              .record({
                at: fc.oneof(
                  fc.date({ noInvalidDate: true }).map((d) => d.toISOString()),
                  fc.string(),
                ),
                station: fc.string({ maxLength: 10 }),
                direction: fc.constantFrom('cp-to-csms', 'csms-to-cp', 'up', ''),
                frame: fc.oneof(
                  tree,
                  fc.constant([2, '1', 'Heartbeat', {}]),
                  fc.constant([3, '1', { currentTime: '2026-11-29T00:00:00Z' }]),
                ),
              })
              .map((line) => JSON.stringify(line)),
          ),
          { maxLength: 10 },
        ),
        (lines) => {
          const parsed = parseLog(lines.join('\n'));
          expect(Array.isArray(parsed.lines)).toBe(true);
          expect(Array.isArray(parsed.problems)).toBe(true);
        },
      ),
    );
  });
});
