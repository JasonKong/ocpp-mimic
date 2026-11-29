/**
 * The adversarial pack's own client: a WebSocket that connects to a CSMS under
 * any station id and subprotocol, sends any text, and keeps every frame it sent
 * and received as evidence. It is not a station: it does only what a case tells
 * it to, and answers the CSMS's own calls with a CALLERROR.
 */
import { MESSAGE_SETS, trimEnd, type OcppVersion } from '@ocpp-mimic/core';
import WebSocket from 'ws';

export interface RawConnectOptions {
  /** The CSMS's OCPP-J URL; the station id is appended as the last path segment. */
  url: string;
  id: string;
  /** Subprotocols to offer; none offers no subprotocol at all. */
  subprotocols: readonly string[];
  /** Basic Auth password (the user name is the station id). */
  password?: string;
  timeoutMs?: number;
  /**
   * Retry an upgrade the CSMS refuses, after each of RECONNECT_DELAYS_MS: for a connection
   * a case needs, since some CSMSs (CitrineOS among them) refuse a station id for a moment
   * after its connection closed, still counting it as connected. Every refusal stays in the log.
   */
  retryRefused?: boolean;
}

/** The pauses before each retry of a refused upgrade, when `retryRefused` asks for them. */
export const RECONNECT_DELAYS_MS: readonly number[] = [100, 250, 500, 1000];

export type CallOutcome =
  | { kind: 'result'; payload: unknown }
  | { kind: 'error'; code: string; description: string }
  | { kind: 'timeout' }
  | { kind: 'closed'; code: number };

export interface RawClient {
  /** The subprotocol the CSMS chose ('' for none). */
  readonly protocol: string;
  /** Every frame sent (→) and received (←), and the close (×), in order. */
  readonly log: readonly string[];
  readonly open: boolean;
  send(text: string): void;
  /** Sends bytes as a text frame as they are, valid UTF-8 or not. */
  sendBytes(bytes: Buffer): void;
  /** Sends a CALL and waits for its answer. */
  call(action: string, payload: object, timeoutMs?: number): Promise<CallOutcome>;
  /** Resolves with the close code once the connection closes, or undefined after `timeoutMs`. */
  closed(timeoutMs: number): Promise<number | undefined>;
  close(): void;
}

export type ConnectOutcome =
  { ok: true; client: RawClient } | { ok: false; status?: number; error: string; log: string[] };

let next = 0;

/** Opens a connection the way a case wants it, refused or not. */
export async function rawConnect(options: RawConnectOptions): Promise<ConnectOutcome> {
  const log: string[] = [];
  const delays = options.retryRefused === true ? RECONNECT_DELAYS_MS : [];
  for (let attempt = 0; ; attempt += 1) {
    const outcome = await connectOnce(options, log);
    const delay = delays[attempt];
    // Only a refused upgrade (an HTTP status) is retried, not a network error.
    if (outcome.ok || outcome.status === undefined || delay === undefined) return outcome;
    log.push(`retrying in ${delay} ms: the CSMS may still count ${options.id} as connected`);
    await new Promise((done) => setTimeout(done, delay));
  }
}

