/**
 * Asking the CSMS to sign a certificate (Security Whitepaper A02.FR.17 to .19): a
 * key pair and CSR kept until CertificateSigned, and SignCertificate sent again with
 * back-off while the CSMS accepts it but no certificate comes. Both versions use it;
 * each supplies its own CSR subject, message and settings (#176).
 */

/** A key pair and CSR waiting for CertificateSigned. */
export interface PendingCsr {
  csr: string;
  privateKey: string;
  /** 2.1: the requestId the CSMS echoes in CertificateSigned. */
  requestId?: number;
}

export interface CsrFlowOptions<Handle> {
  later(ms: number, fn: () => void): Handle;
  stop(handle: Handle | undefined): void;
  /** A new key pair and CSR, with whatever the version adds to it. */
  create(): PendingCsr;
  /**
   * Sends SignCertificate for the pending CSR: resolves true when the CSMS accepted it, and
   * undefined (not a promise) when the station is offline.
   */
  send(pending: PendingCsr): Promise<boolean> | undefined;
  /** CertSigningRepeatTimes and CertSigningWaitMinimum (in seconds), read when needed. */
  repeatTimes(): number;
  waitMinimumS(): number;
}

export interface CsrFlow {
  /** Sends SignCertificate, again with back-off until CertificateSigned or the repeat count. */
  request(attempt?: number): void;
  /** Stops the back-off; the CSR stays pending. */
  stopTimer(): void;
  /** The CSR waiting for CertificateSigned. */
  pending(): PendingCsr | undefined;
  /** Forgets the CSR and stops the back-off. */
  clear(): void;
}

export function createCsrFlow<Handle>(options: CsrFlowOptions<Handle>): CsrFlow {
  let pending: PendingCsr | undefined;
  let timer: Handle | undefined;

  const stopTimer = () => {
    options.stop(timer);
    timer = undefined;
  };

  function request(attempt = 0): void {
    stopTimer();
    pending ??= options.create();
    const current = pending;
    void options.send(current)?.then((accepted) => {
      if (!accepted) return;
      if (pending?.csr !== current.csr) return;
      if (attempt >= options.repeatTimes()) return;
      timer = options.later(options.waitMinimumS() * 1000 * 2 ** attempt, () => {
        timer = undefined;
        if (pending?.csr === current.csr) request(attempt + 1);
      });
    });
  }

  return {
    request,
    stopTimer,
    pending: () => pending,
    clear() {
      pending = undefined;
      stopTimer();
    },
  };
}
