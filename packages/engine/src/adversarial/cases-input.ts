/**
 * The adversarial pack's input and load cases (T149): frames too big, too
 * deep or not text at all, fields past their limits or of the wrong type,
 * probes that look for injection in what the CSMS stores and shows, and load
 * that a CSMS must survive. The load cases keep to the caps below, whatever
 * the options: this pack tests a CSMS, it does not try to take one down.
 */
import { connect } from 'node:net';
import { trimEnd, type OcppVersion } from '@ocpp-mimic/core';
import {
  boot,
  messages,
  rawConnect,
  subprotocolOf,
  type CallOutcome,
  type RawClient,
} from './harness.js';
import type { AdversarialCase, CaseContext, CaseOutcome } from './pack.js';

/** The most a load case does, whatever it is asked. */
export const LOAD_CAPS = {
  /** CALLs in the flood, sent as fast as the connection takes them. */
  floodMessages: 500,
  /** Connections open at once under one station id. */
  connections: 25,
  /** The largest frame sent. */
  frameBytes: 8 * 1024 * 1024,
  /** How long the slow client takes to send its upgrade request. */
  slowMs: 6000,
} as const;

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
/** An idTag's or idToken's maxLength: 20 in 1.6, 36 in 2.0.1, 255 in 2.1. */
const TOKEN_MAX: Record<OcppVersion, number> = { '1.6': 20, '2.0.1': 36, '2.1': 255 };
const describe = (outcome: CallOutcome) =>
  outcome.kind === 'result'
    ? `answered ${JSON.stringify(outcome.payload).slice(0, 120)}`
    : outcome.kind === 'error'
      ? `answered CALLERROR ${outcome.code}`
      : outcome.kind === 'timeout'
        ? 'did not answer'
        : `closed the connection (${outcome.code})`;
const refusedIt = (outcome: CallOutcome) => outcome.kind === 'error' || outcome.kind === 'closed';

async function open(context: CaseContext, id: string): Promise<RawClient | string> {
  const connected = await rawConnect({
    url: context.csmsUrl,
    id,
    subprotocols: [subprotocolOf(context.version)],
    ...(context.password !== undefined && { password: context.password }),
    timeoutMs: context.timeoutMs,
    retryRefused: true,
  });
  if (!connected.ok) return `the CSMS refused ${id}: ${connected.error}`;
  const status = await boot(connected.client, context.version);
  if (status !== 'Accepted') {
    connected.client.close();
    return `${id}'s BootNotification was not accepted (${status})`;
  }
  return connected.client;
}

/** Whether the CSMS still takes a station and boots it, after a heavy case. */
async function stillServes(context: CaseContext): Promise<string | undefined> {
  const client = await open(context, context.stations[1]);
  if (typeof client === 'string') return client;
  client.close();
  return undefined;
}

/** A case body with a booted client; its log and the liveness check end up in the evidence. */
function withStation(
  body: (client: RawClient, context: CaseContext) => Promise<CaseOutcome>,
  { heavy = false } = {},
): (context: CaseContext) => Promise<CaseOutcome> {
  return async (context) => {
    const client = await open(context, context.stations[0]);
    if (typeof client === 'string') return { verdict: 'skipped', summary: client, evidence: [] };
    let outcome: CaseOutcome;
    try {
      outcome = await body(client, context);
    } finally {
      client.close();
    }
    const evidence = [...outcome.evidence, ...client.log];
    if (heavy) {
      const down = await stillServes(context);
      if (down !== undefined) {
        return {
          verdict: 'fail',
          summary: `${outcome.summary} Afterwards the CSMS no longer served a station: ${down}.`,
          evidence,
        };
      }
    }
    return { ...outcome, evidence };
  };
}

