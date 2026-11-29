import { describe, expect, it } from 'vitest';
import { firmwareVersionFrom } from './firmware.js';

describe('the firmware version a location installs', () => {
  it('takes the dotted version in the file name, else marks the current one updated', () => {
    expect(firmwareVersionFrom('https://fw.test/fw-2.5.1.bin', '2.4.0')).toBe('2.5.1');
    expect(firmwareVersionFrom('ftp://fw.test/v1.2/image-3.4.5.tar.gz', '1.0')).toBe('3.4.5');
    expect(firmwareVersionFrom('https://fw.test/build..7.8', '1.0')).toBe('7.8');
    expect(firmwareVersionFrom('https://fw.test/1.2..3.bin', '1.0')).toBe('1.2');
    expect(firmwareVersionFrom('https://fw.test/firmware12.bin', '1.0')).toBe('1.0-updated');
    expect(firmwareVersionFrom('https://fw.test/', undefined)).toBe('0.0.0-updated');
  });

  it('takes linear time on a location a CSMS made long on purpose', () => {
    const started = performance.now();
    expect(firmwareVersionFrom(`https://fw.test/${'0'.repeat(500_000)}x`, '1.0')).toBe(
      '1.0-updated',
    );
    expect(firmwareVersionFrom(`https://fw.test/${'1.'.repeat(200_000)}`, '1.0')).toMatch(/^1\.1/);
    expect(performance.now() - started).toBeLessThan(1000);
  });
});
