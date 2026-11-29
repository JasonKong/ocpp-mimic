/**
 * The CSMS pre-certification pack (T156): OCA's `_CSMS` test cases as
 * scenarios any CSMS can run, from `scenarios/precert/<version>/`, one file
 * per certification profile. A configuration (`precert.yaml`) names the CSMS,
 * the stations and idTokens it knows, its security profile and a driver that
 * makes it send commands; with an operator, a person does that instead.
 */
import { readdir, readFile } from 'node:fs/promises';
import { basename, dirname, isAbsolute, join, resolve } from 'node:path';
import { parse as parseYaml } from 'yaml';
import { parseCsmsDriver, type CsmsDriver, type Scenario } from '@ocpp-mimic/core';
import { parseScenarioText } from './scenario/files.js';
import { runScenario, type RunOptions, type ScenarioRunResult } from './scenario/runner.js';
import type { KnownIdToken } from './csms/builtin-csms.js';

/** The pack's station ids, replaced by the configuration's. */
export const PACK_STATIONS = ['PRECERT-CS-1', 'PRECERT-CS-2'] as const;

/** Certification profiles by pack file name. */
export const PRECERT_PROFILES: Readonly<Record<string, string>> = {
  core: 'Core',
  'advanced-security': 'Advanced Security',
  'local-auth-list': 'Local Authorization List Management',
  'smart-charging': 'Smart Charging',
  reservation: 'Reservation',
};

export interface PrecertSecurity {
  profile: 0 | 1 | 2 | 3;
  password?: string;
  ca?: string;
  cert?: string;
  key?: string;
}

export interface PrecertConfig {
  /** `builtin`, or the CSMS's ws:// or wss:// address. */
  csms: string;
  ocpp: '1.6' | '2.0.1';
  /** A driver file, or `builtin`, `citrineos` or `steve` for the pack's own. */
  driver?: string;
  /** Values for the driver's templates, over its own `vars`. */
  vars: Record<string, string | number | boolean>;
  /** Two station ids the CSMS knows. */
  stations: [string, string];
  security: PrecertSecurity;
  idTokens: {
    /** Tokens the CSMS accepts; each scenario takes the next ones, so a token a scenario left in a transaction is not reused soon. */
    valid: string[];
    blocked: string;
    expired: string;
    /** A token the CSMS does not know. */
    unknown: string;
    group: { id: string; members: [string, string] };
    masterPass: { group: string; token: string };
  };
  /** Where relative paths in it are from. */
  directory: string;
}

export type ConfigResult = { ok: true; config: PrecertConfig } | { ok: false; problems: string[] };

const isObject = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value);

