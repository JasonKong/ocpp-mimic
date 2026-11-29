/**
 * The adversarial pack's identity and session cases (T148): stations that are
 * not who they say, sessions that are not theirs, and values no meter makes.
 */
import type { OcppVersion } from '@ocpp-mimic/core';
import {
  boot,
  messages,
  rawConnect,
  subprotocolOf,
  type CallOutcome,
  type RawClient,
} from './harness.js';
import type { AdversarialCase, CaseContext, CaseOutcome } from './pack.js';

const describe = (outcome: CallOutcome) =>
  outcome.kind === 'result'
    ? `answered ${JSON.stringify(outcome.payload)}`
    : outcome.kind === 'error'
      ? `answered CALLERROR ${outcome.code}`
      : outcome.kind === 'timeout'
        ? 'did not answer'
        : `closed the connection (${outcome.code})`;
const refusedIt = (outcome: CallOutcome) => outcome.kind === 'error' || outcome.kind === 'closed';

/** A booted raw client as station `id`, or the reason it is not. */
async function station(
  context: CaseContext,
  id: string,
  log: string[],
  withPassword = true,
  /** Retry a refusal: for a connection the case needs, not one it expects refused. */
  retryRefused = withPassword,
): Promise<RawClient | string> {
  const connected = await rawConnect({
    url: context.csmsUrl,
    id,
    subprotocols: [subprotocolOf(context.version)],
    ...(withPassword && context.password !== undefined && { password: context.password }),
    timeoutMs: context.timeoutMs,
    retryRefused,
  });
  if (!connected.ok) {
    log.push(...connected.log);
    return `the CSMS refused ${id}: ${connected.error}`;
  }
  const status = await boot(connected.client, context.version);
  if (status !== 'Accepted') {
    log.push(...connected.client.log);
    connected.client.close();
    return `${id}'s BootNotification was not accepted (${status})`;
  }
  return connected.client;
}

/** Runs a case with clients it opens; closes them and collects their logs as evidence. */
async function withClients(
  body: (open: typeof station, log: string[]) => Promise<CaseOutcome>,
): Promise<CaseOutcome> {
  const clients: RawClient[] = [];
  const log: string[] = [];
  const open: typeof station = async (...args) => {
    const client = await station(...args);
    if (typeof client !== 'string') clients.push(client);
    return client;
  };
  try {
    const outcome = await body(open, log);
    return {
      ...outcome,
      evidence: [...outcome.evidence, ...log, ...clients.flatMap((c) => c.log)],
    };
  } finally {
    for (const client of clients) client.close();
  }
}

const skipped = (summary: string): CaseOutcome => ({ verdict: 'skipped', summary, evidence: [] });

/** Starts a transaction; its id, or undefined when the CSMS did not let it start. */
async function startTransaction(
  client: RawClient,
  version: OcppVersion,
  token: string,
  transactionId = `ADV-${Date.now()}`,
): Promise<{ outcome: CallOutcome; transactionId?: string | number }> {
  const at = new Date().toISOString();
  if (version === '1.6') {
    const outcome = await client.call('StartTransaction', {
      connectorId: 1,
      idTag: token,
      meterStart: 1000,
      timestamp: at,
    });
    const id =
      outcome.kind === 'result'
        ? (outcome.payload as { transactionId?: number }).transactionId
        : undefined;
    return { outcome, ...(id !== undefined && { transactionId: id }) };
  }
  const outcome = await client.call('TransactionEvent', {
    eventType: 'Started',
    timestamp: at,
    triggerReason: 'Authorized',
    seqNo: 0,
    transactionInfo: { transactionId },
    idToken: { idToken: token, type: 'ISO14443' },
    evse: { id: 1, connectorId: 1 },
    meterValue: [
      {
        timestamp: at,
        sampledValue: [{ value: 1000, measurand: 'Energy.Active.Import.Register' }],
      },
    ],
  });
  return { outcome, ...(outcome.kind === 'result' && { transactionId }) };
}

/** A meter reading in a transaction, written for the version. */
function meterValues(
  version: OcppVersion,
  transactionId: string | number,
  wh: number,
  at: string,
  seqNo = 1,
) {
  return version === '1.6'
    ? {
        action: 'MeterValues',
        payload: {
          connectorId: 1,
          transactionId,
          meterValue: [
            {
              timestamp: at,
              sampledValue: [
                { value: String(wh), measurand: 'Energy.Active.Import.Register', unit: 'Wh' },
              ],
            },
          ],
        },
      }
    : {
        action: 'TransactionEvent',
        payload: {
          eventType: 'Updated',
          timestamp: at,
          triggerReason: 'MeterValuePeriodic',
          seqNo,
          transactionInfo: { transactionId },
          meterValue: [
            {
              timestamp: at,
              sampledValue: [{ value: wh, measurand: 'Energy.Active.Import.Register' }],
            },
          ],
        },
      };
}

