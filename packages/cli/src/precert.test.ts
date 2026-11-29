import { mkdtemp, mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { startBuiltinCsms, type BuiltinCsms } from '@ocpp-mimic/engine';
import { runPrecertCommand, precertPackDir } from './precert.js';

const PACK_SCENARIO = `name: TC_B_20_CSMS The CSMS resets the station
station: { id: PRECERT-CS-1, persona: generic-2.0.1 }
steps:
  - csmsAction: { action: Reset, payload: { type: Immediate } }
  - expect: { received: Reset, answer: { status: Accepted } }
`;

const CONFIG = (csms: string, driver = 'driver: builtin\n') => `csms: ${csms}
ocpp: 2.0.1
${driver}stations: [CLI-1, CLI-2]
idTokens:
  valid: [V1, V2, V3]
  blocked: B1
  expired: E1
  unknown: U1
  group: { id: G, members: [G1, G2], blocked: GB }
  masterPass: { group: MP, token: M1 }
`;

const dirs: string[] = [];
let csms: BuiltinCsms | undefined;
afterEach(async () => {
  await csms?.stop();
  csms = undefined;
  for (const dir of dirs.splice(0)) await rm(dir, { recursive: true, force: true });
});

async function setup(config: string): Promise<{ pack: string; config: string; dir: string }> {
  const dir = await mkdtemp(join(tmpdir(), 'precert-cli-'));
  dirs.push(dir);
  const pack = join(dir, 'pack');
  for (const sub of ['2.0.1', 'personas', 'drivers'])
    await mkdir(join(pack, sub), { recursive: true });
  await writeFile(join(pack, '2.0.1', 'core.yaml'), PACK_SCENARIO);
  await writeFile(
    join(pack, 'drivers', 'builtin.yaml'),
    await readFile(join(precertPackDir(), 'drivers', 'builtin.yaml'), 'utf8'),
  );
  await writeFile(join(dir, 'precert.yaml'), config);
  return { pack, config: join(dir, 'precert.yaml'), dir };
}

const io = () => {
  const out: string[] = [];
  const err: string[] = [];
  return { out, err, io: { out: (l: string) => out.push(l), err: (l: string) => err.push(l) } };
};

describe('ocpp-mimic precert', () => {
  it('runs the pack with a driver and writes the reports', async () => {
    const { pack, config, dir } = await setup(CONFIG('builtin'));
    const lines = io();
    const code = await runPrecertCommand(
      {
        kind: 'precert',
        config,
        interactive: false,
        cases: [],
        reportDir: join(dir, 'report'),
        junit: join(dir, 'report', 'precert.xml'),
        allowCsms: [],
      },
      lines.io,
      pack,
    );
    expect([code, lines.err]).toEqual([0, []]);
    expect(lines.out).toContain('Core: 1 of 1 test cases passed');
    expect(await readFile(join(dir, 'report', 'precert.md'), 'utf8')).toContain(
      '| TC_B_20_CSMS | passed |',
    );
    const json = JSON.parse(await readFile(join(dir, 'report', 'precert.json'), 'utf8'));
    expect(json.testCases).toEqual([
      { profile: 'Core', testCase: 'TC_B_20', status: 'passed', scenarios: ['2.0.1/core.yaml#1'] },
    ]);
    expect(await readFile(join(dir, 'report', 'precert.xml'), 'utf8')).toContain(
      '<testsuite name="Core"',
    );
  });

  it('lets an operator make the CSMS act with --interactive', async () => {
    csms = await startBuiltinCsms({ port: 0 });
    const live = csms;
    const { pack, config } = await setup(CONFIG(live.url, ''));
    const lines = io();
    const told: string[] = [];
    const code = await runPrecertCommand(
      { kind: 'precert', config, interactive: true, cases: [], allowCsms: [] },
      {
        ...lines.io,
        operator: (instruction, request) => {
          told.push(instruction);
          void live
            .waitForConnection(request.station)
            .then((c) => c.call(request.action, request.payload as never));
        },
      },
      pack,
    );
    expect([code, lines.err]).toEqual([0, []]);
    expect(told).toEqual(['Make the CSMS send Reset to CLI-1: {"type":"Immediate"}']);
  });

  it('needs a driver unless interactive, and a valid configuration', async () => {
    const { pack, config } = await setup(CONFIG('builtin', ''));
    const lines = io();
    expect(
      await runPrecertCommand(
        { kind: 'precert', config, interactive: false, cases: [], allowCsms: [] },
        lines.io,
        pack,
      ),
    ).toBe(2);
    expect(lines.err.join('\n')).toContain('give a driver, or run with --interactive');
    const bad = await setup('csms: nowhere\n');
    const more = io();
    expect(
      await runPrecertCommand(
        { kind: 'precert', config: bad.config, interactive: false, cases: [], allowCsms: [] },
        more.io,
        bad.pack,
      ),
    ).toBe(2);
    expect(more.err.join('\n')).toContain('stations: two station ids');
  });
});
