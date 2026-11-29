import { mkdtemp, readFile, rm } from 'node:fs/promises';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { WebSocketServer } from 'ws';
import { runAdversarialCommand } from './adversarial.js';
import { parseCommand, type AdversarialCommand } from './command.js';

const dirs: string[] = [];
const servers: WebSocketServer[] = [];
afterEach(async () => {
  for (const dir of dirs.splice(0)) await rm(dir, { recursive: true, force: true });
  for (const server of servers.splice(0)) await new Promise((resolve) => server.close(resolve));
});

const command = (patch: Partial<AdversarialCommand>): AdversarialCommand => ({
  kind: 'adversarial',
  ocpp: '1.6',
  stations: ['ADVERSARIAL-1', 'ADVERSARIAL-2'],
  cases: [],
  allowCsms: [],
  ...patch,
});
const capture = () => {
  const out: string[] = [];
  const err: string[] = [];
  return { io: { out: (l: string) => out.push(l), err: (l: string) => err.push(l) }, out, err };
};

describe('ocpp-mimic adversarial', () => {
  it('parses its options', () => {
    expect(parseCommand(['adversarial'])).toEqual(command({}));
    expect(
      parseCommand([
        'adversarial',
        '--csms',
        'ws://127.0.0.1:9100/ocpp',
        '--ocpp',
        '2.1',
        '--station',
        'A',
        '--station',
        'B',
        '--case',
        'flood',
        '--timeout',
        '5s',
        '--report-dir',
        'r',
      ]),
    ).toMatchObject({
      csms: 'ws://127.0.0.1:9100/ocpp',
      ocpp: '2.1',
      stations: ['A', 'B'],
      cases: ['flood'],
      timeoutMs: 5000,
      reportDir: 'r',
    });
    for (const bad of [
      ['--ocpp', '1.5'],
      ['--station', 'A'],
      ['--station', 'A', '--station', 'A'],
      ['--csms', 'http://x'],
      ['--timeout', 'soon'],
    ]) {
      expect(parseCommand(['adversarial', ...bad])).toMatchObject({ kind: 'error' });
    }
  });

  it('tests a built-in CSMS by default and writes the reports', { timeout: 60_000 }, async () => {
    const dir = await mkdtemp(join(tmpdir(), 'adversarial-'));
    dirs.push(dir);
    const { io, out } = capture();
    const code = await runAdversarialCommand(
      command({
        cases: ['two-connections', 'field-limits', 'downgrade'],
        reportDir: dir,
        junit: join(dir, 'junit.xml'),
      }),
      io,
    );
    expect(code).toBe(0);
    expect(out[0]).toMatch(/^Testing a built-in CSMS on ws:\/\/127\.0\.0\.1:/);
    expect(out.filter((l) => /^(PASS|FAIL|OBSERVED|SKIPPED)/.test(l))).toHaveLength(3);
    expect(out).toContain('2 passed, 0 failed, 0 observed, 1 skipped');
    expect(await readFile(join(dir, 'adversarial.md'), 'utf8')).toContain(
      '# Adversarial pack report',
    );
    expect(JSON.parse(await readFile(join(dir, 'adversarial.json'), 'utf8')).results).toHaveLength(
      3,
    );
    expect(await readFile(join(dir, 'junit.xml'), 'utf8')).toContain(
      'tests="3" failures="0" skipped="1"',
    );
  });

  it(
    'exits 1 when a case fails, and 2 for a CSMS it may not test',
    { timeout: 30_000 },
    async () => {
      // A CSMS that keeps every connection: two-connections fails.
      const server = new WebSocketServer({
        port: 0,
        host: '127.0.0.1',
        handleProtocols: () => 'ocpp1.6',
      });
      servers.push(server);
      await new Promise((resolve) => server.once('listening', resolve));
      server.on('connection', (ws) =>
        ws.on('message', (data) => {
          const [, id] = JSON.parse(data.toString()) as [number, string];
          ws.send(
            JSON.stringify([
              3,
              id,
              { status: 'Accepted', currentTime: new Date().toISOString(), interval: 60 },
            ]),
          );
        }),
      );
      const { port } = server.address() as AddressInfo;
      const failing = capture();
      expect(
        await runAdversarialCommand(
          command({ csms: `ws://127.0.0.1:${port}/ocpp`, cases: ['two-connections'] }),
          failing.io,
        ),
      ).toBe(1);
      expect(failing.out.some((l) => l.startsWith('FAIL      two-connections'))).toBe(true);

      const refused = capture();
      expect(
        await runAdversarialCommand(command({ csms: 'ws://csms.example.com/ocpp' }), refused.io),
      ).toBe(2);
      expect(refused.err[0]).toMatch(/not allowed/);
    },
  );
});
