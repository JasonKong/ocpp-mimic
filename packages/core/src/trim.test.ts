import { describe, expect, it } from 'vitest';
import { trimBoth, trimEnd } from './trim.js';

describe('trimming', () => {
  it('trims a character from the end, or both ends', () => {
    expect(trimEnd('ws://csms/ocpp///', '/')).toBe('ws://csms/ocpp');
    expect(trimEnd('ws://csms/ocpp', '/')).toBe('ws://csms/ocpp');
    expect(trimEnd('///', '/')).toBe('');
    expect(trimBoth('--usage.yaml-1--', '-')).toBe('usage.yaml-1');
    expect(trimBoth('', '-')).toBe('');
  });

  it('takes linear time on long runs that are not at the end', () => {
    const text = `${'/'.repeat(200_000)}x`;
    const started = performance.now();
    expect(trimEnd(text, '/')).toBe(text);
    expect(trimBoth(`${'-'.repeat(200_000)}x`, '-')).toBe('x');
    expect(performance.now() - started).toBeLessThan(500);
  });
});
