/**
 * The WebSocket connection of one virtual charge point to its CSMS: the
 * subprotocol of its OCPP version, optional Basic Auth, keepalive pings, reconnecting with
 * exponential backoff and jitter, and two kinds of simulated outage.
 */
import { OCPP16_SUBPROTOCOL, trimEnd } from '@ocpp-mimic/core';
import WebSocket from 'ws';

/**
 * The largest OCPP frame ocpp-mimic accepts on a WebSocket, in bytes. The
 * regression suite's largest is about 8 KiB (a NotifyReport); certificate
 * chains and long local lists are larger, but far from this. The ws library's
 * own default is 100 MiB. A larger frame closes the connection (1009).
 */
export const DEFAULT_MAX_FRAME_BYTES = 1024 * 1024;

export interface BackoffPolicy {
  initialDelayMs: number;
  maxDelayMs: number;
  factor: number;
  /** Random spread around each delay, as a fraction (0.2 = ±20%). */
  jitter: number;
}

export const DEFAULT_BACKOFF: BackoffPolicy = {
  initialDelayMs: 1000,
  maxDelayMs: 60_000,
  factor: 2,
  jitter: 0.2,
};

/**
 * OCPP-J 5.3 reconnecting: RetryBackOffWaitMinimum doubled after every failed
 * attempt, at most RetryBackOffRepeatTimes times, plus a random part of up to
 * RetryBackOffRandomRange seconds each time. `attempt` is 0-based.
 */
export function retryBackoffDelay(
  attempt: number,
  backoff: { waitMinimumS: number; randomRangeS: number; repeatTimes: number },
  random: () => number,
): number {
  const base = backoff.waitMinimumS * 2 ** Math.min(attempt, Math.max(0, backoff.repeatTimes));
  return Math.max(0, Math.round((base + random() * Math.max(0, backoff.randomRangeS)) * 1000));
}

/** The delay before reconnect attempt `attempt` (0-based); `random` returns [0, 1). */
export function backoffDelay(attempt: number, policy: BackoffPolicy, random: () => number): number {
  const base = Math.min(policy.maxDelayMs, policy.initialDelayMs * policy.factor ** attempt);
  return Math.max(0, Math.round(base * (1 + policy.jitter * (random() * 2 - 1))));
}

export type TransportState =
  'idle' | 'connecting' | 'open' | 'waiting' | 'offline' | 'half-open' | 'stopped';

export type TransportEvent =
  | { type: 'connecting'; url: string }
  | { type: 'open'; protocol: string }
  | { type: 'close'; code: number; reason: string }
  | { type: 'error'; message: string }
  | { type: 'reconnect-scheduled'; delayMs: number }
  | { type: 'state'; state: TransportState };

/** TLS settings for wss://. */
export interface TlsSettings {
  /** Whether to verify the server certificate (default true). */
  rejectUnauthorized?: boolean;
  /** CA certificates (PEM) to verify the server with, instead of the system's. */
  ca?: string | Buffer;
  /** Client certificate and key (PEM), for Security Profile 3. */
  cert?: string | Buffer;
  key?: string | Buffer;
  minVersion?: 'TLSv1.2' | 'TLSv1.3';
}

/** How to authenticate one connection attempt; `error` refuses to connect at all. */
export interface ConnectionSettings {
  /** The CSMS address for this attempt instead of `url` (a 2.0.1 network profile's). */
  url?: string;
  password?: string;
  tls?: TlsSettings;
  error?: string;
}

