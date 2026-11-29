import { mkdtempSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { createServer, type IncomingMessage, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import WebSocket, { WebSocketServer } from 'ws';
import { createBrowserGuard, hostNameOf, namesMachineByAddress } from './browser-guard.js';
import { startBuiltinCsms, type BuiltinCsms } from './csms/builtin-csms.js';
import { createEngine, type Engine } from './engine.js';
import { createFleet, type Fleet } from './fleet.js';
import { loadPersonas } from './personas.js';
import { openStateStore } from './state-store.js';
import { WEB_UI_HEADERS } from './static.js';

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
const request = (headers: Record<string, string>) =>
  ({
    headers: Object.fromEntries(Object.entries(headers).map(([k, v]) => [k, v])),
  }) as IncomingMessage;

describe('the browser guard', () => {
  it('reads host names, and knows which name this machine by address', () => {
    expect(hostNameOf('127.0.0.1:7300')).toBe('127.0.0.1');
    expect(hostNameOf('[::1]:7300')).toBe('::1');
    expect(hostNameOf('LocalHost')).toBe('localhost');
    for (const host of [
      '127.0.0.1:7300',
      'localhost:7300',
      'app.localhost',
      '[::1]:7300',
      '192.168.1.20:7300',
    ]) {
      expect(namesMachineByAddress(host)).toBe(true);
    }
    for (const host of ['evil.example:7300', 'my-laptop.local', 'localhost.evil.example']) {
      expect(namesMachineByAddress(host)).toBe(false);
    }
  });

  it('refuses foreign hosts and origins without a token, and nothing with one', () => {
    const open = createBrowserGuard(undefined);
    expect(open(request({ host: '127.0.0.1:7300' }))).toBeUndefined();
    expect(
      open(request({ host: '127.0.0.1:7300', origin: 'http://127.0.0.1:7300' })),
    ).toBeUndefined();
    expect(open(request({ host: 'rebind.evil.example:7300' }))).toMatch(/not an address/);
    expect(open(request({ host: '127.0.0.1:7300', origin: 'https://evil.example' }))).toMatch(
      /from https:\/\/evil\.example/,
    );
    expect(open(request({ host: '127.0.0.1:7300', origin: 'null' }))).toMatch(/from null/);
    const withToken = createBrowserGuard('secret');
    expect(
      withToken(request({ host: 'rebind.evil.example', origin: 'https://evil.example' })),
    ).toBeUndefined();
  });
});

describe('the local APIs', () => {
  let engine: Engine | undefined;
  let csms: BuiltinCsms | undefined;
  let fleet: Fleet | undefined;
  let server: Server | undefined;
  const dirs: string[] = [];
  const sockets: WebSocket[] = [];
  afterEach(async () => {
    for (const socket of sockets.splice(0)) socket.terminate();
    await fleet?.shutdown();
    await engine?.stop();
    await csms?.stop();
    server?.close();
    for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
    engine = undefined;
    csms = undefined;
    fleet = undefined;
    server = undefined;
  });
  const tempDir = () => {
    const dir = mkdtempSync(join(tmpdir(), 'local-api-'));
    dirs.push(dir);
    return dir;
  };
  /** A request with exactly these headers (fetch would set Host itself). */
  const raw = (
    url: string,
    init: { method?: string; headers?: Record<string, string>; body?: string } = {},
  ) =>
    new Promise<{ status: number; headers: IncomingMessage['headers']; body: string }>(
      (resolve, reject) => {
        const target = new URL(url);
        import('node:http').then(({ request: send }) => {
          const req = send(
            {
              host: target.hostname,
              port: target.port,
              path: target.pathname,
              method: init.method ?? 'GET',
              headers: init.headers,
            },
            (res) => {
              let body = '';
              res.on('data', (chunk: Buffer) => (body += chunk.toString()));
              res.on('end', () =>
                resolve({ status: res.statusCode ?? 0, headers: res.headers, body }),
              );
            },
          );
          req.on('error', reject);
          req.end(init.body);
        }, reject);
      },
    );

  it('refuse rebinding hosts and other origins on the engine without a token', async () => {
    const web = tempDir();
    writeFileSync(join(web, 'index.html'), '<!doctype html><title>t</title>');
    engine = createEngine({ port: 0, webRoot: web });
    const { url } = await engine.start();
    const { port } = new URL(url);
    const local = `127.0.0.1:${port}`;

    expect((await raw(`${url}/api/stations`, { headers: { host: local } })).status).toBe(200);
    expect(
      (await raw(`${url}/api/stations`, { headers: { host: `rebind.evil.example:${port}` } }))
        .status,
    ).toBe(403);
    const cross = await raw(`${url}/api/stations`, {
      method: 'POST',
      headers: { host: local, origin: 'https://evil.example', 'content-type': 'text/plain' },
      body: '{"id":"X","persona":"generic-1.6","csmsUrl":"ws://127.0.0.1:1/ocpp"}',
    });
    expect(cross.status).toBe(403);
    expect(JSON.parse(cross.body).error).toMatch(/from https:\/\/evil\.example/);
    expect(
      (await raw(`${url}/api/stations`, { headers: { host: local, origin: `http://${local}` } }))
        .status,
    ).toBe(200);
    // Health and the Web UI's files are not guarded, and the UI carries its headers.
    expect(
      (await raw(`${url}/api/health`, { headers: { host: 'rebind.evil.example' } })).status,
    ).toBe(200);
    const page = await raw(`${url}/`, { headers: { host: local } });
    expect(page.status).toBe(200);
    for (const [name, value] of Object.entries(WEB_UI_HEADERS))
      expect(page.headers[name]).toBe(value);

    // The events WebSocket: another origin is refused, the same origin is served.
    const events = `ws://${local}/api/events`;
    const refused = await new Promise<number>((resolve) => {
      const ws = new WebSocket(events, ['ocpp-mimic'], { origin: 'https://evil.example' });
      ws.on('unexpected-response', (_req, res) => resolve(res.statusCode ?? 0));
      ws.on('error', () => {});
    });
    expect(refused).toBe(403);
    const same = new WebSocket(events, ['ocpp-mimic'], { origin: `http://${local}` });
    sockets.push(same);
    await new Promise((resolve, reject) => {
      same.once('open', resolve);
      same.once('error', reject);
    });
  });

  it('let token holders through from anywhere', async () => {
    engine = createEngine({ port: 0, apiToken: 'secret' });
    const { url } = await engine.start();
    const answer = await raw(`${url}/api/stations`, {
      headers: {
        host: 'csms-lab.example',
        origin: 'https://dashboard.example',
        authorization: 'Bearer secret',
      },
    });
    expect(answer.status).toBe(200);
  });

  it("guard the built-in CSMS's control API, not its station endpoint", async () => {
    csms = await startBuiltinCsms();
    const http = csms.url.replace(/^ws/, 'http').replace(/\/ocpp$/, '');
    const { port } = new URL(http);
    const site = { method: 'PUT', body: JSON.stringify({ capacityW: 11000, stations: ['CP-1'] }) };
    expect(
      (await raw(`${http}/api/sites/S`, { ...site, headers: { host: `127.0.0.1:${port}` } }))
        .status,
    ).toBe(200);
    expect(
      (
        await raw(`${http}/api/sites/S`, {
          ...site,
          headers: { host: `rebind.evil.example:${port}` },
        })
      ).status,
    ).toBe(403);
    // A charger connects by whatever name it was given: the station endpoint is not guarded.
    const station = new WebSocket(`${csms.url}/CP-1`, ['ocpp1.6'], {
      headers: { host: `csms.site.example:${port}` },
    });
    sockets.push(station);
    await new Promise((resolve, reject) => {
      station.once('open', resolve);
      station.once('error', reject);
    });
  });

  it('take PEM files through the API only from the test PKI or --cert-dir', async () => {
    const certs = tempDir();
    writeFileSync(join(certs, 'ca.pem'), 'not a real certificate');
    engine = createEngine({ port: 0, certificateDirs: [certs] });
    const { url } = await engine.start();
    const create = (id: string, security: object) =>
      fetch(`${url}/api/stations`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          id,
          persona: 'generic-1.6',
          csmsUrl: 'ws://127.0.0.1:1/ocpp',
          start: false,
          security,
        }),
      });
    for (const path of [
      '/etc/passwd',
      join(certs, '..', 'elsewhere.pem'),
      'test-pki:../../package.json',
    ]) {
      const answer = await create('BAD', { ca: path });
      expect(answer.status).toBe(400);
      expect(((await answer.json()) as { error: string }).error).toMatch(
        /test-pki:<file> or a file under a --cert-dir/,
      );
    }
    expect((await create('PKI', { profile: 2, ca: 'test-pki:ca.crt' })).status).toBe(201);
    expect((await create('DIR', { profile: 2, ca: join(certs, 'ca.pem') })).status).toBe(201);
  });

  it('take usage hooks through the API only to this machine or allowed hosts', async () => {
    engine = createEngine({ port: 0, allowedCsms: ['ws://127.0.0.1', 'wss://csms.lab.example/'] });
    const { url } = await engine.start();
    const create = (id: string, hook: string) =>
      fetch(`${url}/api/stations`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          id,
          persona: 'generic-1.6',
          csmsUrl: 'ws://127.0.0.1:1/ocpp',
          start: false,
          usage: { sessionsPerHour: 1, remoteShare: 1, remoteStart: { url: hook } },
        }),
      });
    const bad = await create('BAD', 'http://169.254.169.254/latest/meta-data');
    expect(bad.status).toBe(400);
    expect(((await bad.json()) as { error: string }).error).toMatch(/usage\.remoteStart\.url/);
    expect((await create('LOCAL', 'http://127.0.0.1:9/start')).status).toBe(201);
    expect((await create('LAB', 'https://csms.lab.example/api/start')).status).toBe(201);
  });

  it('create the store readable by its owner only', () => {
    const path = join(tempDir(), 'state.db');
    const store = openStateStore(path);
    store.close();
    expect(statSync(path).mode & 0o777).toBe(0o600);
  });

  it('send the CSMS control token to the built-in CSMS only', { timeout: 15_000 }, async () => {
    // A CSMS on this machine that is not ocpp-mimic's: it answers OCPP, and records HTTP requests.
    const seen: { url: string; authorization?: string }[] = [];
    server = createServer((req, res) => {
      seen.push({
        url: req.url ?? '',
        ...(req.headers.authorization !== undefined && {
          authorization: req.headers.authorization,
        }),
      });
      res.writeHead(404).end();
    });
    const wss = new WebSocketServer({ noServer: true, handleProtocols: () => 'ocpp1.6' });
    server.on('upgrade', (req, socket, head) =>
      wss.handleUpgrade(req, socket, head, (ws) => {
        ws.on('message', (data) => {
          const [, id, action] = JSON.parse(data.toString()) as [number, string, string];
          const answer =
            action === 'BootNotification'
              ? { status: 'Accepted', currentTime: new Date().toISOString(), interval: 60 }
              : action === 'Heartbeat'
                ? { currentTime: new Date().toISOString() }
                : {};
          ws.send(JSON.stringify([3, id, answer]));
        });
      }),
    );
    await new Promise<void>((resolve) => server?.listen(0, '127.0.0.1', resolve));
    const { port } = server.address() as AddressInfo;
    fleet = createFleet({
      personas: await loadPersonas(),
      csmsApiToken: 'csms-secret',
      backoff: { initialDelayMs: 20, maxDelayMs: 100, factor: 2, jitter: 0 },
    });
    fleet.add({
      id: 'APP-1',
      persona: 'generic-1.6',
      csmsUrl: `ws://127.0.0.1:${port}/ocpp`,
      seed: 2,
      usage: {
        sessionsPerHour: 3600,
        stay: { min: '1s', max: '2s' },
        steps: { min: '50ms', max: '100ms' },
        evs: { 'test-5kwh': 1 },
        idTags: { unknownShare: 0 },
        remoteShare: 1,
        remoteWait: '1s',
      },
    });
    await sleep(4000);
    // It asked whether this is the built-in CSMS, and sent no command and no token.
    expect(seen.some((r) => r.url === '/api/health')).toBe(true);
    expect(
      seen.filter((r) => r.authorization !== undefined || r.url.startsWith('/api/stations')),
    ).toEqual([]);
  });
});