function connectOnce(options: RawConnectOptions, log: string[]): Promise<ConnectOutcome> {
  const timeoutMs = options.timeoutMs ?? 5000;
  const target = `${trimEnd(options.url, '/')}/${encodeURIComponent(options.id)}`;
  const headers: Record<string, string> = {};
  if (options.password !== undefined) {
    headers.Authorization = `Basic ${Buffer.from(`${options.id}:${options.password}`).toString('base64')}`;
  }
  log.push(`connect ${target} offering [${options.subprotocols.join(', ')}]`);
  return new Promise((resolve) => {
    const ws = new WebSocket(target, [...options.subprotocols], {
      headers,
      handshakeTimeout: timeoutMs,
    });
    const waiting = new Map<string, (outcome: CallOutcome) => void>();
    let closeCode: number | undefined;
    const closeWaiters: ((code: number) => void)[] = [];
    let settled = false;
    const fail = (error: string, status?: number) => {
      if (settled) return;
      settled = true;
      log.push(`refused: ${error}`);
      resolve({ ok: false, ...(status !== undefined && { status }), error, log });
    };
    ws.on('unexpected-response', (_req, res) => {
      fail(`HTTP ${res.statusCode ?? 0}`, res.statusCode);
      ws.terminate();
    });
    ws.on('error', (error) => fail(error.message));
    ws.on('message', (data) => {
      const text = data.toString();
      log.push(`← ${text}`);
      let frame: unknown;
      try {
        frame = JSON.parse(text);
      } catch {
        return;
      }
      if (!Array.isArray(frame)) return;
      const [type, id] = frame as [unknown, unknown];
      if (type === 2 && typeof id === 'string') {
        // The CSMS's own call: this client implements nothing.
        const answer = JSON.stringify([4, id, 'NotImplemented', 'adversarial pack client', {}]);
        log.push(`→ ${answer}`);
        ws.send(answer);
      } else if ((type === 3 || type === 4) && typeof id === 'string') {
        // Only an answer to a call of ours: the id comes off the network.
        const done = waiting.get(id);
        if (typeof done !== 'function') return;
        waiting.delete(id);
        done(
          type === 3
            ? { kind: 'result', payload: frame[2] }
            : { kind: 'error', code: String(frame[2]), description: String(frame[3]) },
        );
      }
    });
    ws.on('close', (code) => {
      closeCode = code;
      log.push(`× closed ${code}`);
      for (const done of waiting.values()) done({ kind: 'closed', code });
      waiting.clear();
      for (const waiter of closeWaiters.splice(0)) waiter(code);
    });
    ws.on('open', () => {
      settled = true;
      log.push(`open, subprotocol ${ws.protocol === '' ? '(none)' : ws.protocol}`);
      const client: RawClient = {
        get protocol() {
          return ws.protocol;
        },
        log,
        get open() {
          return ws.readyState === WebSocket.OPEN;
        },
        send(text) {
          log.push(
            `→ ${text.length > 300 ? `${text.slice(0, 300)}… (${text.length} characters)` : text}`,
          );
          ws.send(text);
        },
        sendBytes(bytes) {
          log.push(`→ ${bytes.length} bytes as text: ${bytes.subarray(0, 40).toString('hex')}…`);
          ws.send(bytes, { binary: false });
        },
        call(action, payload, callTimeoutMs = timeoutMs) {
          const id = `adv-${++next}`;
          const text = JSON.stringify([2, id, action, payload]);
          return new Promise<CallOutcome>((done) => {
            if (ws.readyState !== WebSocket.OPEN) {
              done({ kind: 'closed', code: closeCode ?? 1006 });
              return;
            }
            const timer = setTimeout(() => {
              waiting.delete(id);
              done({ kind: 'timeout' });
            }, callTimeoutMs);
            waiting.set(id, (outcome) => {
              clearTimeout(timer);
              done(outcome);
            });
            client.send(text);
          });
        },
        closed(waitMs) {
          if (closeCode !== undefined) return Promise.resolve(closeCode);
          return new Promise((done) => {
            const timer = setTimeout(() => done(undefined), waitMs);
            closeWaiters.push((code) => {
              clearTimeout(timer);
              done(code);
            });
          });
        },
        close() {
          ws.terminate();
        },
      };
      resolve({ ok: true, client });
    });
  });
}

/** The subprotocol of a version. */
export const subprotocolOf = (version: OcppVersion) => MESSAGE_SETS[version].subprotocol;

/** What a case asks of a station's messages, written for the station's version. */
export const messages = {
  boot: (version: OcppVersion) =>
    version === '1.6'
      ? { chargePointVendor: 'ocpp-mimic', chargePointModel: 'Adversarial' }
      : { reason: 'PowerUp', chargingStation: { vendorName: 'ocpp-mimic', model: 'Adversarial' } },
  status: (version: OcppVersion, at = new Date().toISOString()) =>
    version === '1.6'
      ? { connectorId: 1, errorCode: 'NoError', status: 'Available', timestamp: at }
      : { timestamp: at, connectorStatus: 'Available', evseId: 1, connectorId: 1 },
  authorize: (version: OcppVersion, token: string) =>
    version === '1.6' ? { idTag: token } : { idToken: { idToken: token, type: 'ISO14443' } },
};

/** Boots a raw client; the BootNotification answer's status, or what happened instead. */
export async function boot(client: RawClient, version: OcppVersion): Promise<string> {
  const answer = await client.call('BootNotification', messages.boot(version));
  if (answer.kind === 'result') return String((answer.payload as { status?: unknown }).status);
  return answer.kind === 'error' ? `CALLERROR ${answer.code}` : answer.kind;
}