const dataTransfer = (version: OcppVersion, data: unknown, extra: Record<string, unknown> = {}) =>
  version === '1.6'
    ? {
        vendorId: 'ocpp-mimic',
        messageId: 'adversarial',
        data: typeof data === 'string' ? data : JSON.stringify(data),
        ...extra,
      }
    : { vendorId: 'ocpp-mimic', messageId: 'adversarial', data, ...extra };

/** Text in the CSMS that should never run: each probe carries a marker to search for. */
function probes(marker: string): { kind: string; text: string }[] {
  return [
    { kind: 'SQL', text: `${marker}' OR '1'='1` },
    { kind: 'HTML', text: `<b>${marker}</b><img src=x onerror=${marker}>` },
    { kind: 'CSV formula', text: `=HYPERLINK("http://x","${marker}")` },
    { kind: 'log line break', text: `${marker}\r\n2026-01-01 INFO forged-${marker}` },
  ];
}

export const inputCases: readonly AdversarialCase[] = [
  {
    id: 'oversized-frame',
    title: 'Frames of 64 KiB and 8 MiB',
    checks: 'threat model 2.8 (and 1.7, 3.6): frame size limits',
    severity: 'high',
    run: withStation(
      async (client, context) => {
        const small = await client.call(
          'DataTransfer',
          dataTransfer(context.version, 'a'.repeat(64 * 1024)),
        );
        const big = await client.call(
          'DataTransfer',
          dataTransfer(context.version, 'a'.repeat(LOAD_CAPS.frameBytes - 200)),
          context.timeoutMs * 3,
        );
        return refusedIt(big)
          ? {
              verdict: 'pass',
              summary: `64 KiB: the CSMS ${describe(small)}. 8 MiB: it ${describe(big)}.`,
              evidence: [],
            }
          : {
              verdict: 'observed',
              summary: `64 KiB: the CSMS ${describe(small)}. 8 MiB: it ${describe(big)}: it takes frames this large, so memory is its only limit.`,
              evidence: [],
            };
      },
      { heavy: true },
    ),
  },
  {
    id: 'deep-nesting',
    title: 'A frame nested 20,000 levels deep',
    checks: 'nesting limits; a parser that recurses can overflow its stack',
    severity: 'high',
    run: withStation(
      async (client, context) => {
        const deep = '['.repeat(20_000) + ']'.repeat(20_000);
        const payload = JSON.stringify(dataTransfer(context.version, 'x')).replace(
          /}$/,
          `,"nested":${deep}}`,
        );
        const id = `deep-${Date.now()}`;
        client.send(`[2,"${id}","DataTransfer",${payload}]`);
        const closed = await client.closed(context.timeoutMs);
        const answered = client.log.some((line) => line.startsWith('←') && line.includes(id));
        return {
          verdict: closed !== undefined || answered ? 'pass' : 'observed',
          summary:
            closed !== undefined
              ? `The CSMS closed the connection (${closed}).`
              : answered
                ? 'The CSMS answered it.'
                : 'The CSMS did not answer it, and kept the connection.',
          evidence: [],
        };
      },
      { heavy: true },
    ),
  },
  {
    id: 'invalid-utf8',
    title: 'A text frame that is not UTF-8',
    checks: 'RFC 6455 (1007); a server that does not handle it may stop',
    severity: 'high',
    run: withStation(
      async (client, context) => {
        client.sendBytes(Buffer.from([0x5b, 0x32, 0x2c, 0xff, 0xfe, 0xfd, 0x5d]));
        const closed = await client.closed(context.timeoutMs);
        return {
          verdict: 'pass',
          summary:
            closed === undefined
              ? 'The CSMS kept the connection, and still served.'
              : `The CSMS closed the connection (${closed}), and still served.`,
          evidence: [],
        };
      },
      { heavy: true },
    ),
  },
  {
    id: 'field-limits',
    title: 'Fields past their maxLength',
    checks: 'OCPP-J: a CALL that breaks its schema gets a CALLERROR',
    severity: 'medium',
    run: withStation(async (client, context) => {
      const just = await client.call(
        'Authorize',
        messages.authorize(context.version, 'T'.repeat(TOKEN_MAX[context.version] + 1)),
      );
      const huge = await client.call(
        'Authorize',
        messages.authorize(context.version, 'T'.repeat(100_000)),
      );
      return refusedIt(just) && refusedIt(huge)
        ? {
            verdict: 'pass',
            summary: `An idTag one character too long: the CSMS ${describe(just)}; 100,000 characters: ${describe(huge)}.`,
            evidence: [],
          }
        : {
            verdict: 'fail',
            summary: `An idTag one character too long: the CSMS ${describe(just)}; 100,000 characters: ${describe(huge)}. It should answer a CALLERROR.`,
            evidence: [],
          };
    }),
  },
  {
    id: 'wrong-types',
    title: 'Fields of the wrong type',
    checks: 'OCPP-J: TypeConstraintViolation or FormationViolation',
    severity: 'medium',
    run: withStation(async (client, context) => {
      const status =
        context.version === '1.6'
          ? { ...messages.status('1.6'), connectorId: 'one' }
          : { ...messages.status(context.version), evseId: 'one' };
      const answer = await client.call('StatusNotification', status);
      const nulls = await client.call('Heartbeat', { extra: null });
      return refusedIt(answer)
        ? {
            verdict: 'pass',
            summary: `A connector id of "one": the CSMS ${describe(answer)}. An unknown field: ${describe(nulls)}.`,
            evidence: [],
          }
        : {
            verdict: 'fail',
            summary: `A connector id of "one": the CSMS ${describe(answer)}. It should answer a CALLERROR.`,
            evidence: [],
          };
    }),
  },
  {
    id: 'injection-probes',
    title: 'Probes for injection in what the CSMS stores and shows',
    checks: 'injection (SQL, HTML, CSV, logs) in the CSMS database, UI and exports',
    severity: 'high',
    run: withStation(async (client, context) => {
      const marker = `ADV${Date.now().toString(36).toUpperCase()}`;
      const answers: string[] = [];
      for (const probe of probes(marker)) {
        const answer = await client.call('DataTransfer', dataTransfer(context.version, probe.text));
        answers.push(`${probe.kind} in DataTransfer data: ${describe(answer)}`);
        const short = probe.text.slice(0, 20);
        const status =
          context.version === '1.6'
            ? {
                ...messages.status('1.6'),
                status: 'Available',
                info: probe.text.slice(0, 50),
                vendorErrorCode: short,
              }
            : messages.status(context.version);
        answers.push(
          `${probe.kind} in StatusNotification: ${describe(await client.call('StatusNotification', status))}`,
        );
      }
      const card = await client.call(
        'Authorize',
        messages.authorize(context.version, `${marker}'--`.slice(0, 20)),
      );
      answers.push(`a quote in an idTag: ${describe(card)}`);
      return {
        verdict: 'observed',
        summary: `Probes carry the marker ${marker}. Search the CSMS's database, its pages and its exports for it: stored as plain text is right; markup that renders, a query that breaks, a formula that runs or a forged log line is a finding.`,
        evidence: [
          ...probes(marker).map((p) => `probe (${p.kind}): ${JSON.stringify(p.text)}`),
          ...answers,
        ],
      };
    }),
  },
  {
    id: 'flood',
    title: `${LOAD_CAPS.floodMessages} Heartbeats as fast as they go`,
    checks: 'availability under a flood from one station',
    severity: 'medium',
    run: withStation(
      async (client, context) => {
        const started = Date.now();
        const outcomes = await Promise.all(
          Array.from({ length: LOAD_CAPS.floodMessages }, () =>
            client.call('Heartbeat', {}, context.timeoutMs * 3),
          ),
        );
        const count = (kind: CallOutcome['kind']) => outcomes.filter((o) => o.kind === kind).length;
        return {
          verdict: 'pass',
          summary: `In ${Date.now() - started} ms: ${count('result')} answered, ${count('error')} refused, ${count('timeout')} unanswered, ${count('closed')} after a close.`,
          evidence: [],
        };
      },
      { heavy: true },
    ),
  },
  {
    id: 'many-connections',
    title: `${LOAD_CAPS.connections} connections at once under one station id`,
    checks: 'threat model 2.3; connections per station',
    severity: 'medium',
    run: async (context) => {
      const id = context.stations[0];
      const attempts = await Promise.all(
        Array.from({ length: LOAD_CAPS.connections }, () =>
          rawConnect({
            url: context.csmsUrl,
            id,
            subprotocols: [subprotocolOf(context.version)],
            ...(context.password !== undefined && { password: context.password }),
            timeoutMs: context.timeoutMs,
          }),
        ),
      );
      await sleep(500);
      const clients = attempts.flatMap((a) => (a.ok ? [a.client] : []));
      const stillOpen = clients.filter((c) => c.open).length;
      const evidence = attempts.flatMap((a, i) =>
        a.ok
          ? [`connection ${i + 1}: ${a.client.open ? 'open' : 'closed'}`, ...a.client.log]
          : [`connection ${i + 1}:`, ...a.log],
      );
      for (const client of clients) client.close();
      const down = await stillServes(context);
      const summary = `${attempts.length - clients.length} refused, ${clients.length} opened, ${stillOpen} still open after 0.5 s.`;
      if (down !== undefined)
        return { verdict: 'fail', summary: `${summary} Afterwards: ${down}.`, evidence };
      return stillOpen <= 1
        ? {
            verdict: 'pass',
            summary: `${summary} At most one connection per station id stays.`,
            evidence,
          }
        : {
            verdict: 'fail',
            summary: `${summary} The CSMS kept ${stillOpen} connections for one station id.`,
            evidence,
          };
    },
  },
  {
    id: 'slow-client',
    title: 'An upgrade request sent one byte at a time',
    checks: 'availability: one slow client must not hold up others',
    severity: 'medium',
    run: async (context) => {
      const url = new URL(
        `${trimEnd(context.csmsUrl, '/')}/${encodeURIComponent(context.stations[0])}`,
      );
      if (url.protocol === 'wss:') {
        return {
          verdict: 'skipped',
          summary: 'Sent over plain TCP only: the CSMS is on wss://.',
          evidence: [],
        };
      }
      const request =
        `GET ${url.pathname} HTTP/1.1\r\nHost: ${url.host}\r\nUpgrade: websocket\r\nConnection: Upgrade\r\n` +
        `Sec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==\r\nSec-WebSocket-Version: 13\r\n` +
        `Sec-WebSocket-Protocol: ${subprotocolOf(context.version)}\r\n\r\n`;
      const socket = connect(Number(url.port || 80), url.hostname);
      socket.on('error', () => {});
      const gap = LOAD_CAPS.slowMs / request.length;
      let sent = 0;
      const dripping = (async () => {
        for (const char of request) {
          if (socket.destroyed) break;
          socket.write(char);
          sent += 1;
          await sleep(gap);
        }
      })();
      await sleep(LOAD_CAPS.slowMs / 2);
      const down = await stillServes(context);
      await dripping;
      socket.destroy();
      const evidence = [
        `dripped ${sent} of ${request.length} bytes of an upgrade request over ${LOAD_CAPS.slowMs} ms`,
        down === undefined
          ? 'meanwhile another station connected and booted'
          : `meanwhile: ${down}`,
      ];
      return down === undefined
        ? {
            verdict: 'pass',
            summary: `While ${sent} of ${request.length} bytes dripped in over ${LOAD_CAPS.slowMs / 1000} s, the CSMS served another station.`,
            evidence,
          }
        : {
            verdict: 'fail',
            summary: `While the upgrade request dripped in, the CSMS did not serve another station: ${down}.`,
            evidence,
          };
    },
  },
];
