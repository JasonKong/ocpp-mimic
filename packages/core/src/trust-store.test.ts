import { describe, expect, it } from 'vitest';
import type { CertificateHashData } from './ocpp16-messages.js';
import { planInstall, type StoredCertificate } from './trust-store.js';

const hash = (serial: string): CertificateHashData => ({
  hashAlgorithm: 'SHA256',
  issuerNameHash: 'aa',
  issuerKeyHash: 'bb',
  serialNumber: serial,
});
type Entry = StoredCertificate<'Root' | 'Other'>;
const root = (pem: string): Entry => ({ certificateType: 'Root', certificate: pem });
const other = (pem: string): Entry => ({ certificateType: 'Other', certificate: pem });

/** PEMs here are names; a certificate's serial is its name's last character. */
const input = (installed: Entry[], entry: Entry, extra: Record<string, unknown> = {}) => ({
  installed,
  entry,
  hash: hash(entry.certificate.slice(-1)),
  sameAs: (certificate: string, h: CertificateHashData) => certificate.slice(-1) === h.serialNumber,
  rootType: 'Root' as const,
  additionalRootCheck: false,
  fallbackRoot: undefined,
  verifyChain: () => false,
  full: false,
  ...extra,
});

describe('planInstall', () => {
  it('adds a new certificate, unless the store is full', () => {
    expect(planInstall(input([root('A')], root('B')))).toEqual({
      status: 'Accepted',
      installed: [root('A'), root('B')],
    });
    expect(planInstall(input([root('A')], root('B'), { full: true }))).toEqual({
      status: 'Rejected',
    });
  });

  it('replaces a certificate that is already there, even in a full store', () => {
    const replaced = { ...root('A'), certificate: 'xA' };
    expect(planInstall(input([root('A'), other('Z')], replaced, { full: true }))).toEqual({
      status: 'Accepted',
      installed: [replaced, other('Z')],
    });
  });

  it('with the additional root check, takes a new root only when an installed one signed it', () => {
    const check = { additionalRootCheck: true };
    expect(planInstall(input([root('A')], root('B'), check))).toEqual({ status: 'Rejected' });
    const signedByA = {
      ...check,
      verifyChain: (_chain: string, roots: readonly string[]) => roots.includes('A'),
    };
    expect(planInstall(input([root('A'), other('Z')], root('B'), signedByA))).toEqual({
      status: 'Accepted',
      newFallbackRoot: 'A',
      // The old root stays as the fallback; the new one is added; other types stay.
      installed: [other('Z'), root('A'), root('B')],
    });
  });

  it('lets the fallback root sign the next root, and applies the check to roots only', () => {
    const viaFallback = {
      additionalRootCheck: true,
      fallbackRoot: 'A',
      verifyChain: (_chain: string, roots: readonly string[]) => roots.includes('A'),
    };
    expect(planInstall(input([root('A'), root('B')], root('C'), viaFallback))).toMatchObject({
      status: 'Accepted',
      newFallbackRoot: 'A',
    });
    // A certificate of another type is not checked.
    expect(planInstall(input([other('Y')], other('Z'), { additionalRootCheck: true }))).toEqual({
      status: 'Accepted',
      installed: [other('Y'), other('Z')],
    });
    // With no root installed yet, the first one goes in.
    expect(planInstall(input([], root('A'), { additionalRootCheck: true }))).toEqual({
      status: 'Accepted',
      installed: [root('A')],
    });
  });
});