export interface TransportOptions {
  /** The CSMS's OCPP-J URL; the chargeBoxId is appended as the last path segment. */
  url: string;
  /** The subprotocol to offer and require: the station's OCPP version. Default `ocpp1.6`. */
  subprotocol?: string;
  chargeBoxId: string;
  /** Basic Auth password (Security Profiles 1 and 2); the username is the chargeBoxId. */
  password?: string;
  /** Interval for WebSocket pings, in ms (from WebSocketPingInterval); 0 turns them off. */
  pingIntervalMs?: number;
  /** The largest frame accepted from the CSMS. Default {@link DEFAULT_MAX_FRAME_BYTES}. */
  maxFrameBytes?: number;
  backoff?: Partial<BackoffPolicy>;
  /**
   * The delay before reconnect attempt `attempt` (0-based) when the station sets
   * its own (2.x RetryBackOff variables); undefined falls back to `backoff`.
   */
  reconnectDelayMs?: (attempt: number, random: () => number) => number | undefined;
  /** For wss://: whether to verify the server certificate, and extra CA certificates. */
  tls?: TlsSettings;
  /**
   * Read before every connection attempt; replaces `password` and `tls`, so a
   * changed AuthorizationKey or Security Profile applies to the next attempt.
   */
  connectionSettings?: () => ConnectionSettings;
  /** A connection attempt failed before it opened. */
  onConnectFailed?: () => void;
  random?: () => number;
  /** A text frame from the CSMS. */
  onText: (text: string) => void;
  /** The connection is open with the station's subprotocol. */
  onOpen: () => void;
  /** The connection is gone (closed, failed, or taken down for an outage or restart). */
  onClose: () => void;
  onEvent?: (event: TransportEvent) => void;
}

export interface Transport {
  readonly state: TransportState;
  /** Connects, and keeps reconnecting until stop(). */
  start(): void;
  stop(): Promise<void>;
  /** Sends a text frame; dropped unless the connection is open. */
  send(text: string): void;
  /**
   * Simulates a network outage. `clean`: the socket closes and nothing
   * reconnects until goOnline(). `half-open`: the socket stays open but
   * nothing is sent or received and pings go unanswered, the way a lost
   * mobile connection looks to both sides.
   */
  goOffline(mode: 'clean' | 'half-open'): void;
  goOnline(): void;
  /** Drops the connection and reconnects after `downtimeMs` (a reset). */
  restartAfter(downtimeMs: number): void;
}