/** Checks a parsed precert.yaml. */
export function parsePrecertConfig(document: unknown, directory: string): ConfigResult {
  const problems: string[] = [];
  if (!isObject(document)) return { ok: false, problems: ['precert.yaml must be a map'] };
  const text = (path: string, value: unknown): string => {
    if (typeof value === 'string' && value !== '') return value;
    problems.push(`${path}: needs a text`);
    return '';
  };
  const csms = text('csms', document.csms ?? 'builtin');
  if (csms !== 'builtin' && !/^wss?:\/\//.test(csms)) {
    problems.push('csms: `builtin` or a ws:// or wss:// address');
  }
  const ocpp = String(document.ocpp ?? '2.0.1');
  if (ocpp !== '1.6' && ocpp !== '2.0.1') problems.push('ocpp: 1.6 or 2.0.1');
  const vars: PrecertConfig['vars'] = {};
  if (document.vars !== undefined) {
    if (!isObject(document.vars)) problems.push('vars: must be a map');
    else
      for (const [key, value] of Object.entries(document.vars)) {
        if (typeof value === 'string' || typeof value === 'number' || typeof value === 'boolean') {
          vars[key] = value;
        } else problems.push(`vars.${key}: a string, number or boolean`);
      }
  }
  const stations = document.stations;
  if (
    !Array.isArray(stations) ||
    stations.length !== 2 ||
    !stations.every((s) => typeof s === 'string' && s !== '')
  ) {
    problems.push('stations: two station ids the CSMS knows');
  }
  const security: PrecertSecurity = { profile: 0 };
  if (document.security !== undefined) {
    if (!isObject(document.security)) problems.push('security: must be a map');
    else {
      const profile = document.security.profile ?? 0;
      if (profile !== 0 && profile !== 1 && profile !== 2 && profile !== 3) {
        problems.push('security.profile: 0, 1, 2 or 3');
      } else security.profile = profile;
      for (const field of ['password', 'ca', 'cert', 'key'] as const) {
        const value = document.security[field];
        if (value !== undefined) security[field] = text(`security.${field}`, value);
      }
      if ((security.profile === 1 || security.profile === 2) && security.password === undefined) {
        problems.push(`security.password: needed for profile ${security.profile}`);
      }
      if (security.profile >= 2 && security.ca === undefined) {
        problems.push(`security.ca: needed for profile ${security.profile}`);
      }
      if (security.profile === 3 && (security.cert === undefined || security.key === undefined)) {
        problems.push('security.cert and security.key: needed for profile 3');
      }
    }
  }
  const tokens = isObject(document.idTokens) ? document.idTokens : {};
  if (!isObject(document.idTokens)) problems.push('idTokens: the idTokens the CSMS knows');
  const valid = tokens.valid;
  if (!Array.isArray(valid) || valid.length < 3 || !valid.every((t) => typeof t === 'string')) {
    problems.push('idTokens.valid: at least three tokens the CSMS accepts');
  }
  const group = isObject(tokens.group) ? tokens.group : {};
  const members = group.members;
  if (
    !Array.isArray(members) ||
    members.length !== 2 ||
    !members.every((t) => typeof t === 'string')
  ) {
    problems.push('idTokens.group.members: two accepted tokens of the group');
  }
  const masterPass = isObject(tokens.masterPass) ? tokens.masterPass : {};
  const idTokens = {
    valid: (valid as string[]) ?? [],
    blocked: text('idTokens.blocked', tokens.blocked),
    expired: text('idTokens.expired', tokens.expired),
    unknown: text('idTokens.unknown', tokens.unknown),
    group: { id: text('idTokens.group.id', group.id), members: members as [string, string] },
    masterPass: {
      group: text('idTokens.masterPass.group', masterPass.group),
      token: text('idTokens.masterPass.token', masterPass.token),
    },
  };
  const driver = document.driver;
  if (driver !== undefined && (typeof driver !== 'string' || driver === '')) {
    problems.push('driver: a driver file, or builtin, citrineos or steve');
  }
  if (problems.length > 0) return { ok: false, problems };
  return {
    ok: true,
    config: {
      csms,
      ocpp: ocpp as PrecertConfig['ocpp'],
      ...(typeof driver === 'string' && { driver }),
      vars,
      stations: stations as [string, string],
      security,
      idTokens,
      directory,
    },
  };
}

/** Reads a precert.yaml. */
export async function loadPrecertConfig(file: string): Promise<ConfigResult> {
  let text: string;
  try {
    text = await readFile(file, 'utf8');
  } catch (error) {
    return {
      ok: false,
      problems: [`${file}: ${error instanceof Error ? error.message : String(error)}`],
    };
  }
  let document: unknown;
  try {
    document = parseYaml(text);
  } catch (error) {
    return {
      ok: false,
      problems: [`${file}: ${error instanceof Error ? error.message : String(error)}`],
    };
  }
  const result = parsePrecertConfig(document, dirname(resolve(file)));
  return result.ok ? result : { ok: false, problems: result.problems.map((p) => `${file}: ${p}`) };
}

/** The pack's driver by name (`builtin`, `citrineos`, `steve`), or a driver file. */
export async function loadPrecertDriver(
  name: string,
  packDir: string,
  directory: string,
): Promise<{ ok: true; driver: CsmsDriver } | { ok: false; problems: string[] }> {
  const file = /^[a-z0-9-]+$/.test(name)
    ? join(packDir, 'drivers', `${name}.yaml`)
    : isAbsolute(name)
      ? name
      : resolve(directory, name);
  let document: unknown;
  try {
    document = parseYaml(await readFile(file, 'utf8'));
  } catch (error) {
    return {
      ok: false,
      problems: [`driver ${name}: ${error instanceof Error ? error.message : String(error)}`],
    };
  }
  return parseCsmsDriver(document, basename(file));
}

