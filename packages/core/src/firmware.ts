/**
 * Firmware Management helpers: how long the simulated steps take, how they
 * end, and the version a firmware file installs. The flows themselves live
 * in the charge point; real transfers are an injected FileTransfer.
 */

export type StepOutcome = 'succeed' | 'fail';

export interface FirmwareSettings {
  downloadMs: number;
  installMs: number;
  uploadMs: number;
  download: StepOutcome;
  install: StepOutcome;
  upload: StepOutcome;
  /** Whether a simulated signed firmware image passes its signature check. */
  signature: StepOutcome;
  /** Whether the installed firmware passes its verification (else InstallVerificationFailed). */
  installVerification: StepOutcome;
  /**
   * 1.6: follow the Security Whitepaper strictly: plain UpdateFirmware gets
   * CALLERROR NotSupported (L01.FR.20), and connectors not in use show
   * Unavailable while an update waits for transactions to end (L01.FR.07).
   */
  strictWhitepaper: boolean;
  /** 2.x: `refuse` answers an UpdateFirmware without signingCertificate and signature Rejected. */
  unsigned: 'accept' | 'refuse';
}

export const DEFAULT_FIRMWARE_SETTINGS: FirmwareSettings = {
  downloadMs: 10_000,
  installMs: 10_000,
  uploadMs: 5_000,
  download: 'succeed',
  install: 'succeed',
  upload: 'succeed',
  signature: 'succeed',
  installVerification: 'succeed',
  strictWhitepaper: false,
  unsigned: 'accept',
};

/**
 * Real file transfers, provided by the engine when a persona asks for them.
 * `download` resolves to the file's bytes, or undefined when it failed;
 * `upload` puts `content` at `url` exactly (`fileName` names the file in the
 * request) and resolves to whether it worked.
 */
export interface FileTransfer {
  download(location: string): Promise<Uint8Array | undefined>;
  upload(url: string, fileName: string, content: string): Promise<boolean>;
}

/** GetDiagnostics: the location is a directory, so the file goes inside it. */
export function diagnosticsUploadUrl(location: string, fileName: string): string {
  return `${location.endsWith('/') ? location : `${location}/`}${encodeURIComponent(fileName)}`;
}

/**
 * GetLog: the file name is appended only when the location ends with a slash
 * (Security Whitepaper N01.FR.21); otherwise the location is the file's URL.
 */
export function logUploadUrl(remoteLocation: string, fileName: string): string {
  return remoteLocation.endsWith('/')
    ? `${remoteLocation}${encodeURIComponent(fileName)}`
    : remoteLocation;
}

/** True for the locations a FileTransfer handles: HTTP and HTTPS. */
export function isHttpLocation(location: string): boolean {
  return /^https?:\/\//i.test(location);
}

/**
 * The first run of digits with dots between them (`2.5.1` in `fw-2.5.1.bin`), found
 * without a backtracking regular expression: the location comes from the CSMS.
 */
function dottedVersionIn(text: string): string | undefined {
  for (const token of text.split(/[^\d.]/)) {
    let run: string[] = [];
    for (const part of [...token.split('.'), '']) {
      if (part !== '') {
        run.push(part);
        continue;
      }
      if (run.length >= 2) return run.join('.');
      run = [];
    }
  }
  return undefined;
}

/**
 * The firmware version a location installs: the version in its file name
 * (`fw-2.5.1.bin` → `2.5.1`), else the current version with `-updated`.
 */
export function firmwareVersionFrom(location: string, current: string | undefined): string {
  const file =
    location
      .split(/[/?#]/)
      .filter((part) => part !== '')
      .at(-1) ?? '';
  return dottedVersionIn(file) ?? `${current ?? '0.0.0'}-updated`;
}

/** `diagnostics-20261114T100000Z.log` for the given moment. */
export function diagnosticsFileName(now: number, prefix = 'diagnostics'): string {
  const stamp = new Date(now).toISOString().replace(/[-:]/g, '').replace(/\.\d+/, '');
  return `${prefix}-${stamp}.log`;
}
