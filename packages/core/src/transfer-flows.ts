/**
 * The parts of the firmware, diagnostics and log flows that do not depend on the
 * OCPP version: the retry loop of a transfer, and a log upload that a newer GetLog
 * can cancel. The 1.6 charge point and the 2.x security part each keep their message
 * shapes and statuses and call these, so a fix is made once (#176).
 */
import { isHttpLocation, logUploadUrl, type FileTransfer, type StepOutcome } from './firmware.js';

/** Tries a transfer up to 1 + `retries` times, `retryIntervalS` seconds apart (default 30). */
export async function withRetries(
  delay: (ms: number) => Promise<void>,
  attempt: () => Promise<boolean>,
  retries: number | undefined,
  retryIntervalS: number | undefined,
): Promise<boolean> {
  for (let n = 0; n <= (retries ?? 0); n++) {
    if (n > 0) await delay((retryIntervalS ?? 30) * 1000);
    if (await attempt()) return true;
  }
  return false;
}

/** What a log upload reports on the way; both versions have these three statuses. */
export type LogUploadReport = 'Uploading' | 'Uploaded' | 'UploadFailure';

export interface LogUploadOptions {
  delay(ms: number): Promise<void>;
  /** Real transfers, when the persona asks for them; without it the outcome is simulated. */
  transfer?: FileTransfer | undefined;
  /** The simulated upload's duration and outcome, read when an upload runs. */
  settings(): { uploadMs: number; upload: StepOutcome };
  /** Sends the version's LogStatusNotification and tells the station its state changed. */
  report(status: LogUploadReport, requestId: number): void;
}

export interface LogUploadRequest {
  requestId: number;
  /** The remoteLocation of the request. */
  location: string;
  fileName: string;
  content: string;
  retries?: number | undefined;
  retryInterval?: number | undefined;
}

export interface LogUpload {
  run(request: LogUploadRequest): Promise<void>;
  /** Cancels the running upload, which then stops quietly; whether there was one. */
  cancel(): boolean;
  /** The upload in progress (or just finished and not yet idle). */
  active(): { requestId: number } | undefined;
  status(): 'Idle' | LogUploadReport;
}

export function createLogUpload(options: LogUploadOptions): LogUpload {
  let current: { requestId: number; cancelled: boolean } | undefined;
  let status: 'Idle' | LogUploadReport = 'Idle';

  const report = (next: LogUploadReport, requestId: number) => {
    status = next;
    options.report(next, requestId);
  };

  return {
    async run(request) {
      const upload = { requestId: request.requestId, cancelled: false };
      current = upload;
      report('Uploading', upload.requestId);
      const uploaded = await withRetries(
        options.delay,
        async () => {
          if (upload.cancelled) return true;
          if (options.transfer !== undefined && isHttpLocation(request.location)) {
            return options.transfer.upload(
              logUploadUrl(request.location, request.fileName),
              request.fileName,
              request.content,
            );
          }
          const settings = options.settings();
          await options.delay(settings.uploadMs);
          return settings.upload === 'succeed';
        },
        request.retries,
        request.retryInterval,
      );
      // A cancelled upload stops quietly: the newer GetLog reports for itself.
      if (upload.cancelled) return;
      report(uploaded ? 'Uploaded' : 'UploadFailure', upload.requestId);
      status = 'Idle';
      current = undefined;
    },
    cancel() {
      if (current === undefined) return false;
      current.cancelled = true;
      return true;
    },
    active: () => current,
    status: () => status,
  };
}
