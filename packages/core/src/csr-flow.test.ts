import { describe, expect, it } from 'vitest';
import { createCsrFlow } from './csr-flow.js';

function setup(options: { accepted?: boolean; offline?: boolean; repeat?: number } = {}) {
  const sent: string[] = [];
  const scheduled: { ms: number; fn: () => void; stopped: boolean }[] = [];
  let created = 0;
  const flow = createCsrFlow<(typeof scheduled)[number]>({
    later(ms, fn) {
      const timer = { ms, fn, stopped: false };
      scheduled.push(timer);
      return timer;
    },
    stop(timer) {
      if (timer !== undefined) timer.stopped = true;
    },
    create: () => ({ csr: `csr-${++created}`, privateKey: 'key' }),
    send(pending) {
      if (options.offline === true) return undefined;
      sent.push(pending.csr);
      return Promise.resolve(options.accepted ?? true);
    },
    repeatTimes: () => options.repeat ?? 2,
    waitMinimumS: () => 10,
  });
  const fire = async () => {
    const timer = scheduled.filter((t) => !t.stopped).at(-1);
    timer?.fn();
    await Promise.resolve();
    await Promise.resolve();
  };
  return { flow, sent, scheduled, fire };
}

describe('createCsrFlow', () => {
  it('sends the same CSR again with doubling waits until the repeat count (A02.FR.17 to .19)', async () => {
    const { flow, sent, scheduled, fire } = setup();
    flow.request();
    await Promise.resolve();
    await Promise.resolve();
    expect(scheduled.map((t) => t.ms)).toEqual([10_000]);
    await fire();
    expect(scheduled.map((t) => t.ms)).toEqual([10_000, 20_000]);
    await fire();
    // The third send was the last: two repeats.
    expect(sent).toEqual(['csr-1', 'csr-1', 'csr-1']);
    expect(scheduled).toHaveLength(2);
  });

  it('does not resend when the CSMS refused the request, or the station is offline', async () => {
    const refused = setup({ accepted: false });
    refused.flow.request();
    await Promise.resolve();
    await Promise.resolve();
    expect(refused.scheduled).toEqual([]);
    const offline = setup({ offline: true });
    offline.flow.request();
    expect(offline.scheduled).toEqual([]);
    expect(offline.flow.pending()?.csr).toBe('csr-1');
  });

  it('stops resending once the CSR is cleared, and makes a new key pair afterwards', async () => {
    const { flow, sent, scheduled, fire } = setup();
    flow.request();
    await Promise.resolve();
    await Promise.resolve();
    flow.clear();
    expect(flow.pending()).toBeUndefined();
    expect(scheduled[0]?.stopped).toBe(true);
    await fire();
    flow.request();
    expect(sent).toEqual(['csr-1', 'csr-2']);
  });

  it('keeps the CSR when only the timer stops', async () => {
    const { flow, scheduled } = setup();
    flow.request();
    await Promise.resolve();
    await Promise.resolve();
    flow.stopTimer();
    expect(scheduled[0]?.stopped).toBe(true);
    expect(flow.pending()?.csr).toBe('csr-1');
  });
});
