/**
 * The install rules of the trust store (Security Whitepaper M05, OCPP 2.0.1 M05),
 * the same in both versions: a certificate already installed is replaced, a new root
 * replaces the old one only when the old one signed it (AdditionalRootCertificateCheck),
 * and the store has a size limit. Deleting has its rules too: not the station's own
 * certificate, nothing that is not there, and what the version keeps. The versions supply
 * their type names and limits (#176).
 */
import type { CertificateHashData } from './ocpp16-messages.js';

export interface StoredCertificate<Type extends string = string> {
  certificateType: Type;
  /** PEM. */
  certificate: string;
}

export interface InstallInput<Entry extends StoredCertificate> {
  installed: readonly Entry[];
  /** The certificate to install. */
  entry: Entry;
  hash: CertificateHashData;
  /** Whether an installed certificate (PEM) has the given hash data. */
  sameAs(certificate: string, hash: CertificateHashData): boolean;
  /** The type of the CSMS root, the one AdditionalRootCertificateCheck concerns. */
  rootType: Entry['certificateType'];
  additionalRootCheck: boolean;
  /** The root a check install replaced earlier, kept as the fallback. */
  fallbackRoot: string | undefined;
  /** Whether `chain` verifies against one of `roots`. */
  verifyChain(chain: string, roots: readonly string[]): boolean;
  /** The store has no room for one more certificate. */
  full: boolean;
}

export type InstallPlan<Entry> =
  | { status: 'Rejected' }
  | {
      status: 'Accepted';
      installed: Entry[];
      /** Set when a root replaced another: the one now kept as the fallback. */
      newFallbackRoot?: string;
    };

/** What installing a certificate does to the store, or that it is Rejected. */
export function planInstall<Entry extends StoredCertificate>(
  input: InstallInput<Entry>,
): InstallPlan<Entry> {
  const { installed, entry } = input;
  const type = entry.certificateType;
  const existing = installed.find(
    (c) => c.certificateType === type && input.sameAs(c.certificate, input.hash),
  );
  const roots = installed.filter((c) => c.certificateType === type).map((c) => c.certificate);
  if (existing !== undefined) {
    // Already there: replaced (M05.FR.14 in 1.6, M05.FR.17 in 2.0.1).
    return { status: 'Accepted', installed: installed.map((c) => (c === existing ? entry : c)) };
  }
  if (type === input.rootType && input.additionalRootCheck && roots.length > 0) {
    // One root, replaced by one the old one signed (M05.FR.09 to .11).
    const active = roots.filter((root) => root !== input.fallbackRoot);
    const candidates = [
      ...active,
      ...(input.fallbackRoot === undefined ? [] : [input.fallbackRoot]),
    ];
    const signer = candidates.find((root) => input.verifyChain(entry.certificate, [root]));
    if (signer === undefined) return { status: 'Rejected' };
    // The old one stays installed as the fallback until the new one verified the other
    // side (M05.FR.12, .13).
    return {
      status: 'Accepted',
      newFallbackRoot: signer,
      installed: [
        ...installed.filter((c) => c.certificateType !== type),
        { ...entry, certificate: signer },
        entry,
      ],
    };
  }
  if (input.full) return { status: 'Rejected' };
  return { status: 'Accepted', installed: [...installed, entry] };
}

export interface DeleteInput<Entry extends StoredCertificate> {
  installed: readonly Entry[];
  /** Whether a certificate (PEM) has the hash data of the request. */
  matches(certificate: string): boolean;
  /** The station's own certificate (PEM): it cannot be deleted with OCPP (M04.FR.05, M04.FR.06). */
  own: string | undefined;
  /** Whether the version refuses to delete this one (a CSMS root it still needs). */
  keeps(found: Entry): boolean;
}

export type DeletePlan<Entry> =
  { status: 'Failed' | 'NotFound' } | { status: 'Accepted'; installed: Entry[]; deleted: Entry };

/** What deleting a certificate does to the store, or why it does not. */
export function planDelete<Entry extends StoredCertificate>(
  input: DeleteInput<Entry>,
): DeletePlan<Entry> {
  if (input.own !== undefined && input.matches(input.own)) return { status: 'Failed' };
  const found = input.installed.find((c) => input.matches(c.certificate));
  if (found === undefined) return { status: 'NotFound' };
  if (input.keeps(found)) return { status: 'Failed' };
  return {
    status: 'Accepted',
    installed: input.installed.filter((c) => c !== found),
    deleted: found,
  };
}
