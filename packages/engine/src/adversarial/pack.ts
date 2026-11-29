/**
 * The adversarial pack (M12): stations that misbehave on purpose, to see what
 * a CSMS does with them. Each case connects its own raw clients (harness.ts),
 * does one thing a hostile or broken station could do, and judges the CSMS's
 * reaction: pass, fail, observed (the spec leaves it open: the report says
 * what the CSMS did, for the tester to judge), or skipped (it does not apply
 * to this CSMS or these options).
 *
 * Only for CSMSs the tester runs or may test: the runner refuses an address
 * that --allow-csms does not admit, and the load cases keep to their caps.
 */
import type { OcppVersion } from '@ocpp-mimic/core';
import { isAllowedCsms } from '../fleet.js';
import { identityCases } from './cases-identity.js';
import { inputCases } from './cases-input.js';

export type Verdict = 'pass' | 'fail' | 'observed' | 'skipped';
export type Severity = 'low' | 'medium' | 'high';

export interface CaseContext {
  /** The CSMS's OCPP-J URL, without the station id. */
  csmsUrl: string;
  version: OcppVersion;
  /** Two station ids the CSMS knows (SteVe, for example, only takes registered ones). */
  stations: readonly [string, string];
  /** The stations' Basic Auth password, when the CSMS asks for one. */
  password?: string;
  /** A token the CSMS accepts, for cases that start transactions. */
  idToken: string;
  timeoutMs: number;
}

export interface CaseOutcome {
  verdict: Verdict;
  /** One or two sentences: what the CSMS did. */
  summary: string;
  /** Frames and events that show it. */
  evidence: string[];
}

export interface AdversarialCase {
  id: string;
  title: string;
  /** The threat it checks: a row of docs/threat-model.md, or an OCPP requirement. */
  checks: string;
  severity: Severity;
  run(context: CaseContext): Promise<CaseOutcome>;
}

export interface CaseResult extends CaseOutcome {
  id: string;
  title: string;
  checks: string;
  severity: Severity;
  durationMs: number;
}

export interface AdversarialOptions extends Omit<CaseContext, 'timeoutMs' | 'idToken'> {
  /** The CSMS addresses that may be tested (--allow-csms). */
  allowedCsms: readonly string[];
  idToken?: string;
  timeoutMs?: number;
  /** Only these cases (ids); all by default. */
  only?: readonly string[];
  /** Called as each case ends. */
  onResult?: (result: CaseResult) => void;
}

/** Every case of the pack, in the order the report lists them. */
export const ADVERSARIAL_CASES: readonly AdversarialCase[] = [...identityCases, ...inputCases];

/** Runs the pack against one CSMS; refuses an address --allow-csms does not admit. */
export async function runAdversarial(options: AdversarialOptions): Promise<CaseResult[]> {
  if (!isAllowedCsms(options.csmsUrl, options.allowedCsms)) {
    throw new Error(
      `CSMS address ${options.csmsUrl} is not allowed (allowed: ${options.allowedCsms.join(', ')}): ` +
        'test only a CSMS you run or may test, and allow it with --allow-csms',
    );
  }
  const context: CaseContext = {
    csmsUrl: options.csmsUrl,
    version: options.version,
    stations: options.stations,
    ...(options.password !== undefined && { password: options.password }),
    idToken: options.idToken ?? 'ADVERSARIAL',
    timeoutMs: options.timeoutMs ?? 3000,
  };
  const results: CaseResult[] = [];
  for (const test of ADVERSARIAL_CASES) {
    if (options.only !== undefined && !options.only.includes(test.id)) continue;
    const started = Date.now();
    let outcome: CaseOutcome;
    try {
      outcome = await test.run(context);
    } catch (error) {
      outcome = {
        verdict: 'fail',
        summary: `the case could not finish: ${error instanceof Error ? error.message : String(error)}`,
        evidence: [],
      };
    }
    const result: CaseResult = {
      id: test.id,
      title: test.title,
      checks: test.checks,
      severity: test.severity,
      ...outcome,
      durationMs: Date.now() - started,
    };
    results.push(result);
    options.onResult?.(result);
  }
  return results;
}
