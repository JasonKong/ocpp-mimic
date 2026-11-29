import { mkdtemp, mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { startBuiltinCsms, type BuiltinCsms } from './csms/builtin-csms.js';
import {
  builtinTokens,
  loadPack,
  loadPrecertDriver,
  parsePrecertConfig,
  precertByTestCase,
  precertMarkdown,
  precertVars,
  runPrecert,
  validTokensUsed,
  type PrecertConfig,
} from './precert.js';

const REPO_PACK = join(import.meta.dirname, '../../../scenarios/precert');

const CONFIG = {
  csms: 'builtin',
  ocpp: '2.0.1',
  driver: 'builtin',
  stations: ['CS-A', 'CS-B'],
  idTokens: {
    valid: ['V1', 'V2', 'V3', 'V4'],
    blocked: 'B1',
    expired: 'E1',
    unknown: 'U1',
    group: { id: 'G', members: ['G1', 'G2'], blocked: 'GB' },
    masterPass: { group: 'MP', token: 'M1' },
  },
};

const config = (changes: Record<string, unknown> = {}): PrecertConfig => {
  const result = parsePrecertConfig({ ...CONFIG, ...changes }, '/configs');
  if (!result.ok) throw new Error(result.problems.join('\n'));
  return result.config;
};

const SCENARIOS = `name: TC_B_20_CSMS The CSMS resets the station
station:
  id: PRECERT-CS-1
  persona: generic-2.0.1
  deviceModel: { AuthCtrlr: { MasterPassGroupId: '{{masterPassGroup}}' } }
steps:
  - csmsAction: { action: Reset, payload: { type: Immediate } }
  - expect: { received: Reset, answer: { status: Accepted } }
---
name: TC_C_06_CSMS A blocked token
station: { id: PRECERT-CS-1, persona: generic-2.0.1 }
steps:
  - presentCard: { idToken: '{{blockedToken}}', result: rejected }
  - presentCard: { idToken: '{{validToken}}', result: authorized }
`;

const dirs: string[] = [];
let csms: BuiltinCsms | undefined;
afterEach(async () => {
  await csms?.stop();
  csms = undefined;
  for (const dir of dirs.splice(0)) await rm(dir, { recursive: true, force: true });
});

/** A pack with one 2.0.1 core file and the repository's built-in driver. */
async function pack(text = SCENARIOS): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), 'precert-'));
  dirs.push(dir);
  await mkdir(join(dir, '2.0.1'));
  await mkdir(join(dir, 'personas'));
  await mkdir(join(dir, 'drivers'));
  await writeFile(join(dir, '2.0.1', 'core.yaml'), text);
  await writeFile(
    join(dir, 'drivers', 'builtin.yaml'),
    await readFile(join(REPO_PACK, 'drivers', 'builtin.yaml'), 'utf8'),
  );
  return dir;
}

describe('precert configuration', () => {
  it('reads a configuration and says what is missing', () => {
    expect(config()).toMatchObject({
      csms: 'builtin',
      stations: ['CS-A', 'CS-B'],
      stationsPerScenario: false,
      security: { profile: 0 },
    });
    const bad = parsePrecertConfig(
      {
        csms: 'http://wrong',
        ocpp: '2.1',
        stations: ['one'],
        security: { profile: 2 },
        idTokens: { valid: ['A'] },
      },
      '/',
    );
    expect(bad.ok).toBe(false);
    expect(!bad.ok && bad.problems).toEqual(
      expect.arrayContaining([
        expect.stringContaining('csms:'),
        expect.stringContaining('ocpp: 1.6 or 2.0.1'),
        expect.stringContaining('stations:'),
        expect.stringContaining('security.password'),
        expect.stringContaining('security.ca'),
        expect.stringContaining('idTokens.valid'),
      ]),
    );
  });

  it('asks the 1.6 part for valid tokens only', () => {
    const result = parsePrecertConfig(
      { ocpp: '1.6', stations: ['A', 'B'], idTokens: { valid: ['T1', 'T2', 'T3'] } },
      '/',
    );
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(precertVars(result.config, 0)).toEqual({
      validToken: 'T1',
      validToken2: 'T2',
      validToken3: 'T3',
    });
    expect(builtinTokens(result.config)).toEqual({});
  });

  it('hands out the next valid tokens, and tells the built-in CSMS the others', () => {
    expect(precertVars(config(), 3)).toMatchObject({
      validToken: 'V4',
      validToken2: 'V1',
      blockedToken: 'B1',
      groupId: 'G',
      groupBlockedToken: 'GB',
      masterPassToken: 'M1',
    });
    expect(builtinTokens(config())).toEqual({
      B1: { status: 'Blocked' },
      E1: { status: 'Expired' },
      U1: { status: 'Invalid' },
      G1: { status: 'Accepted', group: 'G' },
      G2: { status: 'Accepted', group: 'G' },
      GB: { status: 'Blocked', group: 'G' },
      M1: { status: 'Accepted', group: 'MP' },
    });
  });
});

