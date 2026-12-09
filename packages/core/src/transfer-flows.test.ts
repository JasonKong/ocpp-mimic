import { describe, expect, it } from 'vitest';
import type { FileTransfer } from './firmware.js';
import { createLogUpload, withRetries, type LogUploadReport } from './transfer-flows.js';

/** A delay that settles when the test says so, and remembers what was asked. */
function delays() {
  const asked: number[] = [];
  const waiting: (() => void)[] = [];
  return {
    asked,
    delay: (ms: number) => {
      asked.push(ms);
      return new Promise<void>((resolve) => waiting.push(resolve));
    },
    release: async () => {
      waiting.splice(0).forEach((resolve) => resolve());
      await Promise.resolve();
      await Promise.resolve();
    },
  };
}

describe('withRetries', () => {
  it('tries once without retries, and waits the interval (default 30 s) between tries', async () => {
    const instant = () => Promise.resolve();
    let tries = 0;
    expect(await withRetries(instant, async () => (++tries, false), undefined, undefined)).toBe(
      false,
    );
    expect(tries).toBe(1);

    const asked: number[] = [];
    tries = 0;
    const result = await withRetries(
      (ms) => (asked.push(ms), Promise.resolve()),
      async () => ++tries === 3,
      5,
      undefined,
    );
    expect(result).toBe(true);
    expect(tries).toBe(3);
    expect(asked).toEqual([30_000, 30_000]);
    await withRetries(
      (ms) => (asked.push(ms), Promise.resolve()),
      async () => false,
      1,
      7,
    );
    expect(asked.at(-1)).toBe(7000);
  });
});

describe('createLogUpload', () => {
  const setup = (transfer?: FileTransfer, upload: 'succeed' | 'fail' = 'succeed') => {
    const d = delays();
    const reports: [LogUploadReport, number][] = [];
    const flow = createLogUpload({
      delay: d.delay,
      transfer,
      settings: () => ({ uploadMs: 2000, upload }),
      report: (status, requestId) => reports.push([status, requestId]),
    });
    const request = {
      requestId: 4,
      location: 'ftp://logs.example/',
      fileName: 'log.txt',
      content: 'text',
    };
    return { d, reports, flow, request };
  };

  it('simulates an upload: Uploading, then Uploaded, then idle', async () => {
    const { d, reports, flow, request } = setup();
    const done = flow.run(request);
    expect(reports).toEqual([['Uploading', 4]]);
    expect(flow.status()).toBe('Uploading');
    expect(flow.active()).toEqual(expect.objectContaining({ requestId: 4 }));
    await d.release();
    await done;
    expect(reports).toEqual([
      ['Uploading', 4],
      ['Uploaded', 4],
    ]);
    expect(flow.status()).toBe('Idle');
    expect(flow.active()).toBeUndefined();
    expect(d.asked).toEqual([2000]);
  });

  it('reports UploadFailure when the simulated outcome is a failure', async () => {
    const { d, reports, flow, request } = setup(undefined, 'fail');
    const done = flow.run(request);
    await d.release();
    await done;
    expect(reports.at(-1)).toEqual(['UploadFailure', 4]);
  });

  it('puts the file at the URL when a real transfer is given and the location is HTTP', async () => {
    const calls: string[] = [];
    const transfer: FileTransfer = {
      download: async () => undefined,
      upload: async (url, name, content) => (calls.push(`${url} ${name} ${content}`), true),
    };
    const { reports, flow, request } = setup(transfer);
    await flow.run({ ...request, location: 'https://csms.example/logs/' });
    expect(calls).toEqual(['https://csms.example/logs/log.txt log.txt text']);
    expect(reports.at(-1)).toEqual(['Uploaded', 4]);
  });

  it('stops quietly when cancelled, and says whether there was an upload to cancel', async () => {
    const { d, reports, flow, request } = setup();
    expect(flow.cancel()).toBe(false);
    const done = flow.run(request);
    expect(flow.cancel()).toBe(true);
    await d.release();
    await done;
    // Only the start was reported: the newer GetLog reports for itself.
    expect(reports).toEqual([['Uploading', 4]]);
  });
});
