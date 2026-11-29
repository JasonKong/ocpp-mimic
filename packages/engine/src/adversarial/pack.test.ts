import type { AddressInfo } from 'node:net';
import { afterEach, describe, expect, it } from 'vitest';
import { WebSocketServer } from 'ws';
import { startBuiltinCsms, type BuiltinCsms } from '../csms/builtin-csms.js';
import { DEFAULT_ALLOWED_CSMS } from '../fleet.js';
import { testPki } from '../test-pki.js';
import { boot, rawConnect } from './harness.js';
import { LOAD_CAPS } from './cases-input.js';
import { ADVERSARIAL_CASES, runAdversarial, type CaseResult } from './pack.js';

let csms: BuiltinCsms | undefined;
afterEach(async () => {
  await csms?.stop();
  csms = undefined;
});

const byId = (results: readonly CaseResult[]) => new Map(results.map((r) => [r.id, r]));

describe('the adversarial pack', () => {
  it('refuses a CSMS --allow-csms does not admit, before connecting anywhere', async () => {
    await expect(
      runAdversarial({
        csmsUrl: 'ws://csms.example.com/ocpp',
        version: '1.6',
        stations: ['A', 'B'],
        allowedCsms: DEFAULT_ALLOWED_CSMS,
      }),
    ).rejects.toThrow(/not allowed .*--allow-csms/);
  });

  it('connects raw clients as a case wants, and answers the CSMS with NotImplemented', async () => {
    csms = await startBuiltinCsms({ password: 'secret' });
    const refused = await rawConnect({
      url: csms.url,
      id: 'RAW-1',
      subprotocols: ['ocpp1.6'],
      password: 'wrong',
    });
    expect(refused).toMatchObject({ ok: false, status: 401 });
    const connected = await rawConnect({
      url: csms.url,
      id: 'RAW-1',
      subprotocols: ['ocpp1.6'],
      password: 'secret',
    });
    if (!connected.ok) throw new Error(connected.error);
    expect(await boot(connected.client, '1.6')).toBe('Accepted');
    const connection = await csms.waitForConnection('RAW-1');
    const answer = await connection.call('ClearCache', {});
    expect(answer).toMatchObject({ type: 4, errorCode: 'NotImplemented' });
    expect(connected.client.log.some((line) => line.startsWith('→ [4,'))).toBe(true);
    connected.client.close();
  });

  it('retries a refused upgrade only when asked, keeping each refusal as evidence', async () => {
    // Refuses the first two upgrades, as a CSMS that still counts the id as connected.
    let refusals = 2;
    const server = new WebSocketServer({
      port: 0,
      host: '127.0.0.1',
      verifyClient: (_info, done) => (refusals-- > 0 ? done(false, 401) : done(true)),
    });
    await new Promise((resolve) => server.once('listening', resolve));
    const url = `ws://127.0.0.1:${(server.address() as AddressInfo).port}`;
    try {
      const once = await rawConnect({ url, id: 'RETRY', subprotocols: [] });
      expect(once).toMatchObject({ ok: false, status: 401 });
      const retried = await rawConnect({ url, id: 'RETRY', subprotocols: [], retryRefused: true });
      if (!retried.ok) throw new Error(retried.error);
      expect(retried.client.log.filter((l) => l === 'refused: HTTP 401')).toHaveLength(1);
      expect(retried.client.log.some((l) => l.startsWith('retrying in 100 ms'))).toBe(true);
      expect(retried.client.log.at(-1)).toMatch(/^open/);
      retried.client.close();
    } finally {
      await new Promise((resolve) => server.close(resolve));
    }
  });

  for (const version of ['1.6', '2.0.1', '2.1'] as const) {
    it(
      `gives every case a verdict and evidence against the built-in CSMS on ${version}`,
      { timeout: 120_000 },
      async () => {
        csms = await startBuiltinCsms();
        const seen: string[] = [];
        const results = await runAdversarial({
          csmsUrl: csms.url,
          version,
          stations: [`ADV-${version}-A`, `ADV-${version}-B`],
          allowedCsms: DEFAULT_ALLOWED_CSMS,
          onResult: (result) => seen.push(result.id),
        });
        expect(results.map((r) => r.id)).toEqual(ADVERSARIAL_CASES.map((c) => c.id));
        expect(seen).toEqual(results.map((r) => r.id));
        for (const result of results) {
          expect(['pass', 'fail', 'observed', 'skipped']).toContain(result.verdict);
          expect(result.summary.length).toBeGreaterThan(10);
          if (result.verdict !== 'skipped') expect(result.evidence.length).toBeGreaterThan(0);
        }
        const results_ = byId(results);
        // T151: the built-in CSMS passes every case that has a verdict.
        expect(
          results.filter((r) => r.verdict === 'fail').map((r) => `${r.id}: ${r.summary}`),
        ).toEqual([]);
        // Without a password, any id gets in: observed, not failed.
        expect(results_.get('credentials')?.verdict).toBe('observed');
        // The built-in CSMS refuses connections without a subprotocol it speaks.
        expect(results_.get('subprotocol')?.verdict).toBe('pass');
        // Tested on ws://: nothing to downgrade.
        expect(results_.get('downgrade')?.verdict).toBe('skipped');
        // The limits of T144 hold, and the CSMS still serves after the heavy cases.
        expect(results_.get('oversized-frame')).toMatchObject({
          verdict: 'pass',
          summary: expect.stringMatching(/1009/),
        });
        expect(results_.get('invalid-utf8')).toMatchObject({
          verdict: 'pass',
          summary: expect.stringMatching(/1007/),
        });
        expect(results_.get('flood')).toMatchObject({
          verdict: 'pass',
          summary: expect.stringMatching(/500 answered/),
        });
        expect(results_.get('slow-client')?.verdict).toBe('pass');
        // The probes name their marker, for the tester to search for.
        const probes = results_.get('injection-probes');
        expect(probes?.verdict).toBe('observed');
        const marker = /marker (ADV[0-9A-Z]+)/.exec(probes?.summary ?? '')?.[1];
        expect(probes?.evidence.some((line) => marker !== undefined && line.includes(marker))).toBe(
          true,
        );
      },
    );
  }

  it('keeps its load cases small', () => {
    expect(LOAD_CAPS).toEqual({
      floodMessages: 500,
      connections: 25,
      frameBytes: 8 * 1024 * 1024,
      slowMs: 6000,
    });
  });

  it('passes the downgrade case when wss:// does not take plain ws://', async () => {
    csms = await startBuiltinCsms({
      tls: { cert: testPki('server.crt'), key: testPki('server.key'), ca: testPki('ca.crt') },
    });
    expect(csms.url).toMatch(/^wss:/);
    const [downgrade] = await runAdversarial({
      csmsUrl: csms.url,
      version: '2.0.1',
      stations: ['TLS-A', 'TLS-B'],
      allowedCsms: DEFAULT_ALLOWED_CSMS,
      only: ['downgrade'],
    });
    expect(downgrade).toMatchObject({ id: 'downgrade', verdict: 'pass' });
  });

  it(
    'passes the credentials case against a CSMS with a password',
    { timeout: 30_000 },
    async () => {
      csms = await startBuiltinCsms({ password: 'secret' });
      const results = byId(
        await runAdversarial({
          csmsUrl: csms.url,
          version: '1.6',
          stations: ['PW-A', 'PW-B'],
          password: 'secret',
          allowedCsms: DEFAULT_ALLOWED_CSMS,
          only: ['credentials', 'transaction-id-reuse'],
        }),
      );
      expect([...results.keys()]).toEqual(['credentials', 'transaction-id-reuse']);
      expect(results.get('credentials')).toMatchObject({
        verdict: 'pass',
        summary: expect.stringMatching(/401/),
      });
      // With the password, the other cases still get in.
      expect(results.get('transaction-id-reuse')?.verdict).toBe('pass');
    },
  );
});
