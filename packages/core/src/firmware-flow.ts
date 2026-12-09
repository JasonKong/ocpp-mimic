/**
 * The download, verify and install pipeline of a firmware update, the same in
 * the 1.6 UpdateFirmware and SignedUpdateFirmware and the 2.x UpdateFirmware (#176):
 * wait for the retrieve date, download with retries, check the signature of a signed
 * image, wait for the install date and for the transactions to end, install, and
 * check the installed firmware. Each version maps the events to its own statuses,
 * keeps what happens around a step (the connector hold of 1.6, the security event
 * of an invalid signature), and does the reboot after `installed`.
 */
import { isHttpLocation, type FileTransfer, type FirmwareSettings } from './firmware.js';
import { withRetries } from './transfer-flows.js';

/** What happened, in the order the pipeline reports it. */
export type FirmwareEvent =
  | 'downloadScheduled'
  | 'downloading'
  | 'downloaded'
  | 'downloadFailed'
  | 'signatureVerified'
  | 'invalidSignature'
  /** The install date is still ahead. */
  | 'installScheduled'
  /** The download is done and the install waits for the transactions to end. */
  | 'waitingForTransactions'
  | 'installing'
  | 'installationFailed'
  | 'installVerificationFailed';

export interface FirmwarePipelineOptions {
  delay(ms: number): Promise<void>;
  now(): number;
  /** The simulated steps' durations and outcomes. */
  settings: FirmwareSettings;
  /** Real downloads, when the persona asks for them; without it the outcome is simulated. */
  transfer?: FileTransfer | undefined;
  location: string;
  retries?: number | undefined;
  retryInterval?: number | undefined;
  /** When to start downloading; ISO 8601, due at once when missing. */
  retrieveDateTime?: string | undefined;
  /** When to start installing; ISO 8601, due at once when missing. */
  installDateTime?: string | undefined;
  /** Wait (a zero delay) for the retrieve date even when it is due, as the 1.6 UpdateFirmware does. */
  delayWhenDue?: boolean;
  /**
   * Checks the signature of a signed image; given the downloaded bytes, or undefined for
   * a simulated download. Left out for an image that is not signed.
   */
  verifySignature?: (image: Uint8Array | undefined) => boolean;
  /** Whether a failed verification of the installed firmware ends the update (2.x and signed 1.6). */
  checkInstallVerification?: boolean;
  /** Resolves when no transaction is running. */
  noTransactions(): Promise<void>;
  /** The update was cancelled: the pipeline stops at its next check. */
  cancelled?: () => boolean;
  on(event: FirmwareEvent): void;
  /** Cancelled after `waitingForTransactions`, where a version may have held its connectors. */
  onCancelledWhileWaiting?: () => void;
}

/**
 * Runs the update up to the install: `installed` means the firmware is in and the caller
 * reboots, `stopped` that it failed (the event said how) or was cancelled.
 */
export async function runFirmwarePipeline(
  o: FirmwarePipelineOptions,
): Promise<'installed' | 'stopped'> {
  const cancelled = () => o.cancelled?.() === true;
  const waitUntil = async (at: string | undefined, scheduled: FirmwareEvent) => {
    const ms = at === undefined ? 0 : Date.parse(at) - o.now();
    if (ms > 0) {
      o.on(scheduled);
      await o.delay(ms);
    }
  };

  if (o.delayWhenDue === true) {
    const ms = o.retrieveDateTime === undefined ? 0 : Date.parse(o.retrieveDateTime) - o.now();
    await o.delay(Math.max(0, ms));
  } else await waitUntil(o.retrieveDateTime, 'downloadScheduled');
  if (cancelled()) return 'stopped';

  o.on('downloading');
  let image: Uint8Array | undefined;
  const downloaded = await withRetries(
    o.delay,
    async () => {
      if (cancelled()) return true;
      if (o.transfer !== undefined && isHttpLocation(o.location)) {
        image = await o.transfer.download(o.location);
        return image !== undefined;
      }
      await o.delay(o.settings.downloadMs);
      return o.settings.download === 'succeed';
    },
    o.retries,
    o.retryInterval,
  );
  if (cancelled()) return 'stopped';
  if (!downloaded) {
    o.on('downloadFailed');
    return 'stopped';
  }
  o.on('downloaded');

  if (o.verifySignature !== undefined) {
    if (!o.verifySignature(image)) {
      o.on('invalidSignature');
      return 'stopped';
    }
    o.on('signatureVerified');
  }

  await waitUntil(o.installDateTime, 'installScheduled');
  o.on('waitingForTransactions');
  await o.noTransactions();
  if (cancelled()) {
    o.onCancelledWhileWaiting?.();
    return 'stopped';
  }
  o.on('installing');
  await o.delay(o.settings.installMs);
  if (cancelled()) {
    o.onCancelledWhileWaiting?.();
    return 'stopped';
  }
  if (o.settings.install === 'fail') {
    o.on('installationFailed');
    return 'stopped';
  }
  if (o.checkInstallVerification === true && o.settings.installVerification === 'fail') {
    o.on('installVerificationFailed');
    return 'stopped';
  }
  return 'installed';
}