export function createTransport(options: TransportOptions): Transport {
  const policy: BackoffPolicy = { ...DEFAULT_BACKOFF, ...options.backoff };
  const subprotocol = options.subprotocol ?? OCPP16_SUBPROTOCOL;
  const random = options.random ?? Math.random;
  const emit = options.onEvent ?? (() => {});
  const targetOf = (url: string) =>
    `${trimEnd(url, '/')}/${encodeURIComponent(options.chargeBoxId)}`;

  let state: TransportState = 'idle';
  let socket: WebSocket | undefined;
  let attempt = 0;
  let reconnectTimer: ReturnType<typeof setTimeout> | undefined;
  let pingTimer: ReturnType<typeof setInterval> | undefined;
  /** Whether onOpen has been reported for the current socket, so onClose pairs with it. */
  let reportedOpen = false;

  function setState(next: TransportState): void {
    if (state === next) return;
    state = next;
    emit({ type: 'state', state });
  }

  function clearTimers(): void {
    if (reconnectTimer !== undefined) clearTimeout(reconnectTimer);
    if (pingTimer !== undefined) clearInterval(pingTimer);
    reconnectTimer = pingTimer = undefined;
  }

  function reportClosed(): void {
    if (!reportedOpen) return;
    reportedOpen = false;
    options.onClose();
  }

  /** Drops the current socket without triggering the reconnect logic. */
  function dropSocket(code = 1000): void {
    const current = socket;
    socket = undefined;
    if (pingTimer !== undefined) clearInterval(pingTimer);
    pingTimer = undefined;
    if (current !== undefined) {
      current.removeAllListeners();
      current.on('error', () => {});
      if (current.readyState === WebSocket.OPEN || current.readyState === WebSocket.CONNECTING) {
        if (code === 1000) current.close(code);
        else current.terminate();
      }
    }
    reportClosed();
  }

  function scheduleReconnect(delayMs: number): void {
    if (reconnectTimer !== undefined) clearTimeout(reconnectTimer);
    setState('waiting');
    emit({ type: 'reconnect-scheduled', delayMs });
    reconnectTimer = setTimeout(() => {
      reconnectTimer = undefined;
      connect();
    }, delayMs);
  }

  function connectionLost(): void {
    dropSocket(1006);
    if (state === 'stopped' || state === 'offline') return;
    const delay =
      options.reconnectDelayMs?.(attempt, random) ?? backoffDelay(attempt, policy, random);
    attempt += 1;
    scheduleReconnect(delay);
  }

  function connect(): void {
    setState('connecting');
    const settings: ConnectionSettings = options.connectionSettings?.() ?? {
      ...(options.password !== undefined && { password: options.password }),
      ...(options.tls !== undefined && { tls: options.tls }),
    };
    const target = targetOf(settings.url ?? options.url);
    emit({ type: 'connecting', url: target });
    if (settings.error !== undefined) {
      emit({ type: 'error', message: settings.error });
      // Report after scheduling the retry, so a reconnect from the callback replaces it.
      connectionLost();
      options.onConnectFailed?.();
      return;
    }
    const headers: Record<string, string> = {};
    if (settings.password !== undefined) {
      const token = Buffer.from(`${options.chargeBoxId}:${settings.password}`).toString('base64');
      headers.Authorization = `Basic ${token}`;
    }
    const tls = settings.tls ?? {};
    const ws = new WebSocket(target, [subprotocol], {
      headers,
      autoPong: false,
      maxPayload: options.maxFrameBytes ?? DEFAULT_MAX_FRAME_BYTES,
      ...(tls.rejectUnauthorized !== undefined && { rejectUnauthorized: tls.rejectUnauthorized }),
      ...(tls.ca !== undefined && { ca: tls.ca }),
      ...(tls.cert !== undefined && { cert: tls.cert }),
      ...(tls.key !== undefined && { key: tls.key }),
      ...(tls.minVersion !== undefined && { minVersion: tls.minVersion }),
    });
    socket = ws;
    let opened = false;

    ws.on('open', () => {
      if (ws.protocol !== subprotocol) {
        emit({
          type: 'error',
          message: `server did not accept the ${subprotocol} subprotocol`,
        });
        connectionLost();
        options.onConnectFailed?.();
        return;
      }
      opened = true;
      attempt = 0;
      setState('open');
      emit({ type: 'open', protocol: ws.protocol });
      const pingMs = options.pingIntervalMs ?? 0;
      if (pingMs > 0) {
        pingTimer = setInterval(() => {
          if (state === 'open') ws.ping();
        }, pingMs);
      }
      reportedOpen = true;
      options.onOpen();
    });
    ws.on('ping', (data) => {
      if (state === 'open') ws.pong(data);
    });
    ws.on('message', (data, isBinary) => {
      if (state === 'open' && !isBinary) options.onText(data.toString());
    });
    ws.on('error', (error) => emit({ type: 'error', message: error.message }));
    ws.on('close', (code, reason) => {
      if (ws !== socket) return;
      emit({ type: 'close', code, reason: reason.toString() });
      connectionLost();
      if (!opened) options.onConnectFailed?.();
    });
  }

  return {
    get state() {
      return state;
    },

    start() {
      if (state !== 'idle' && state !== 'stopped') return;
      attempt = 0;
      connect();
    },

    async stop() {
      setState('stopped');
      clearTimers();
      const current = socket;
      dropSocket();
      if (current !== undefined && current.readyState !== WebSocket.CLOSED) {
        await new Promise<void>((resolve) => {
          current.once('close', () => resolve());
          setTimeout(resolve, 1000).unref();
        });
      }
    },

    send(text) {
      if (state === 'open' && socket?.readyState === WebSocket.OPEN) socket.send(text);
    },

    goOffline(mode) {
      if (state === 'stopped') return;
      if (mode === 'clean') {
        clearTimers();
        setState('offline');
        dropSocket();
        return;
      }
      if (state === 'open') {
        setState('half-open');
        reportClosed();
      }
    },

    goOnline() {
      if (state === 'offline') {
        attempt = 0;
        connect();
      } else if (state === 'half-open') {
        // The network is back but the old connection may be dead on the CSMS side: start fresh.
        dropSocket();
        attempt = 0;
        connect();
      }
    },

    restartAfter(downtimeMs) {
      if (state === 'stopped') return;
      clearTimers();
      dropSocket();
      attempt = 0;
      scheduleReconnect(downtimeMs);
    },
  };
}