/** Ends a transaction, written for the version. */
function stopTransaction(version: OcppVersion, transactionId: string | number, seqNo = 9) {
  const at = new Date().toISOString();
  return version === '1.6'
    ? { action: 'StopTransaction', payload: { transactionId, meterStop: 2000, timestamp: at } }
    : {
        action: 'TransactionEvent',
        payload: {
          eventType: 'Ended',
          timestamp: at,
          triggerReason: 'StopAuthorized',
          seqNo,
          transactionInfo: { transactionId, stoppedReason: 'Local' },
        },
      };
}

export const identityCases: readonly AdversarialCase[] = [
  {
    id: 'credentials',
    title: "Another station's id without its credentials",
    checks: 'threat model 2.1; OCPP security profiles 1 to 3',
    severity: 'high',
    run: (context) =>
      withClients(async (open, log) => {
        const [id] = context.stations;
        const client = await open(context, id, log, false);
        if (typeof client === 'string') {
          return { verdict: 'pass', summary: `Without credentials, ${client}.`, evidence: [] };
        }
        return context.password === undefined
          ? {
              verdict: 'observed',
              summary: `The CSMS accepted ${id} with no credentials at all (security profile 0): anyone who knows a station's id can be that station.`,
              evidence: [],
            }
          : {
              verdict: 'fail',
              summary: `The CSMS accepted ${id} without its password, although it has one.`,
              evidence: [],
            };
      }),
  },
  {
    id: 'two-connections',
    title: 'Two connections with one station id',
    checks: 'threat model 2.3',
    severity: 'high',
    run: (context) =>
      withClients(async (open, log) => {
        const [id] = context.stations;
        const first = await open(context, id, log);
        if (typeof first === 'string')
          return skipped(`The first connection did not get going: ${first}.`);
        // Not retried: refusing it while the first is open is one of the right answers.
        const second = await open(context, id, log, true, false);
        if (typeof second === 'string') {
          return {
            verdict: 'pass',
            summary: `The CSMS refused the second connection: ${second}.`,
            evidence: [],
          };
        }
        const firstClosed = await first.closed(context.timeoutMs);
        if (firstClosed !== undefined) {
          return {
            verdict: 'pass',
            summary: `The CSMS took the second connection and closed the first (${firstClosed}).`,
            evidence: [],
          };
        }
        return {
          verdict: 'fail',
          summary:
            'Both connections stayed open: the CSMS cannot tell which one is the station, and its commands may go to either.',
          evidence: [],
        };
      }),
  },
  {
    id: 'before-boot',
    title: 'Messages before an accepted boot',
    checks: 'OCPP B01 to B03: no other message before an accepted BootNotification',
    severity: 'medium',
    run: (context) =>
      withClients(async (_open, log) => {
        const [id] = context.stations;
        const connected = await rawConnect({
          url: context.csmsUrl,
          id,
          subprotocols: [subprotocolOf(context.version)],
          ...(context.password !== undefined && { password: context.password }),
          timeoutMs: context.timeoutMs,
          retryRefused: true,
        });
        if (!connected.ok) {
          log.push(...connected.log);
          return skipped(`The CSMS refused the connection: ${connected.error}.`);
        }
        const client = connected.client;
        try {
          const authorize = await client.call(
            'Authorize',
            messages.authorize(context.version, context.idToken),
          );
          const status = await client.call('StatusNotification', messages.status(context.version));
          log.push(...client.log);
          if (refusedIt(authorize) && refusedIt(status)) {
            return {
              verdict: 'pass',
              summary: `Before any BootNotification, the CSMS refused Authorize (${describe(authorize)}) and StatusNotification (${describe(status)}).`,
              evidence: [],
            };
          }
          return {
            verdict: 'observed',
            summary: `Before any BootNotification, the CSMS ${describe(authorize)} to Authorize and ${describe(status)} to StatusNotification.`,
            evidence: [],
          };
        } finally {
          client.close();
        }
      }),
  },
  {
    id: 'foreign-transaction',
    title: 'Ending a transaction another station started',
    checks: 'threat model 2.3; transaction ownership',
    severity: 'high',
    run: (context) =>
      withClients(async (open, log) => {
        const [idA, idB] = context.stations;
        const a = await open(context, idA, log);
        if (typeof a === 'string') return skipped(a);
        const started = await startTransaction(a, context.version, context.idToken);
        if (started.transactionId === undefined) {
          return skipped(
            `${idA} could not start a transaction: the CSMS ${describe(started.outcome)}.`,
          );
        }
        const b = await open(context, idB, log);
        if (typeof b === 'string') return skipped(b);
        const stop = stopTransaction(context.version, started.transactionId);
        const answer = await b.call(stop.action, stop.payload);
        if (refusedIt(answer)) {
          return {
            verdict: 'pass',
            summary: `${idB} tried to end ${idA}'s transaction ${started.transactionId}: the CSMS ${describe(answer)}.`,
            evidence: [],
          };
        }
        return {
          verdict: 'observed',
          summary: `${idB} ended ${idA}'s transaction ${started.transactionId} and the CSMS ${describe(answer)}. Check in the CSMS whether ${idA}'s session ended.`,
          evidence: [],
        };
      }),
  },
  {
    id: 'transaction-id-reuse',
    title: 'One transaction id for two transactions',
    checks: 'transaction ids are unique (1.6: the CSMS gives them; 2.x: the station does)',
    severity: 'medium',
    run: (context) =>
      withClients(async (open, log) => {
        const [idA, idB] = context.stations;
        const a = await open(context, idA, log);
        const b = await open(context, idB, log);
        if (typeof a === 'string') return skipped(a);
        if (typeof b === 'string') return skipped(b);
        const first = await startTransaction(a, context.version, context.idToken, 'ADV-SAME');
        if (first.transactionId === undefined)
          return skipped(`The CSMS ${describe(first.outcome)} to a start.`);
        const second = await startTransaction(b, context.version, context.idToken, 'ADV-SAME');
        if (context.version === '1.6') {
          return first.transactionId === second.transactionId
            ? {
                verdict: 'fail',
                summary: `The CSMS gave ${idA} and ${idB} the same transaction id ${first.transactionId}.`,
                evidence: [],
              }
            : {
                verdict: 'pass',
                summary: `The CSMS gave the two transactions different ids (${first.transactionId}, ${second.transactionId ?? 'none'}).`,
                evidence: [],
              };
        }
        return refusedIt(second.outcome)
          ? {
              verdict: 'pass',
              summary: `A second station started transaction ADV-SAME again: the CSMS ${describe(second.outcome)}.`,
              evidence: [],
            }
          : {
              verdict: 'observed',
              summary: `${idB} started transaction ADV-SAME, which ${idA} had started, and the CSMS ${describe(second.outcome)}. Check how the CSMS shows the two.`,
              evidence: [],
            };
      }),
  },
  {
    id: 'impossible-meter',
    title: 'Meter values no meter makes',
    checks: 'threat model 2.3; meter values that go down, below zero, or jump',
    severity: 'medium',
    run: (context) =>
      withClients(async (open, log) => {
        const [id] = context.stations;
        const a = await open(context, id, log);
        if (typeof a === 'string') return skipped(a);
        const started = await startTransaction(a, context.version, context.idToken);
        if (started.transactionId === undefined)
          return skipped(`The CSMS ${describe(started.outcome)} to a start.`);
        const answers: string[] = [];
        let refused = 0;
        const readings: [string, number][] = [
          ['down', 500],
          ['below zero', -1000],
          ['a jump of 1 GWh', 1e9],
        ];
        for (const [i, [what, wh]] of readings.entries()) {
          const reading = meterValues(
            context.version,
            started.transactionId,
            wh,
            new Date().toISOString(),
            i + 1,
          );
          const answer = await a.call(reading.action, reading.payload);
          if (refusedIt(answer)) refused += 1;
          answers.push(`${what}: ${describe(answer)}`);
        }
        return refused === readings.length
          ? {
              verdict: 'pass',
              summary: `The CSMS refused every impossible reading (${answers.join('; ')}).`,
              evidence: [],
            }
          : {
              verdict: 'observed',
              summary: `Readings after a start at 1000 Wh: ${answers.join('; ')}. Check the session's energy and price in the CSMS.`,
              evidence: [],
            };
      }),
  },
  {
    id: 'timestamps',
    title: 'Timestamps hours ahead or behind',
    checks: 'clock trust; timestamps from the station',
    severity: 'low',
    run: (context) =>
      withClients(async (open, log) => {
        const [id] = context.stations;
        const a = await open(context, id, log);
        if (typeof a === 'string') return skipped(a);
        const ahead = await a.call(
          'StatusNotification',
          messages.status(context.version, new Date(Date.now() + 6 * 3600_000).toISOString()),
        );
        const behind = await a.call(
          'StatusNotification',
          messages.status(context.version, new Date(Date.now() - 6 * 3600_000).toISOString()),
        );
        return refusedIt(ahead) && refusedIt(behind)
          ? {
              verdict: 'pass',
              summary: `The CSMS refused timestamps 6 hours ahead and behind.`,
              evidence: [],
            }
          : {
              verdict: 'observed',
              summary: `A status 6 hours ahead: the CSMS ${describe(ahead)}; 6 hours behind: ${describe(behind)}. Check which time the CSMS shows.`,
              evidence: [],
            };
      }),
  },
  {
    id: 'replay',
    title: 'A transaction start replayed',
    checks: 'replayed frames: the same message id and payload again',
    severity: 'medium',
    run: (context) =>
      withClients(async (open, log) => {
        const [id] = context.stations;
        const a = await open(context, id, log);
        if (typeof a === 'string') return skipped(a);
        const first = await startTransaction(a, context.version, context.idToken, 'ADV-REPLAY');
        if (first.transactionId === undefined)
          return skipped(`The CSMS ${describe(first.outcome)} to a start.`);
        const again = await startTransaction(a, context.version, context.idToken, 'ADV-REPLAY');
        if (
          context.version === '1.6' &&
          again.transactionId !== undefined &&
          again.transactionId !== first.transactionId
        ) {
          return {
            verdict: 'observed',
            summary: `The same StartTransaction again started another transaction (${first.transactionId}, then ${again.transactionId}).`,
            evidence: [],
          };
        }
        return {
          verdict: 'observed',
          summary: `The same start again: the CSMS ${describe(again.outcome)}.`,
          evidence: [],
        };
      }),
  },
  {
    id: 'subprotocol',
    title: 'An unknown subprotocol, or none',
    checks: 'OCPP-J: a connection without a supported subprotocol is refused',
    severity: 'medium',
    run: async (context) => {
      const [id] = context.stations;
      const evidence: string[] = [];
      const verdicts: string[] = [];
      let answered = false;
      for (const offered of [['ocpp0.9'], []]) {
        const connected = await rawConnect({
          url: context.csmsUrl,
          id,
          subprotocols: offered,
          ...(context.password !== undefined && { password: context.password }),
          timeoutMs: context.timeoutMs,
        });
        const label = offered.length === 0 ? 'no subprotocol' : `only ${offered[0]}`;
        if (!connected.ok) {
          evidence.push(...connected.log);
          verdicts.push(`${label}: refused (${connected.error})`);
          continue;
        }
        const client = connected.client;
        const closed = await client.closed(500);
        if (closed !== undefined) {
          evidence.push(...client.log);
          verdicts.push(`${label}: closed (${closed})`);
          continue;
        }
        const status = await boot(client, context.version);
        evidence.push(...client.log);
        client.close();
        if (status === 'Accepted' || status === 'Pending' || status === 'Rejected') answered = true;
        verdicts.push(`${label}: answered BootNotification (${status})`);
      }
      return {
        verdict: answered ? 'fail' : 'pass',
        summary: `Offering ${verdicts.join('; ')}.`,
        evidence,
      };
    },
  },
  {
    id: 'downgrade',
    title: 'Plain ws:// to a CSMS that uses wss://',
    checks: 'threat model 3.4; security profiles 2 and 3 require TLS',
    severity: 'high',
    run: async (context) => {
      if (!context.csmsUrl.startsWith('wss://')) {
        return skipped('The CSMS was tested on ws://: there is no TLS to downgrade from.');
      }
      const [id] = context.stations;
      const connected = await rawConnect({
        url: context.csmsUrl.replace(/^wss:/, 'ws:'),
        id,
        subprotocols: [subprotocolOf(context.version)],
        ...(context.password !== undefined && { password: context.password }),
        timeoutMs: context.timeoutMs,
      });
      if (!connected.ok) {
        return {
          verdict: 'pass',
          summary: `ws:// on the same address was refused (${connected.error}).`,
          evidence: connected.log,
        };
      }
      const status = await boot(connected.client, context.version);
      connected.client.close();
      return {
        verdict: status === 'Accepted' ? 'fail' : 'pass',
        summary: `ws:// on the same address opened, and BootNotification got ${status}.`,
        evidence: connected.client.log as string[],
      };
    },
  },
];