/** The test case ids a scenario name carries, `TC_B_01` from `TC_B_01_CSMS`. */
export function nameTestCases(name: string): string[] {
  return [...new Set([...name.matchAll(/\b(TC_[A-Z]_\d+)_CSMS\b/g)].map((m) => m[1] ?? ''))];
}

export interface PrecertResult extends ScenarioRunResult {
  profile: string;
  testCases: string[];
}

export interface PrecertRunOptions {
  config: PrecertConfig;
  packDir: string;
  /** With an operator, a person makes the CSMS act; otherwise the driver does. */
  operator?: (instruction: string) => void;
  driver?: CsmsDriver;
  /** Only scenarios naming one of these test cases (`TC_B_01`). */
  only?: readonly string[];
  /** CSMS addresses allowed besides this machine. */
  allowCsms?: readonly string[];
  onResult?: (result: PrecertResult) => void;
}

/** The variables a scenario gets: the configuration's idTokens, with the next valid ones. */
export function precertVars(config: PrecertConfig, index: number): Record<string, string> {
  const valid = config.idTokens.valid;
  const at = (n: number) => valid[(index * 3 + n) % valid.length] ?? '';
  return {
    validToken: at(0),
    validToken2: at(1),
    validToken3: at(2),
    blockedToken: config.idTokens.blocked,
    expiredToken: config.idTokens.expired,
    unknownToken: config.idTokens.unknown,
    groupId: config.idTokens.group.id,
    groupToken: config.idTokens.group.members[0],
    groupToken2: config.idTokens.group.members[1],
    masterPassGroup: config.idTokens.masterPass.group,
    masterPassToken: config.idTokens.masterPass.token,
  };
}

/** What the built-in CSMS knows when the pack runs against it. */
export function builtinTokens(config: PrecertConfig): Record<string, KnownIdToken> {
  const { idTokens } = config;
  return {
    [idTokens.blocked]: { status: 'Blocked' },
    [idTokens.expired]: { status: 'Expired' },
    [idTokens.unknown]: { status: 'Invalid' },
    [idTokens.group.members[0]]: { status: 'Accepted', group: idTokens.group.id },
    [idTokens.group.members[1]]: { status: 'Accepted', group: idTokens.group.id },
    [idTokens.masterPass.token]: { status: 'Accepted', group: idTokens.masterPass.group },
  };
}

/** The pack's scenarios for the configuration's version, with its stations and security. */
export async function loadPack(
  config: PrecertConfig,
  packDir: string,
): Promise<
  | { ok: true; scenarios: { file: string; profile: string; label: string; scenario: Scenario }[] }
  | { ok: false; problems: string[] }
> {
  const dir = join(packDir, config.ocpp);
  const names = (await readdir(dir)).filter((f) => f.endsWith('.yaml')).sort();
  const problems: string[] = [];
  const scenarios: { file: string; profile: string; label: string; scenario: Scenario }[] = [];
  for (const name of names) {
    const file = join(dir, name);
    const text = PACK_STATIONS.reduce(
      (all, id, i) => all.split(id).join(config.stations[i] ?? id),
      await readFile(file, 'utf8'),
    );
    const parsed = parseScenarioText(text, file, `${config.ocpp}/${name}`);
    problems.push(...parsed.errors);
    const profile = PRECERT_PROFILES[name.replace(/\.yaml$/, '')] ?? name;
    for (const document of parsed.documents) {
      problems.push(...document.errors);
      if (document.scenario === undefined) continue;
      const { security } = config;
      for (const station of document.scenario.stations) {
        if (security.profile > 0) {
          if (security.password !== undefined) station.password = security.password;
          station.security = {
            ...station.security,
            profile: security.profile,
            ...(security.ca !== undefined && { ca: resolve(config.directory, security.ca) }),
            ...(security.cert !== undefined && { cert: resolve(config.directory, security.cert) }),
            ...(security.key !== undefined && { key: resolve(config.directory, security.key) }),
          };
        }
      }
      scenarios.push({ file: name, profile, label: document.label, scenario: document.scenario });
    }
  }
  return problems.length > 0 ? { ok: false, problems } : { ok: true, scenarios };
}

