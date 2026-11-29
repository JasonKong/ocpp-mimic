/**
 * Fuzzing the reference price (T145): random tariffs over random 1.6
 * sessions. Whatever the tariff and the session, the price is never negative,
 * never goes down as the session goes on, and keeps to minCost and maxCost.
 */
import fc from 'fast-check';
import { describe, expect, it } from 'vitest';
import { createSessionTracker, type SessionFrame, type SessionRecord } from './session.js';
import { priceSession, type ReferenceTariff } from './tariff.js';

/** Longer runs (FUZZ_RUNS) get the time they need. */
const timeout = process.env.FUZZ_RUNS === undefined ? 60_000 : 3_600_000;

fc.configureGlobal({
  numRuns: Number(process.env.FUZZ_RUNS ?? 200),
  seed: process.env.FUZZ_SEED === undefined ? 20261129 : Number(process.env.FUZZ_SEED),
});

const money = (max: number) => fc.integer({ min: 0, max: max * 100 }).map((cents) => cents / 100);
const hhmm = fc
  .tuple(fc.integer({ min: 0, max: 23 }), fc.constantFrom(0, 15, 30, 45))
  .map(([h, m]) => `${String(h).padStart(2, '0')}:${String(m).padStart(2, '0')}`);

const tariff: fc.Arbitrary<ReferenceTariff> = fc
  .record({
    fixed: fc.option(money(5), { nil: undefined }),
    kwh: fc.option(money(1), { nil: undefined }),
    offPeak: fc.option(fc.tuple(money(1), hhmm, hhmm), { nil: undefined }),
    charging: fc.option(money(1), { nil: undefined }),
    idle: fc.option(money(1), { nil: undefined }),
    tax: fc.option(fc.integer({ min: 0, max: 30 }), { nil: undefined }),
    min: fc.option(money(20), { nil: undefined }),
    max: fc.option(money(200), { nil: undefined }),
  })
  .map(({ fixed, kwh, offPeak, charging, idle, tax, min, max }) => {
    const taxRates = tax === undefined ? {} : { taxRates: [{ type: 'Tax', tax }] };
    const energy =
      kwh === undefined
        ? undefined
        : [
            ...(offPeak === undefined
              ? []
              : [
                  {
                    priceKwh: offPeak[0],
                    conditions: { startTimeOfDay: offPeak[1], endTimeOfDay: offPeak[2] },
                  },
                ]),
            { priceKwh: kwh },
          ];
    return {
      tariffId: 'fuzz',
      currency: 'EUR',
      ...(fixed !== undefined && { fixedFee: { prices: [{ priceFixed: fixed }], ...taxRates } }),
      ...(energy !== undefined && { energy: { prices: energy, ...taxRates } }),
      ...(charging !== undefined && {
        chargingTime: { prices: [{ priceMinute: charging }], ...taxRates },
      }),
      ...(idle !== undefined && { idleTime: { prices: [{ priceMinute: idle }], ...taxRates } }),
      ...(min !== undefined && { minCost: { exclTax: min } }),
      // A maximum below the minimum is a broken tariff; keep them in order.
      ...(max !== undefined && { maxCost: { exclTax: Math.max(max, min ?? 0) } }),
    };
  });

/** A session's steps: how long, how much energy, and the EV's state meanwhile. */
const steps = fc.array(
  fc.record({
    seconds: fc.integer({ min: 1, max: 3600 }),
    wh: fc.integer({ min: 0, max: 20_000 }),
    status: fc.constantFrom('Charging', 'SuspendedEV', 'SuspendedEVSE'),
  }),
  { minLength: 1, maxLength: 12 },
);

const EPS = 1e-6;

describe('the reference price under random tariffs and sessions', { timeout }, () => {
  it('is never negative, never goes down, and keeps to minCost and maxCost', () => {
    fc.assert(
      fc.property(tariff, steps, fc.integer({ min: 0, max: 86_399 }), (t, run, startSecond) => {
        const tracker = createSessionTracker({ stationId: 'CP-1', ocpp: '1.6' });
        let seq = 0;
        let record: SessionRecord | undefined;
        let at = Date.parse('2026-11-29T00:00:00Z') + startSecond * 1000;
        const iso = () => new Date(at).toISOString();
        const feed = (frame: Omit<SessionFrame, 'seq' | 'at'>) => {
          for (const touch of tracker.frame({ ...frame, at: iso(), seq: ++seq })) {
            record = touch.session;
          }
        };
        const call = (action: string, payload: object, id: string) =>
          feed({ direction: 'cp-to-csms', messageType: 2, uniqueId: id, action, payload });
        const answer = (action: string, payload: object, id: string) =>
          feed({ direction: 'csms-to-cp', messageType: 3, uniqueId: id, action, payload });

        let meter = 1000;
        call(
          'StartTransaction',
          { connectorId: 1, idTag: 'CARD', meterStart: meter, timestamp: iso() },
          's',
        );
        answer('StartTransaction', { transactionId: 7, idTagInfo: { status: 'Accepted' } }, 's');
        let previous = 0;
        const check = (finished: boolean) => {
          if (record === undefined) throw new Error('no session');
          const price = priceSession(record, t, iso());
          expect(price.exclTax).toBeGreaterThanOrEqual(-EPS);
          expect(price.tax).toBeGreaterThanOrEqual(-EPS);
          expect(price.inclTax).toBeGreaterThanOrEqual(price.exclTax - EPS);
          expect(price.exclTax).toBeGreaterThanOrEqual(previous - EPS);
          if (t.maxCost?.exclTax !== undefined) {
            expect(price.exclTax).toBeLessThanOrEqual(t.maxCost.exclTax + EPS);
          }
          if (finished && t.minCost?.exclTax !== undefined) {
            expect(price.exclTax).toBeGreaterThanOrEqual(t.minCost.exclTax - EPS);
          }
          previous = price.exclTax;
        };
        check(false);
        run.forEach((step, i) => {
          call(
            'StatusNotification',
            { connectorId: 1, errorCode: 'NoError', status: step.status },
            `n${i}`,
          );
          at += step.seconds * 1000;
          if (step.status === 'Charging') meter += step.wh;
          call(
            'MeterValues',
            {
              connectorId: 1,
              transactionId: 7,
              meterValue: [
                {
                  timestamp: iso(),
                  sampledValue: [
                    {
                      value: String(meter),
                      measurand: 'Energy.Active.Import.Register',
                      unit: 'Wh',
                    },
                  ],
                },
              ],
            },
            `m${i}`,
          );
          check(false);
        });
        call('StopTransaction', { transactionId: 7, meterStop: meter, timestamp: iso() }, 'e');
        answer('StopTransaction', {}, 'e');
        check(true);
      }),
    );
  });
});
