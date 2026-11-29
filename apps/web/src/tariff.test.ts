import { describe, expect, it } from 'vitest';
import type { ReferenceTariff } from './api.js';
import {
  describeTariff,
  fitsForm,
  formatMoney,
  formToTariff,
  priceText,
  tariffToForm,
} from './tariff.js';

const TARIFF: ReferenceTariff = {
  tariffId: 'reference',
  currency: 'NZD',
  fixedFee: { prices: [{ priceFixed: 1 }], taxRates: [{ type: 'GST', tax: 15 }] },
  energy: { prices: [{ priceKwh: 0.35 }], taxRates: [{ type: 'GST', tax: 15 }] },
  idleTime: { prices: [{ priceMinute: 0.5 }], taxRates: [{ type: 'GST', tax: 15 }] },
  maxCost: { exclTax: 80 },
};

describe('the tariff form', () => {
  it('turns a tariff into fields and back', () => {
    const form = tariffToForm(TARIFF);
    expect(form).toEqual({
      currency: 'NZD',
      fixedFee: '1',
      priceKwh: '0.35',
      offPeakKwh: '',
      offPeakFrom: '',
      offPeakTo: '',
      chargingMinute: '',
      idleMinute: '0.5',
      taxName: 'GST',
      taxPercent: '15',
      minCost: '',
      maxCost: '80',
    });
    expect(formToTariff(form)).toEqual({ tariff: TARIFF });
  });

  it('leaves out empty parts and tax, and refuses bad numbers', () => {
    const form = { ...tariffToForm(TARIFF), taxPercent: '', fixedFee: '', maxCost: '' };
    expect(formToTariff(form)).toEqual({
      tariff: {
        tariffId: 'reference',
        currency: 'NZD',
        energy: { prices: [{ priceKwh: 0.35 }] },
        idleTime: { prices: [{ priceMinute: 0.5 }] },
      },
    });
    expect(formToTariff({ ...form, priceKwh: '-1' })).toEqual({
      problem: 'The price per kWh must be a number of at least 0',
    });
    expect(formToTariff({ ...form, currency: 'dollars' })).toEqual({
      problem: 'The currency is an ISO 4217 code such as NZD',
    });
    expect(formatMoney(4.5, 'NZD')).toBe('4.50 NZD');
  });

  it('turns an off-peak price into a time-of-day condition and back', () => {
    const form = {
      ...tariffToForm(TARIFF),
      offPeakKwh: '0.2',
      offPeakFrom: '21:00',
      offPeakTo: '07:00',
    };
    const result = formToTariff(form);
    expect(result).toMatchObject({
      tariff: {
        energy: {
          prices: [
            { priceKwh: 0.2, conditions: { startTimeOfDay: '21:00', endTimeOfDay: '07:00' } },
            { priceKwh: 0.35 },
          ],
        },
      },
    });
    if (!('tariff' in result)) throw new Error(result.problem);
    expect(tariffToForm(result.tariff)).toMatchObject({
      priceKwh: '0.35',
      offPeakKwh: '0.2',
      offPeakFrom: '21:00',
      offPeakTo: '07:00',
    });
    expect(formToTariff({ ...form, offPeakTo: '7am' })).toEqual({
      problem: 'The off-peak hours are HH:MM to HH:MM',
    });
    expect(formToTariff({ ...form, priceKwh: '' })).toEqual({
      problem: 'An off-peak price needs the price per kWh too',
    });
  });

  it('says which tariffs the form can show without losing anything', () => {
    const simple: ReferenceTariff = {
      tariffId: 't',
      currency: 'NZD',
      fixedFee: { prices: [{ priceFixed: 1 }], taxRates: [{ type: 'GST', tax: 15 }] },
      energy: {
        prices: [
          { priceKwh: 0.2, conditions: { startTimeOfDay: '21:00', endTimeOfDay: '07:00' } },
          { priceKwh: 0.4 },
        ],
        taxRates: [{ type: 'GST', tax: 15 }],
      },
      idleTime: { prices: [{ priceMinute: 0.5 }] },
      maxCost: { exclTax: 80 },
    };
    expect(fitsForm(simple)).toBe(true);
    // Any other 2.1 condition, a second price, different tax rates or a minCost with tax: no.
    expect(
      fitsForm({
        ...simple,
        idleTime: {
          prices: [{ priceMinute: 0, conditions: { maxIdleTime: 600 } }, { priceMinute: 0.5 }],
        },
      }),
    ).toBe(false);
    expect(
      fitsForm({
        ...simple,
        energy: { prices: [{ priceKwh: 0.2, conditions: { minEnergy: 1000 } }, { priceKwh: 0.4 }] },
      }),
    ).toBe(false);
    expect(
      fitsForm({
        ...simple,
        idleTime: { prices: [{ priceMinute: 0.5 }], taxRates: [{ type: 'VAT', tax: 20 }] },
      }),
    ).toBe(false);
    expect(
      fitsForm({ ...simple, minCost: { exclTax: 2, taxRates: [{ type: 'GST', tax: 15 }] } }),
    ).toBe(false);
  });
});

describe('a tariff in one line', () => {
  it('writes prices with at least two decimals, and more when they have them', () => {
    expect(priceText(0.4)).toBe('0.40');
    expect(priceText(2)).toBe('2.00');
    expect(priceText(0.355)).toBe('0.355');
  });

  it('names each part, the tax and the limits, prices before tax', () => {
    expect(describeTariff(TARIFF)).toBe(
      'NZD 1.00 a session, 0.35 a kWh, 0.50 an idle minute, with 15 % GST, at most 80.00',
    );
    const result = formToTariff({
      ...tariffToForm(TARIFF),
      currency: 'EUR',
      fixedFee: '',
      offPeakKwh: '0.2',
      offPeakFrom: '22:00',
      offPeakTo: '07:00',
      chargingMinute: '0.05',
      taxName: 'VAT',
      taxPercent: '21',
      minCost: '2',
    });
    if (!('tariff' in result)) throw new Error(result.problem);
    expect(describeTariff(result.tariff)).toBe(
      'EUR 0.35 a kWh (0.20 from 22:00 to 07:00), 0.05 a charging minute, 0.50 an idle minute, ' +
        'with 21 % VAT, at least 2.00, at most 80.00',
    );
  });

  it('says when nothing is charged', () => {
    expect(describeTariff({ tariffId: 'free', currency: 'NZD' })).toBe(
      'NZD, no prices: nothing is charged',
    );
  });
});
