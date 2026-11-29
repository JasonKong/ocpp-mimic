import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import type { Socket } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import WebSocket, { WebSocketServer } from 'ws';
import { startBuiltinCsms, type BuiltinCsms } from './csms/builtin-csms.js';
import { createEngine, type Engine } from './engine.js';
import {
  CONFIG_FILE_LIMIT,
  LOG_FILE_LIMIT,
  readBytesLimited,
  readTextLimited,
  readTextLimitedSync,
} from './read-limited.js';
import { createTransport, DEFAULT_MAX_FRAME_BYTES, type Transport } from './transport.js';

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
async function until(check: () => boolean, timeoutMs = 3000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!check()) {
    if (Date.now() > deadline) throw new Error('condition not met in time');
    await sleep(5);
  }
}

/** A 1.6 DataTransfer CALL exactly `bytes` long. */
function dataTransferOf(bytes: number, id = '1'): string {
  const empty = `[2,"${id}","DataTransfer",{"vendorId":"X","data":""}]`;
  return empty.replace('"data":""', `"data":"${'a'.repeat(bytes - empty.length)}"`);
}

/** Opens a client and resolves once it is open; `closed` resolves with the close code. */
function client(url: string, protocols: string[]) {
  const ws = new WebSocket(url, protocols);
  const closed = new Promise<number>((resolve) => ws.once('close', (code) => resolve(code)));
  ws.on('error', () => {});
  const open = new Promise<void>((resolve, reject) => {
    ws.once('open', () => resolve());
    ws.once('error', reject);
  });
  return { ws, open, closed };
}
/** Writes a frame with the reserved opcode 3, which the receiver must refuse. */
const writeInvalidFrame = (ws: WebSocket) =>
  (ws as unknown as { _socket: Socket })._socket.write(Buffer.from([0x83, 0x80, 0, 0, 0, 0]));

describe('file size limits', () => {
  let dir: string | undefined;
  afterEach(() => {
    if (dir !== undefined) rmSync(dir, { recursive: true, force: true });
    dir = undefined;
  });

  it('read a file at the limit and refuse one byte more', async () => {
    dir = mkdtempSync(join(tmpdir(), 'limits-'));
    const at = join(dir, 'at.yaml');
    const over = join(dir, 'over.yaml');
    writeFileSync(at, 'a'.repeat(2048));
    writeFileSync(over, 'a'.repeat(2049));
    expect((await readTextLimited(at, 2048)).length).toBe(2048);
    expect((await readBytesLimited(at, 2048)).length).toBe(2048);
    expect(readTextLimitedSync(at, 2048).length).toBe(2048);
    await expect(readTextLimited(over, 2048)).rejects.toThrow(/too large: 0\.00 MiB, at most/);
    await expect(readBytesLimited(over, 2048)).rejects.toThrow(/too large/);
    expect(() => readTextLimitedSync(over, 2048)).toThrow(/too large/);
    expect(CONFIG_FILE_LIMIT).toBe(8 * 1024 * 1024);
    expect(LOG_FILE_LIMIT).toBe(256 * 1024 * 1024);
  });
});

describe('frame limits', () => {
  let csms: BuiltinCsms | undefined;
  let engine: Engine | undefined;
  const sockets: WebSocket[] = [];
  const transports: Transport[] = [];
  const servers: WebSocketServer[] = [];
  afterEach(async () => {
    for (const socket of sockets.splice(0)) socket.terminate();
    for (const transport of transports.splice(0)) await transport.stop();
    for (const server of servers.splice(0)) await new Promise((resolve) => server.close(resolve));
    await csms?.stop();
    await engine?.stop();
    csms = undefined;
    engine = undefined;
  });

  it('default to 1 MiB, not the ws library 100 MiB', () => {
    expect(DEFAULT_MAX_FRAME_BYTES).toBe(1024 * 1024);
  });

  it('let the built-in CSMS take a frame at its limit and close on one byte more', async () => {
    csms = await startBuiltinCsms({ maxFrameBytes: 4096 });
    const at = client(`${csms.url}/CP-AT`, ['ocpp1.6']);
    sockets.push(at.ws);
    await at.open;
    const connection = await csms.waitForConnection('CP-AT');
    at.ws.send(dataTransferOf(4096));
    await connection.waitForCall('DataTransfer');

    const over = client(`${csms.url}/CP-OVER`, ['ocpp1.6']);
    sockets.push(over.ws);
    await over.open;
    over.ws.send(dataTransferOf(4097));
    expect(await over.closed).toBe(1009);
    // The other station is still connected, and the CSMS still answers.
    expect(at.ws.readyState).toBe(WebSocket.OPEN);
    expect(
      (await fetch(`${csms.url.replace(/^ws/, 'http').replace(/\/ocpp$/, '')}/api/health`)).status,
    ).toBe(200);
  });

  it('keep the built-in CSMS running after an invalid WebSocket frame', async () => {
    csms = await startBuiltinCsms();
    const bad = client(`${csms.url}/CP-BAD`, ['ocpp1.6']);
    sockets.push(bad.ws);
    await bad.open;
    writeInvalidFrame(bad.ws);
    expect(await bad.closed).toBe(1002);
    const good = client(`${csms.url}/CP-GOOD`, ['ocpp1.6']);
    sockets.push(good.ws);
    await good.open;
    expect(good.ws.readyState).toBe(WebSocket.OPEN);
  });

  it('close an events client that sends too much or an invalid frame, and keep the engine', async () => {
    engine = createEngine({ port: 0 });
    const { url } = await engine.start();
    const events = `${url.replace(/^http/, 'ws')}/api/events`;

    const big = client(events, ['ocpp-mimic']);
    sockets.push(big.ws);
    await big.open;
    big.ws.send('x'.repeat(64 * 1024 + 1));
    expect(await big.closed).toBe(1009);

    const bad = client(events, ['ocpp-mimic']);
    sockets.push(bad.ws);
    await bad.open;
    writeInvalidFrame(bad.ws);
    expect(await bad.closed).toBe(1002);

    expect((await fetch(`${url}/api/health`)).status).toBe(200);
  });

  it('let a station take a frame at its limit from the CSMS and close on one byte more', async () => {
    const server = new WebSocketServer({
      port: 0,
      host: '127.0.0.1',
      handleProtocols: () => 'ocpp1.6',
    });
    servers.push(server);
    await new Promise((resolve) => server.once('listening', resolve));
    const { port } = server.address() as { port: number };
    let size = 2048;
    server.on('connection', (ws) => ws.send(dataTransferOf(size, `id-${size}`)));

    const received: string[] = [];
    const events: string[] = [];
    let closes = 0;
    const transport = createTransport({
      url: `ws://127.0.0.1:${port}/ocpp`,
      chargeBoxId: 'CP-1',
      maxFrameBytes: 2048,
      backoff: { initialDelayMs: 2000, maxDelayMs: 2000, factor: 1, jitter: 0 },
      onText: (text) => received.push(text),
      onOpen: () => {},
      onClose: () => {
        closes += 1;
      },
      onEvent: (event) => {
        if (event.type === 'error') events.push(event.message);
      },
    });
    transports.push(transport);
    transport.start();
    await until(() => received.length === 1);
    expect(received[0]?.length).toBe(2048);

    size = 2049;
    await transport.stop();
    transport.start();
    await until(() => closes >= 2);
    expect(received).toHaveLength(1);
    expect(events.some((message) => /Max payload size exceeded/.test(message))).toBe(true);
  });
});