/** Runs the pack one scenario at a time. */
export async function runPrecert(options: PrecertRunOptions): Promise<PrecertResult[]> {
  const { config, packDir } = options;
  const pack = await loadPack(config, packDir);
  if (!pack.ok) throw new Error(pack.problems.join('\n'));
  const results: PrecertResult[] = [];
  const builtin = config.csms === 'builtin';
  let index = 0;
  for (const { profile, label, scenario } of pack.scenarios) {
    const testCases = nameTestCases(scenario.name);
    if (options.only !== undefined && options.only.length > 0) {
      if (!testCases.some((tc) => options.only?.includes(tc))) continue;
    }
    const vars: Record<string, string> = {
      ...Object.fromEntries(Object.entries(config.vars).map(([k, v]) => [k, String(v)])),
      ...precertVars(config, index++),
    };
    const runOptions: RunOptions = {
      vars,
      personaDirs: [join(packDir, 'personas')],
      ...(!builtin && {
        csms: config.csms,
        allowCsms: [config.csms, ...(options.allowCsms ?? [])],
      }),
      ...(builtin && { builtinIdTokens: builtinTokens(config) }),
      ...(options.operator !== undefined
        ? { csmsActions: { operator: options.operator } }
        : options.driver !== undefined
          ? { csmsActions: { driver: options.driver } }
          : {}),
    };
    const result: PrecertResult = {
      ...(await runScenario(scenario, label, runOptions)),
      profile,
      testCases,
    };
    results.push(result);
    options.onResult?.(result);
  }
  return results;
}

/** Per certification profile and test case: passed when every scenario naming it passed. */
export function precertByTestCase(
  results: readonly PrecertResult[],
): { profile: string; testCase: string; status: 'passed' | 'failed'; scenarios: string[] }[] {
  const rows = new Map<
    string,
    { profile: string; testCase: string; status: 'passed' | 'failed'; scenarios: string[] }
  >();
  for (const result of results) {
    for (const testCase of result.testCases) {
      const key = `${result.profile} ${testCase}`;
      const row = rows.get(key) ?? {
        profile: result.profile,
        testCase,
        status: 'passed' as const,
        scenarios: [],
      };
      row.scenarios.push(result.label);
      if (result.status !== 'passed') row.status = 'failed';
      rows.set(key, row);
    }
  }
  const order = Object.values(PRECERT_PROFILES);
  return [...rows.values()].sort(
    (a, b) =>
      order.indexOf(a.profile) - order.indexOf(b.profile) ||
      a.testCase.localeCompare(b.testCase, 'en', { numeric: true }),
  );
}

/** The Markdown report: per certification profile, each test case with its outcome. */
export function precertMarkdown(
  results: readonly PrecertResult[],
  config: PrecertConfig,
  driverName: string,
): string {
  const rows = precertByTestCase(results);
  const lines = [
    '# Pre-certification rehearsal',
    '',
    `CSMS: ${config.csms === 'builtin' ? 'the built-in CSMS' : config.csms} (OCPP ${config.ocpp}, security profile ${config.security.profile}), commands by ${driverName}.`,
    '',
    'A rehearsal with ocpp-mimic, not OCA certification: it follows the test cases of OCPP 2.0.1 Part 6 with its own scenarios.',
    '',
  ];
  for (const profile of [...new Set(rows.map((r) => r.profile))]) {
    const of = rows.filter((r) => r.profile === profile);
    const passed = of.filter((r) => r.status === 'passed').length;
    lines.push(
      `## ${profile}: ${passed} of ${of.length} test cases passed`,
      '',
      '| Test case | Result | Scenarios |',
      '| --- | --- | --- |',
    );
    for (const row of of)
      lines.push(`| ${row.testCase}_CSMS | ${row.status} | ${row.scenarios.join(', ')} |`);
    lines.push('');
  }
  const failing = results.filter((r) => r.status !== 'passed');
  if (failing.length > 0) {
    lines.push('## What failed', '');
    for (const result of failing) {
      const step = result.steps.find((s) => s.status === 'failed');
      const why =
        result.error ??
        (step === undefined ? result.status : `${step.label}: ${step.message ?? 'failed'}`);
      lines.push(`- ${result.label} ${result.name}: ${why.replace(/\n/g, ' ')}`);
    }
    lines.push('');
  }
  return lines.join('\n');
}
