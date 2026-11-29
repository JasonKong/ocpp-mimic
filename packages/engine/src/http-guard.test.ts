import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { createServer, type Server } from 'node:http';
import { connect, type AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { startBuiltinCsms, type BuiltinCsms } from './csms/builtin-csms.js';
import { createEngine, type Engine } from './engine.js';
import { decodeSegment, guardRequest, guardUpgrade } from './http-guard.js';

/** Sends raw bytes to a port and resolves with the status line of the answer ('' when none). */
function raw(port: number, request: string): Promise<string> {
  return new Promise((resolve, reject) => {
    let data = '';
    const done = () => resolve(data.split('\r\n')[0] ?? '');
    const socket = connect(port, '127.0.0.1', () => socket.write(request));
    socket.on('data', (chunk: Buffer) => (data += chunk.toString()));
    socket.on('close', done);
    socket.on('error', reject);
    socket.setTimeout(2000, () => socket.destroy());
  });
}
const get = (target: string) => `GET ${target} HTTP/1.1\r\nHost: x\r\nConnection: close\r\n\r\n`;
const upgradeTo = (target: string) =>
  `GET ${target} HTTP/1.1\r\nHost: x\r\nUpgrade: websocket\r\nConnection: Upgrade\r\n` +
  'Sec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==\r\nSec-WebSocket-Version: 13\r\n' +
  'Sec-WebSocket-Protocol: ocpp1.6\r\n\r\n';
const portOf = (url: string) => Number(new URL(url.replace(/^ws/, 'http')).port);

describe('guards', () => {
  let server: Server | undefined;
  afterEach(() => {
    server?.close();
    server = undefined;
  });

  it('decodes path segments without throwing', () => {
    expect(decodeSegment('CP%201')).toBe('CP 1');
    expect(decodeSegment('%')).toBeUndefined();
    expect(decodeSegment('%E0%A4%A')).toBeUndefined();
  });

  it('turns a handler that throws or rejects into a 500, and reports it', async () => {
    const reported: string[] = [];
    server = createServer(
      guardRequest(
        (req) => {
          if (req.url === '/throw') throw new Error('boom');
          return Promise.reject(new Error('later'));
        },
        (message) => reported.push(message),
      ),
    );
    await new Promise<void>((resolve) => server?.listen(0, '127.0.0.1', resolve));
    const { port } = server.address() as AddressInfo;
    expect(await raw(port, get('/throw'))).toBe('HTTP/1.1 500 Internal Server Error');
    expect(await raw(port, get('/reject'))).toBe('HTTP/1.1 500 Internal Server Error');
    expect(reported).toEqual(['GET request failed: boom', 'GET request failed: later']);
  });

  it('closes the socket of an upgrade handler that throws', async () => {
    const reported: string[] = [];
    server = createServer();
    server.on(
      'upgrade',
      guardUpgrade(
        () => {
          throw new Error('boom');
        },
        (message) => reported.push(message),
      ),
    );
    await new Promise<void>((resolve) => server?.listen(0, '127.0.0.1', resolve));
    const { port } = server.address() as AddressInfo;
    expect(await raw(port, upgradeTo('/'))).toBe('');
    expect(reported).toEqual(['WebSocket upgrade failed: boom']);
  });
});

describe('malformed requests', () => {
  let engine: Engine | undefined;
  let csms: BuiltinCsms | undefined;
  let web: string | undefined;
  afterEach(async () => {
    await engine?.stop();
    await csms?.stop();
    if (web !== undefined) rmSync(web, { recursive: true, force: true });
    engine = undefined;
    csms = undefined;
    web = undefined;
  });

  it('get a 400 from the engine, which keeps running', async () => {
    web = mkdtempSync(join(tmpdir(), 'web-'));
    writeFileSync(join(web, 'index.html'), '<!doctype html><title>t</title>');
    engine = createEngine({ port: 0, webRoot: web, apiToken: 'secret' });
    const port = portOf((await engine.start()).url);

    // A target new URL cannot parse, and paths that are not valid percent-encoding:
    // the static files and the routes run before or without the token.
    expect(await raw(port, get('http://['))).toBe('HTTP/1.1 400 Bad Request');
    expect(await raw(port, get('/%'))).toBe('HTTP/1.1 400 Bad Request');
    expect(await raw(port, upgradeTo('http://['))).toBe('HTTP/1.1 400 Bad Request');
    expect(
      await raw(
        port,
        'GET /api/stations/%ZZ HTTP/1.1\r\nHost: x\r\nAuthorization: Bearer secret\r\nConnection: close\r\n\r\n',
      ),
    ).toBe('HTTP/1.1 400 Bad Request');

    expect(await raw(port, get('/api/health'))).toBe('HTTP/1.1 200 OK');
    expect(await raw(port, get('/'))).toBe('HTTP/1.1 200 OK');
  });

  it('get a 400 from the built-in CSMS, which keeps running', async () => {
    csms = await startBuiltinCsms();
    const port = portOf(csms.url);

    expect(await raw(port, get('http://['))).toBe('HTTP/1.1 400 Bad Request');
    expect(await raw(port, upgradeTo('http://['))).toBe('HTTP/1.1 404 Not Found');
    expect(await raw(port, upgradeTo('/ocpp/%ZZ'))).toBe('HTTP/1.1 400 Bad Request');
    for (const path of ['/api/stations/%ZZ/remote-start', '/api/sites/%ZZ', '/api/accounts/%']) {
      const request = `POST ${path} HTTP/1.1\r\nHost: 127.0.0.1\r\nContent-Length: 2\r\nConnection: close\r\n\r\n{}`;
      expect(await raw(port, request)).toBe('HTTP/1.1 400 Bad Request');
    }

    expect(await raw(port, get('/api/health'))).toBe('HTTP/1.1 200 OK');
  });
});
