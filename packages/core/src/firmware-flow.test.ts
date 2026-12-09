import { describe, expect, it } from 'vitest';
import { DEFAULT_FIRMWARE_SETTINGS, type FileTransfer, type FirmwareSettings } from './firmware.js';
import {
  runFirmwarePipeline,
  type FirmwareEvent,
  type FirmwarePipelineOptions,
} from './firmware-flow.js';

/** Runs the pipeline with instant delays; returns the events and the delays asked for. */
async function run(
  changes: Partial<Omit<FirmwarePipelineOptions, 'settings'>> & {
    settings?: Partial<FirmwareSettings>;
  } = {},
) {
  const events: FirmwareEvent[] = [];
  const delays: number[] = [];
  const { settings, ...rest } = changes;
  const result = await runFirmwarePipeline({
    delay: (ms) => (delays.push(ms), Promise.resolve()),
    now: () => 0,
    settings: { ...DEFAULT_FIRMWARE_SETTINGS, ...settings },
    location: 'ftp://host/fw-2.5.1.bin',
    noTransactions: () => Promise.resolve(),
    on: (event) => events.push(event),
    ...rest,
  });
  return { result, events, delays };
}

describe('runFirmwarePipeline', () => {
  it('reports each step in order and ends installed', async () => {
    const { result, events, delays } = await run();
    expect(result).toBe('installed');
    expect(events).toEqual(['downloading', 'downloaded', 'waitingForTransactions', 'installing']);
    expect(delays).toEqual([10_000, 10_000]);
  });

  it('schedules the download and the install when their dates are ahead', async () => {
    const { events, delays } = await run({
      retrieveDateTime: '1970-01-01T00:00:05Z',
      installDateTime: '1970-01-01T00:01:00Z',
    });
    expect(events).toEqual([
      'downloadScheduled',
      'downloading',
      'downloaded',
      'installScheduled',
      'waitingForTransactions',
      'installing',
    ]);
    expect(delays).toEqual([5000, 10_000, 60_000, 10_000]);
  });

  it('waits for a due retrieve date only when asked to (1.6 UpdateFirmware)', async () => {
    expect((await run({ retrieveDateTime: '1970-01-01T00:00:00Z' })).delays).toEqual([
      10_000, 10_000,
    ]);
    expect(
      (await run({ retrieveDateTime: '1970-01-01T00:00:00Z', delayWhenDue: true })).delays,
    ).toEqual([0, 10_000, 10_000]);
  });

  it('retries the download, and fails when every try fails', async () => {
    const { result, events, delays } = await run({
      settings: { download: 'fail' },
      retries: 2,
      retryInterval: 7,
    });
    expect(result).toBe('stopped');
    expect(events).toEqual(['downloading', 'downloadFailed']);
    expect(delays).toEqual([10_000, 7000, 10_000, 7000, 10_000]);
  });

  it('downloads a real image and gives it to the signature check', async () => {
    const image = new Uint8Array([1, 2, 3]);
    let checked: Uint8Array | undefined;
    const transfer: FileTransfer = {
      download: () => Promise.resolve(image),
      upload: () => Promise.resolve(true),
    };
    const { result, events, delays } = await run({
      location: 'https://host/fw.bin',
      transfer,
      verifySignature: (given) => ((checked = given), true),
    });
    expect(result).toBe('installed');
    expect(checked).toBe(image);
    expect(events).toContain('signatureVerified');
    expect(delays).toEqual([10_000]); // only the install is simulated
  });

  it('stops on an invalid signature before it waits for anything', async () => {
    const { result, events } = await run({ verifySignature: () => false });
    expect(result).toBe('stopped');
    expect(events).toEqual(['downloading', 'downloaded', 'invalidSignature']);
  });

  it('waits for the transactions, and fails the install or its verification', async () => {
    let waited = false;
    const first = await run({
      settings: { install: 'fail' },
      noTransactions: async () => void (waited = true),
    });
    expect(waited).toBe(true);
    expect(first.events.at(-1)).toBe('installationFailed');
    expect(first.result).toBe('stopped');

    const verification = { installVerification: 'fail' as const };
    expect((await run({ settings: verification })).result).toBe('installed');
    const checked = await run({ settings: verification, checkInstallVerification: true });
    expect(checked.result).toBe('stopped');
    expect(checked.events.at(-1)).toBe('installVerificationFailed');
  });

  it('stops when cancelled, and says so when that is while the install waits', async () => {
    let cancelled = false;
    let abandoned = 0;
    const during = await run({
      cancelled: () => cancelled,
      noTransactions: async () => void (cancelled = true),
      onCancelledWhileWaiting: () => abandoned++,
    });
    expect(during.result).toBe('stopped');
    expect(during.events).toEqual(['downloading', 'downloaded', 'waitingForTransactions']);
    expect(abandoned).toBe(1);

    cancelled = true;
    const early = await run({
      cancelled: () => cancelled,
      onCancelledWhileWaiting: () => abandoned++,
    });
    expect(early.result).toBe('stopped');
    expect(early.events).toEqual([]);
    expect(abandoned).toBe(1);
  });
});