describe('the precert pack', () => {
  it('puts in the stations, groups and security, a station per scenario when asked', async () => {
    const dir = await pack();
    const loaded = await loadPack(
      config({
        stationsPerScenario: true,
        security: { profile: 1, password: 'precert-password-01' },
      }),
      dir,
    );
    expect(loaded.ok).toBe(true);
    if (!loaded.ok) return;
    const [first, second] = loaded.scenarios;
    expect(first?.profile).toBe('Core');
    expect(first?.scenario.stations[0]).toMatchObject({
      id: 'CS-A-1',
      password: 'precert-password-01',
      security: { profile: 1 },
      deviceModel: { AuthCtrlr: { MasterPassGroupId: 'MP' } },
    });
    expect(second?.scenario.stations[0]?.id).toBe('CS-A-2');
    expect(validTokensUsed(first!.scenario)).toBe(0);
    expect(validTokensUsed(second!.scenario)).toBe(1);
  });

  it('runs against the built-in CSMS with its driver and reports by test case', async () => {
    const dir = await pack();
    const cfg = config();
    const driver = await loadPrecertDriver('builtin', dir, cfg.directory);
    expect(driver.ok).toBe(true);
    if (!driver.ok) return;
    const results = await runPrecert({ config: cfg, packDir: dir, driver: driver.driver });
    expect(results.map((r) => [r.testCases, r.status, r.error])).toEqual([
      [['TC_B_20'], 'passed', undefined],
      [['TC_C_06'], 'passed', undefined],
    ]);
    expect(precertByTestCase(results)).toEqual([
      { profile: 'Core', testCase: 'TC_B_20', status: 'passed', scenarios: ['2.0.1/core.yaml#1'] },
      { profile: 'Core', testCase: 'TC_C_06', status: 'passed', scenarios: ['2.0.1/core.yaml#2'] },
    ]);
    const markdown = precertMarkdown(results, cfg, 'the built-in CSMS driver');
    expect(markdown).toContain('## Core: 2 of 2 test cases passed');
    expect(markdown).toContain('| TC_B_20_CSMS | passed | 2.0.1/core.yaml#1 |');
    // Only the test cases asked for.
    const only = await runPrecert({
      config: cfg,
      packDir: dir,
      driver: driver.driver,
      only: ['TC_C_06'],
    });
    expect(only.map((r) => r.testCases)).toEqual([['TC_C_06']]);
  });

  it('waits for an operator to make the CSMS send the command (interactive)', async () => {
    csms = await startBuiltinCsms({ port: 0 });
    const live = csms;
    const dir = await pack(SCENARIOS.split('\n---\n')[0]);
    const told: string[] = [];
    const results = await runPrecert({
      config: config({ csms: live.url }),
      packDir: dir,
      operator: (instruction, request) => {
        told.push(instruction);
        // The operator does it on the CSMS: here, through the CSMS's own connection.
        void live
          .waitForConnection(request.station)
          .then((connection) => connection.call(request.action, request.payload as never));
      },
    });
    expect(results.map((r) => [r.status, r.error])).toEqual([['passed', undefined]]);
    expect(told).toEqual(['Make the CSMS send Reset to CS-A: {"type":"Immediate"}']);
  });
});
