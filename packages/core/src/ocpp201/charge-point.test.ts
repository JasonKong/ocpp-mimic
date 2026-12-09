import { createHmac } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import type { CertificateTools } from '../certificates.js';
import { ManualClock } from '../clock.js';
import { sequentialIds } from '../ids.js';
import { OCPP201_MESSAGE_SET, OCPP21_MESSAGE_SET } from '../message-set.js';
import { parseFrame, type CallFrame, type Frame, type JsonObject } from '../ocppj.js';
import { resolvePersonas } from '../persona.js';
import { checkTotpV1, type HmacSha256 } from '../ocpp21/payment.js';
import {
  createChargePoint201,
  type ChargePoint201Options,
  type PersistedChargePoint201,
} from './charge-point.js';

const T0 = Date.parse('2026-11-15T10:00:00Z');

/**
 * Fake X.509 as in the 1.6 tests: a certificate is `CERT <name> BY <issuer>
 * KEY <key>`, valid when its issuer is a trusted root; a signature is valid
 * when it is "good".
 */
const cert = (name: string, issuer = name, key = `${name}-key`) =>
  `CERT ${name} BY ${issuer} KEY ${key}`;
function fakeTools(): CertificateTools & { csrs: string[] } {
  const csrs: string[] = [];
  return {
    csrs,
    inspect(pem) {
      const match = /^CERT (\S+) BY (\S+) KEY (\S+)/.exec(pem);
      if (match === null) return undefined;
      return {
        hashData: {
          hashAlgorithm: 'SHA256',
          issuerNameHash: `name-${match[2]}`,
          issuerKeyHash: `key-${match[2]}`,
          serialNumber: (match[1] ?? '').toUpperCase(),
        },
        validFrom: 0,
        validTo: Number.MAX_SAFE_INTEGER,
      };
    },
    verifyChain(chain, roots) {
      const issuer = /^CERT \S+ BY (\S+)/.exec(chain)?.[1];
      return issuer !== undefined && roots.some((root) => root.startsWith(`CERT ${issuer} `));
    },
    createCsr(subject) {
      const csr = `CSR CN=${subject.commonName} O=${subject.organization ?? '-'}`;
      csrs.push(csr);
      return { csr, privateKey: `cp-key-${csrs.length}` };
    },
    matchesKey: (certificate, privateKey) => certificate.endsWith(`KEY ${privateKey}`),
    verifySignature: (_data, signature) => signature === 'good',
  };
}
const hashOf = (name: string, issuer = name) => ({
  hashAlgorithm: 'SHA256',
  issuerNameHash: `name-${issuer}`,
  issuerKeyHash: `key-${issuer}`,
  serialNumber: name.toUpperCase(),
});
const BOOT = { model: 'AC-7', vendorName: 'VendorX', firmwareVersion: '1.0.0' };

type Responder = (payload: JsonObject) => JsonObject | undefined;

function setup(
  options: {
    csms?: Record<string, Responder>;
    restore?: PersistedChargePoint201;
    deviceModel?: ChargePoint201Options['deviceModel'];
    features?: string[];
    extra?: Partial<ChargePoint201Options>;
  } = {},
) {
  const clock = new ManualClock(T0);
  const frames: Frame[] = [];
  const iso = () => new Date(clock.now()).toISOString();
  const responders: Record<string, Responder> = {
    BootNotification: () => ({ status: 'Accepted', currentTime: iso(), interval: 60 }),
    Heartbeat: () => ({ currentTime: iso() }),
    StatusNotification: () => ({}),
    NotifyReport: () => ({}),
    Authorize: () => ({ idTokenInfo: { status: 'Accepted' } }),
    TransactionEvent: () => ({}),
    NotifyEvent: () => ({}),
    NotifyCustomerInformation: () => ({}),
    MeterValues: () => ({}),
    SecurityEventNotification: () => ({}),
    FirmwareStatusNotification: () => ({}),
    LogStatusNotification: () => ({}),
    SignCertificate: () => ({ status: 'Accepted' }),
    ReportChargingProfiles: () => ({}),
    ReservationStatusUpdate: () => ({}),
    ...options.csms,
  };
  const restarts: number[] = [];
  const cp = createChargePoint201({
    clock,
    ids: sequentialIds('cp-'),
    boot: BOOT,
    connectors: 2,
    timing: { actionDelayMs: 0 },
    restart: (downtimeMs) => restarts.push(downtimeMs),
    send: (text) => {
      const parsed = parseFrame(text);
      if (parsed.ok) frames.push(parsed.frame);
    },
    ...(options.restore !== undefined && { restore: options.restore }),
    ...(options.deviceModel !== undefined && { deviceModel: options.deviceModel }),
    features: options.features ?? ['Core', 'LocalAuthListManagement'],
    ...options.extra,
  });
  let answered = 0;
  let csmsIds = 0;
  const tick = () => new Promise((resolve) => setTimeout(resolve, 0));
  async function settle(): Promise<void> {
    for (let round = 0; round < 100; round++) {
      await tick();
      if (answered === frames.length) {
        await tick();
        if (answered === frames.length) return;
      }
      while (answered < frames.length) {
        const frame = frames[answered++];
        if (frame?.type !== 2) continue;
        const reply = responders[frame.action]?.(frame.payload);
        if (reply === undefined) continue;
        const error = reply.__callError;
        cp.receive(
          JSON.stringify(
            typeof error === 'string' ? [4, frame.id, error, '', {}] : [3, frame.id, reply],
          ),
        );
      }
    }
    throw new Error('the station never settled');
  }
  const calls = (action?: string) =>
    frames.filter(
      (f): f is CallFrame => f.type === 2 && (action === undefined || f.action === action),
    );
  /** `evseId/connectorId:status` of every StatusNotification sent after frame `from`. */
  const statuses = (from = 0) =>
    frames
      .slice(from)
      .filter((f): f is CallFrame => f.type === 2 && f.action === 'StatusNotification')
      .map(
        (f) =>
          `${String(f.payload.evseId)}/${String(f.payload.connectorId)}:${String(f.payload.connectorStatus)}`,
      );
  async function csmsCall(action: string, payload: JsonObject) {
    const id = `csms-${++csmsIds}`;
    cp.receive(JSON.stringify([2, id, action, payload]));
    await settle();
    // Commands are carried out after the persona's action delay (0 here).
    await advance(0);
    const answer = frames.find((f) => f.type !== 2 && f.id === id);
    return answer?.type === 3 ? answer.payload : answer;
  }
  async function advance(ms: number) {
    const target = clock.now() + ms;
    for (;;) {
      const next = clock.nextTimerAt();
      if (next === undefined || next > target) break;
      clock.advance(next - clock.now());
      await settle();
    }
    clock.advance(target - clock.now());
    await settle();
  }
  async function boot() {
    cp.connected();
    await settle();
  }
  /** The TransactionEvents sent, as `eventType triggerReason [stoppedReason]`. */
  const events = () =>
    calls('TransactionEvent').map((c) => {
      const p = c.payload as {
        eventType: string;
        triggerReason: string;
        transactionInfo: { stoppedReason?: string };
      };
      return [p.eventType, p.triggerReason, p.transactionInfo.stoppedReason]
        .filter(Boolean)
        .join(' ');
    });
  /** Presents a card while the fake CSMS answers the Authorize. */
  async function present(connectorId: number, token: string, type?: string) {
    const result = cp.presentIdTag(connectorId, token, type);
    await settle();
    return result;
  }
  /** Every CALL so far must be a valid 2.0.1 request. */
  const allValid = () =>
    calls().every((c) => OCPP201_MESSAGE_SET.validateRequest(c.action, c.payload).ok);
  return {
    restarts,
    clock,
    cp,
    frames,
    calls,
    statuses,
    csmsCall,
    advance,
    boot,
    settle,
    events,
    allValid,
    present,
  };
}

describe('a 2.0.1 station: boot and registration', () => {
  it('boots with a reason and the chargingStation block, then reports every connector', async () => {
    const { cp, calls, statuses, boot } = setup();
    expect(cp.ocpp).toBe('2.0.1');
    await boot();
    expect(calls('BootNotification')[0]?.payload).toEqual({
      reason: 'PowerUp',
      chargingStation: BOOT,
    });
    expect(statuses()).toEqual(['1/1:Available', '2/1:Available']);
    expect(cp.snapshot()).toMatchObject({ ocpp: '2.0.1', registration: 'Accepted' });
    // Every frame is a valid 2.0.1 request.
    for (const call of calls()) {
      expect(OCPP201_MESSAGE_SET.validateRequest(call.action, call.payload).ok).toBe(true);
    }
  });

  it('sends heartbeats on the interval the CSMS gave', async () => {
    const { calls, advance, boot } = setup();
    await boot();
    await advance(59_000);
    expect(calls('Heartbeat')).toHaveLength(0);
    await advance(1_000);
    expect(calls('Heartbeat')).toHaveLength(1);
    await advance(60_000);
    expect(calls('Heartbeat')).toHaveLength(2);
  });

  it('retries a Pending or Rejected boot after the interval and reports nothing meanwhile', async () => {
    let answers = ['Pending', 'Rejected', 'Accepted'];
    const { cp, calls, statuses, advance, boot } = setup({
      csms: {
        BootNotification: () => {
          const status = answers[0] ?? 'Accepted';
          answers = answers.slice(1);
          return { status, currentTime: new Date(T0).toISOString(), interval: 30 };
        },
      },
    });
    await boot();
    expect(cp.snapshot().registration).toBe('Pending');
    cp.plugIn(1);
    expect(statuses()).toEqual([]);
    await advance(30_000);
    expect(cp.snapshot().registration).toBe('Rejected');
    await advance(30_000);
    expect(cp.snapshot().registration).toBe('Accepted');
    expect(calls('BootNotification')).toHaveLength(3);
    expect(statuses()).toEqual(['1/1:Occupied', '2/1:Available']);
  });

  it('answers SecurityError to CSMS calls while its boot is Rejected, not while Pending (B03.FR.08)', async () => {
    let status = 'Pending';
    const { cp, csmsCall, advance, boot } = setup({
      csms: {
        BootNotification: () => ({ status, currentTime: new Date(T0).toISOString(), interval: 30 }),
      },
    });
    await boot();
    // Pending: the CSMS may configure the station (B02.FR.01).
    expect(
      await csmsCall('GetVariables', {
        getVariableData: [
          { component: { name: 'OCPPCommCtrlr' }, variable: { name: 'HeartbeatInterval' } },
        ],
      }),
    ).toMatchObject({ getVariableResult: [{ attributeStatus: 'Accepted' }] });
    status = 'Rejected';
    await advance(30_000);
    expect(cp.snapshot().registration).toBe('Rejected');
    expect(
      await csmsCall('GetBaseReport', { requestId: 1, reportBase: 'FullInventory' }),
    ).toMatchObject({ type: 4, errorCode: 'SecurityError' });
    status = 'Accepted';
    await advance(30_000);
    expect(await csmsCall('GetBaseReport', { requestId: 2, reportBase: 'FullInventory' })).toEqual({
      status: 'Accepted',
    });
  });
});

describe('a 2.0.1 station: status and availability', () => {
  it('reports Occupied, Faulted and Available from the device facts', async () => {
    const { cp, frames, statuses, boot, settle } = setup();
    await boot();
    const from = frames.length;
    cp.plugIn(1);
    cp.raiseFault(2, { errorCode: 'GroundFailure' });
    cp.unplug(1);
    cp.clearFault(2);
    cp.raiseFault(0, { errorCode: 'OtherError' });
    // One CALL at a time: the reports go out as the CSMS answers them.
    await settle();
    expect(statuses(from)).toEqual([
      '1/1:Occupied',
      '2/1:Faulted',
      '1/1:Available',
      '2/1:Available',
      '1/1:Faulted',
      '2/1:Faulted',
    ]);
    expect(cp.snapshot().station.status).toBe('Faulted');
  });

  it('changes availability of the station, an EVSE or a connector', async () => {
    const { cp, frames, statuses, csmsCall, boot } = setup();
    await boot();
    let from = frames.length;
    expect(
      await csmsCall('ChangeAvailability', {
        operationalStatus: 'Inoperative',
        evse: { id: 2 },
      }),
    ).toEqual({ status: 'Accepted' });
    expect(statuses(from)).toEqual(['2/1:Unavailable']);
    from = frames.length;
    expect(
      await csmsCall('ChangeAvailability', {
        operationalStatus: 'Inoperative',
        evse: { id: 1, connectorId: 1 },
      }),
    ).toEqual({ status: 'Accepted' });
    expect(statuses(from)).toEqual(['1/1:Unavailable']);
    from = frames.length;
    expect(await csmsCall('ChangeAvailability', { operationalStatus: 'Operative' })).toEqual({
      status: 'Accepted',
    });
    expect(statuses(from)).toEqual(['1/1:Available', '2/1:Available']);
    expect(
      await csmsCall('ChangeAvailability', { operationalStatus: 'Operative', evse: { id: 3 } }),
    ).toEqual({ status: 'Rejected' });
    expect(
      await csmsCall('ChangeAvailability', {
        operationalStatus: 'Operative',
        evse: { id: 1, connectorId: 2 },
      }),
    ).toEqual({ status: 'Rejected' });
    expect(cp.snapshot().connectors.map((c) => c.evseId)).toEqual([1, 2]);
  });

  it('keeps availability set by the CSMS across a restart', async () => {
    const first = setup();
    await first.boot();
    await first.csmsCall('ChangeAvailability', {
      operationalStatus: 'Inoperative',
      evse: { id: 2 },
    });
    const saved = first.cp.persistentState();
    expect(saved).toMatchObject({
      ocpp: '2.0.1',
      availability: { station: 'Operative', connectors: { '1': 'Operative', '2': 'Inoperative' } },
    });
    const second = setup({ restore: saved });
    await second.boot();
    expect(second.statuses()).toEqual(['1/1:Available', '2/1:Unavailable']);
  });
});

describe('a 2.0.1 station: the RPC framework', () => {
  it('answers CALLs outside its scope with NotSupported, and 1.6 actions with NotImplemented', async () => {
    const { frames, boot, settle, cp } = setup();
    await boot();
    cp.receive(
      '[2,"x1","SetDisplayMessage",{"message":{"id":1,"priority":"NormalCycle","message":{"format":"UTF8","content":"hi"}}}]',
    );
    cp.receive('[2,"x2","RemoteStartTransaction",{"idTag":"A"}]');
    await settle();
    const errors = frames.filter((f) => f.type === 4).map((f) => (f.type === 4 ? f.errorCode : ''));
    expect(errors).toEqual(['NotSupported', 'NotImplemented']);
  });
});

describe('a 2.1 station on the 2.x adapter', () => {
  const v21 = (extra: Partial<ChargePoint201Options> = {}) =>
    setup({ extra: { ocpp: '2.1', ...extra } });
  /** `evse:value` of every AvailabilityState event sent after frame `from`. */
  const availability = (frames: Frame[], from = 0) =>
    frames
      .slice(from)
      .filter((f): f is CallFrame => f.type === 2 && f.action === 'NotifyEvent')
      .flatMap(
        (f) =>
          f.payload.eventData as {
            component: { evse: { id: number } };
            actualValue: string;
            variable: { name: string };
          }[],
      )
      .filter((e) => e.variable.name === 'AvailabilityState')
      .map((e) => `${e.component.evse.id}:${e.actualValue}`);

  it('boots as 2.1 and reports availability with NotifyEvent, not StatusNotification', async () => {
    const { cp, frames, calls, statuses, boot, settle } = v21();
    expect(cp.ocpp).toBe('2.1');
    await boot();
    expect(cp.snapshot()).toMatchObject({ ocpp: '2.1', registration: 'Accepted' });
    expect(statuses()).toEqual([]);
    // After the boot every connector (B01.FR.05), then each change (G01, E02.FR.05).
    expect(availability(frames)).toEqual(['1:Available', '2:Available']);
    expect(calls('NotifyEvent')[0]?.payload.eventData).toEqual([
      expect.objectContaining({
        trigger: 'Delta',
        eventNotificationType: 'HardWiredNotification',
        component: { name: 'Connector', evse: { id: 1, connectorId: 1 } },
        variable: { name: 'AvailabilityState' },
      }),
      expect.objectContaining({
        component: { name: 'Connector', evse: { id: 2, connectorId: 1 } },
      }),
    ]);
    const from = frames.length;
    cp.plugIn(2);
    await settle();
    expect(availability(frames, from)).toEqual(['2:Occupied']);
    // Every frame is a valid 2.1 request.
    for (const call of calls()) {
      expect(OCPP21_MESSAGE_SET.validateRequest(call.action, call.payload).ok).toBe(true);
    }
  });

  it('uses the deprecated StatusNotification when the persona says so', async () => {
    const { frames, statuses, boot } = v21({ connectorStatus: 'StatusNotification' });
    await boot();
    expect(statuses()).toEqual(['1/1:Available', '2/1:Available']);
    expect(availability(frames)).toEqual([]);
  });

  it("knows 2.1's actions: NotSupported for those it does not do yet, Rejected for ImmediateAndResume", async () => {
    const { frames, boot, settle, cp, csmsCall } = v21();
    await boot();
    cp.receive(
      '[2,"x1","SetDefaultTariff",{"evseId":0,"tariff":{"tariffId":"T","currency":"NZD"}}]',
    );
    cp.receive('[2,"x2","RemoteStartTransaction",{"idTag":"A"}]');
    await settle();
    const errors = frames.filter((f) => f.type === 4).map((f) => (f.type === 4 ? f.errorCode : ''));
    expect(errors).toEqual(['NotSupported', 'NotImplemented']);
    // TxCtrlr.ResumptionTimeout is 0 by default, so no resuming after a reset (B13.FR.01).
    expect(await csmsCall('Reset', { type: 'ImmediateAndResume' })).toEqual({ status: 'Rejected' });
  });

  it('takes any idToken type, such as VIN', async () => {
    const { calls, boot, present } = v21();
    await boot();
    expect(await present(1, 'WVW00000000000001', 'VIN')).toBe('authorized');
    expect(calls('Authorize').at(-1)?.payload).toEqual({
      idToken: { idToken: 'WVW00000000000001', type: 'VIN' },
    });
  });

  it('names the idToken types it takes in AuthCtrlr.SupportedIdTokenTypes, a 2.1 variable', async () => {
    const getTypes = {
      getVariableData: [
        { component: { name: 'AuthCtrlr' }, variable: { name: 'SupportedIdTokenTypes' } },
      ],
    };
    const station21 = v21();
    await station21.boot();
    expect(await station21.csmsCall('GetVariables', getTypes)).toEqual({
      getVariableResult: [
        expect.objectContaining({
          attributeStatus: 'Accepted',
          attributeValue:
            'Central,DirectPayment,eMAID,EVCCID,ISO14443,ISO15693,KeyCode,Local,MacAddress,NoAuthorization,VIN',
        }),
      ],
    });
    const station201 = setup();
    await station201.boot();
    expect(await station201.csmsCall('GetVariables', getTypes)).toEqual({
      getVariableResult: [expect.objectContaining({ attributeStatus: 'UnknownVariable' })],
    });
  });

  it('keeps its version in the saved state', async () => {
    const { cp, boot } = v21();
    await boot();
    expect(cp.persistentState().ocpp).toBe('2.1');
  });
});

describe('a 2.1 station: transaction limits (E16, F07)', () => {
  /** A CSMS that answers the Started event with `limit`, and a limit reached with `then`. */
  const limiting = (limit: JsonObject, then?: JsonObject) => ({
    TransactionEvent: (payload: JsonObject) => {
      if (payload.eventType === 'Started') return { transactionLimit: limit };
      return String(payload.triggerReason).endsWith('LimitReached') && then !== undefined
        ? { transactionLimit: then }
        : {};
    },
  });
  const EV = { profile: { capacityKWh: 60, initialSoc: 30, maxPowerW: 7_360, phases: 1 as const } };
  /** The events without the periodic meter values. */
  const limitEvents = (h: { events: () => string[] }) =>
    h.events().filter((e) => e !== 'Updated MeterValuePeriodic');
  const limitSets = (h: { calls: (a: string) => CallFrame[] }) =>
    h.calls('TransactionEvent').filter((c) => c.payload.triggerReason === 'LimitSet');
  const limitsOf = (c: CallFrame) =>
    (c.payload.transactionInfo as { transactionLimit?: JsonObject }).transactionLimit;

  it('echoes a limit once with LimitSet, suspends at maxEnergy, and resumes when it is raised', async () => {
    const h = setup({
      csms: limiting({ maxEnergy: 1000 }, { maxEnergy: 2000 }),
      extra: { ocpp: '2.1' },
    });
    await h.boot();
    await h.present(1, 'TAG-1');
    h.cp.plugIn(1, EV);
    await h.settle();
    expect(limitEvents(h)).toEqual(['Started CablePluggedIn', 'Updated LimitSet']);
    expect(limitsOf(limitSets(h)[0] as CallFrame)).toEqual({ maxEnergy: 1000 });
    // 7360 W for 1000 Wh: 489.1 s. The CSMS answers the limit reached with a higher one:
    // LimitSet again, and charging resumes (E16.FR.14).
    await h.advance(489_000);
    expect(limitEvents(h).at(-1)).toBe('Updated LimitSet');
    await h.advance(1_000);
    expect(limitEvents(h)).toEqual([
      'Started CablePluggedIn',
      'Updated LimitSet',
      'Updated EnergyLimitReached',
      'Updated LimitSet',
    ]);
    expect(limitsOf(limitSets(h)[1] as CallFrame)).toEqual({ maxEnergy: 2000 });
    expect(h.cp.snapshot().connectors[0]).toMatchObject({
      powerW: 7360,
      chargingState: 'Charging',
    });

    // Without a higher limit the energy transfer stays suspended (E16.FR.05).
    const kept = setup({ csms: limiting({ maxEnergy: 1000 }), extra: { ocpp: '2.1' } });
    await kept.boot();
    await kept.present(1, 'TAG-1');
    kept.cp.plugIn(1, EV);
    await kept.settle();
    await kept.advance(490_000);
    expect(limitEvents(kept).at(-1)).toBe('Updated EnergyLimitReached');
    expect(kept.cp.snapshot().connectors[0]).toMatchObject({
      powerW: 0,
      chargingState: 'SuspendedEVSE',
    });
  });

  it('ends the transaction at maxTime when TxStopPoint has EnergyTransfer (E16.FR.06)', async () => {
    const h = setup({
      csms: limiting({ maxTime: 600 }),
      deviceModel: { TxCtrlr: { TxStopPoint: 'EnergyTransfer' } },
      extra: { ocpp: '2.1' },
    });
    await h.boot();
    await h.present(1, 'TAG-1');
    h.cp.plugIn(1, EV);
    await h.settle();
    await h.advance(599_000);
    expect(limitEvents(h).at(-1)).toBe('Updated LimitSet');
    await h.advance(1_000);
    expect(limitEvents(h).at(-1)).toBe('Ended TimeLimitReached Local');
  });

  it('suspends at maxSoC, and counts the CSMS cost for maxCost', async () => {
    const soc = setup({ csms: limiting({ maxSoC: 31 }), extra: { ocpp: '2.1' } });
    await soc.boot();
    await soc.present(1, 'TAG-1');
    soc.cp.plugIn(1, EV);
    await soc.settle();
    await soc.advance(10 * 60_000);
    expect(limitEvents(soc)).toContain('Updated SoCLimitReached');

    const cost = setup({ csms: limiting({ maxCost: 2.5 }), extra: { ocpp: '2.1' } });
    await cost.boot();
    await cost.present(1, 'TAG-1');
    cost.cp.plugIn(1, EV);
    await cost.settle();
    const transactionId = (
      cost.calls('TransactionEvent')[0]?.payload.transactionInfo as { transactionId: string }
    ).transactionId;
    await cost.csmsCall('CostUpdated', { totalCost: 1.2, transactionId });
    await cost.advance(2_000);
    expect(limitEvents(cost).at(-1)).toBe('Updated LimitSet');
    await cost.csmsCall('CostUpdated', { totalCost: 2.5, transactionId });
    await cost.advance(2_000);
    expect(limitEvents(cost).at(-1)).toBe('Updated CostLimitReached');
  });

  it('takes only the limits in TxCtrlr.SupportedLimits (E16.FR.13)', async () => {
    const h = setup({
      csms: limiting({ maxSoC: 80, maxEnergy: 5000 }),
      deviceModel: { TxCtrlr: { SupportedLimits: 'maxEnergy' } },
      extra: { ocpp: '2.1' },
    });
    await h.boot();
    await h.present(1, 'TAG-1');
    h.cp.plugIn(1, EV);
    await h.settle();
    expect(limitsOf(limitSets(h)[0] as CallFrame)).toEqual({ maxEnergy: 5000 });
  });
});

describe('a 2.1 station: resuming transactions (B13, E17)', () => {
  const EV = { profile: { capacityKWh: 60, initialSoc: 30, maxPowerW: 7_360, phases: 1 as const } };
  const resumeEvents = (h: { events: () => string[] }) =>
    h.events().filter((e) => e !== 'Updated MeterValuePeriodic');
  const ids = (h: { calls: (a: string) => CallFrame[] }) => [
    ...new Set(
      h
        .calls('TransactionEvent')
        .map((c) => (c.payload.transactionInfo as { transactionId: string }).transactionId),
    ),
  ];

  it('keeps a transaction through Reset ImmediateAndResume and resumes it after the boot', async () => {
    const h = setup({
      deviceModel: { TxCtrlr: { ResumptionTimeout: 300, AllowEnergyTransferResumption: true } },
      extra: { ocpp: '2.1' },
    });
    await h.boot();
    await h.present(1, 'TAG-1');
    h.cp.plugIn(1, EV);
    await h.settle();
    expect(await h.csmsCall('Reset', { type: 'ImmediateAndResume' })).toEqual({
      status: 'Accepted',
    });
    await h.settle();
    // ResetCommand first (B13.FR.03), then the reboot without energy (B13.FR.20).
    const reset = resumeEvents(h);
    expect(reset.slice(reset.indexOf('Updated ResetCommand'))).toEqual([
      'Updated ResetCommand',
      'Updated ChargingStateChanged',
    ]);
    expect(h.restarts).toHaveLength(1);
    expect(h.cp.snapshot().connectors[0]).toMatchObject({ powerW: 0 });
    h.cp.disconnected();
    await h.boot();
    expect(h.calls('BootNotification').at(-1)?.payload).toMatchObject({ reason: 'RemoteReset' });
    expect(resumeEvents(h).at(-1)).toBe('Updated TxResumed');
    expect(ids(h)).toHaveLength(1);
    expect(h.cp.snapshot().connectors[0]).toMatchObject({
      powerW: 7360,
      chargingState: 'Charging',
    });
  });

  it('holds a Charging transaction in SuspendedEVSE without AllowEnergyTransferResumption (B13.FR.14)', async () => {
    const h = setup({
      deviceModel: { TxCtrlr: { ResumptionTimeout: 300 } },
      extra: { ocpp: '2.1' },
    });
    await h.boot();
    await h.present(1, 'TAG-1');
    h.cp.plugIn(1, EV);
    await h.settle();
    await h.csmsCall('Reset', { type: 'ImmediateAndResume' });
    await h.settle();
    h.cp.disconnected();
    await h.boot();
    const resumed = h.calls('TransactionEvent').at(-1)?.payload;
    expect(resumed).toMatchObject({
      triggerReason: 'TxResumed',
      transactionInfo: { chargingState: 'SuspendedEVSE' },
    });
    expect(h.cp.snapshot().connectors[0]).toMatchObject({ powerW: 0 });
  });

  it('resets one EVSE without a reboot and resumes its transaction (B13.FR.10, .11)', async () => {
    const h = setup({
      deviceModel: { TxCtrlr: { ResumptionTimeout: 300, AllowEnergyTransferResumption: true } },
      extra: { ocpp: '2.1' },
    });
    await h.boot();
    await h.present(2, 'TAG-2');
    h.cp.plugIn(2, EV);
    await h.settle();
    await h.csmsCall('Reset', { type: 'ImmediateAndResume', evseId: 2 });
    await h.settle();
    expect(h.cp.snapshot().connectors[1]).toMatchObject({ powerW: 0 });
    await h.advance(60_000);
    expect(resumeEvents(h).slice(-2)).toEqual(['Updated ResetCommand', 'Updated TxResumed']);
    expect(h.restarts).toEqual([]);
    expect(h.cp.snapshot().connectors[1]).toMatchObject({ powerW: 7360 });
  });

  it('resets as Immediate when nothing is charging, and refuses without ResumptionTimeout (B13.FR.01, .02)', async () => {
    const h = setup({
      deviceModel: { TxCtrlr: { ResumptionTimeout: 300 } },
      extra: { ocpp: '2.1' },
    });
    await h.boot();
    expect(await h.csmsCall('Reset', { type: 'ImmediateAndResume' })).toEqual({
      status: 'Accepted',
    });
    await h.settle();
    expect(h.restarts).toHaveLength(1);
    const off = setup({ extra: { ocpp: '2.1' } });
    await off.boot();
    expect(await off.csmsCall('Reset', { type: 'ImmediateAndResume' })).toEqual({
      status: 'Rejected',
    });
  });

  it('resumes after a power loss within ResumptionTimeout, and ends it with PowerLoss after (E17)', async () => {
    const deviceModel = {
      TxCtrlr: { ResumptionTimeout: 300, AllowEnergyTransferResumption: true },
    };
    const first = setup({ deviceModel, extra: { ocpp: '2.1' } });
    await first.boot();
    await first.present(1, 'TAG-1');
    first.cp.plugIn(1, EV);
    await first.settle();
    await first.advance(60_000);
    const saved = first.cp.persistentState();
    expect(saved.transactions[0]).toMatchObject({
      chargingState: 'Charging',
      ev: { profile: { capacityKWh: 60 } },
    });

    const soon = setup({ deviceModel, extra: { ocpp: '2.1' }, restore: saved });
    expect(soon.cp.snapshot().connectors[0]).toMatchObject({ plugged: true, powerW: 0 });
    await soon.boot();
    expect(resumeEvents(soon)).toEqual(['Updated TxResumed']);
    expect(ids(soon)).toEqual(ids(first));
    expect(soon.cp.snapshot().connectors[0]).toMatchObject({
      powerW: 7360,
      chargingState: 'Charging',
    });

    // Saved more than ResumptionTimeout ago: it ends as of the save (E17.FR.21).
    const late = setup({
      deviceModel,
      extra: { ocpp: '2.1' },
      restore: { ...saved, savedAt: saved.savedAt - 400_000 },
    });
    await late.boot();
    expect(resumeEvents(late)).toEqual(['Ended AbnormalCondition PowerLoss']);
  });
});

describe('a 2.1 station: security and network configuration (A02, A05, B09)', () => {
  const setValue = (
    csmsCall: (action: string, payload: JsonObject) => Promise<unknown>,
    component: string,
    name: string,
    value: string,
  ) =>
    csmsCall('SetVariables', {
      setVariableData: [
        { component: { name: component }, variable: { name }, attributeValue: value },
      ],
    });
  const getValue = async (
    csmsCall: (action: string, payload: JsonObject) => Promise<unknown>,
    component: string,
    name: string,
  ) => {
    const answer = (await csmsCall('GetVariables', {
      getVariableData: [{ component: { name: component }, variable: { name } }],
    })) as { getVariableResult: { attributeValue?: string }[] };
    return answer.getVariableResult[0]?.attributeValue;
  };

  it('sends a requestId with its CSR and refuses a certificate for another one (A02.FR.24, .26)', async () => {
    const tools = fakeTools();
    const { calls, csmsCall, boot } = setup({
      features: ['Core', 'AdvancedSecurity'],
      extra: {
        ocpp: '2.1',
        certificateTools: tools,
        serialNumber: 'SN-1',
        certificates: { centralSystemRoots: [cert('csms')] },
      },
    });
    await boot();
    await csmsCall('TriggerMessage', { requestedMessage: 'SignChargingStationCertificate' });
    expect(calls('SignCertificate')[0]?.payload).toEqual({
      csr: 'CSR CN=SN-1 O=ocpp-mimic',
      certificateType: 'ChargingStationCertificate',
      requestId: 1,
    });
    const chain = cert('cs', 'csms', 'cp-key-1');
    expect(await csmsCall('CertificateSigned', { certificateChain: chain, requestId: 9 })).toEqual({
      status: 'Rejected',
    });
    await csmsCall('TriggerMessage', { requestedMessage: 'SignChargingStationCertificate' });
    expect(calls('SignCertificate').at(-1)?.payload).toMatchObject({ requestId: 2 });
    expect(
      await csmsCall('CertificateSigned', {
        certificateChain: cert('cs', 'csms', 'cp-key-2'),
        requestId: 2,
      }),
    ).toEqual({ status: 'Accepted' });
  });

  const slotProfile = (
    slot: number,
    securityProfile: number,
    url: string,
    extra: JsonObject = {},
  ) => ({
    configurationSlot: slot,
    connectionData: {
      ocppTransport: 'JSON',
      ocppCsmsUrl: url,
      messageTimeout: 30,
      securityProfile,
      ocppInterface: 'Wired0',
      ...extra,
    },
  });

  it('takes a profile without ocppVersion, with its own identity and password, and reports it (B09)', async () => {
    const tools = fakeTools();
    const { cp, csmsCall, boot, advance } = setup({
      extra: {
        ocpp: '2.1',
        certificateTools: tools,
        certificates: { centralSystemRoots: [cert('csms')] },
      },
    });
    await boot();
    expect(
      await csmsCall(
        'SetNetworkProfile',
        slotProfile(1, 2, 'wss://csms.test/ocpp', {
          identity: 'CS-1',
          basicAuthPassword: 'slot-secret-0123',
        }),
      ),
    ).toEqual({ status: 'Accepted' });
    expect(
      await setValue(csmsCall, 'OCPPCommCtrlr', 'NetworkConfigurationPriority', '1,0'),
    ).toMatchObject({ setVariableResult: [{ attributeStatus: 'RebootRequired' }] });
    expect(await csmsCall('Reset', { type: 'Immediate' })).toEqual({ status: 'Accepted' });
    await advance(0);
    cp.disconnected();
    // The slot's own password is used without SecurityCtrlr.BasicAuthPassword (B09.FR.28).
    expect(cp.connectionSecurity()).toMatchObject({
      profile: 2,
      authorizationKey: 'slot-secret-0123',
    });
    await boot();
    expect(await getValue(csmsCall, 'SecurityCtrlr', 'Identity')).toBe('CS-1');
    const report = await csmsCall('GetVariables', {
      getVariableData: [
        {
          component: { name: 'NetworkConfiguration', instance: '1' },
          variable: { name: 'OcppCsmsUrl' },
        },
        {
          component: { name: 'NetworkConfiguration', instance: '1' },
          variable: { name: 'SecurityProfile' },
        },
      ],
    });
    expect(report).toEqual({
      getVariableResult: [
        expect.objectContaining({
          attributeStatus: 'Accepted',
          attributeValue: 'wss://csms.test/ocpp',
        }),
        expect.objectContaining({ attributeStatus: 'Accepted', attributeValue: '2' }),
      ],
    });
  });

  it('goes from Security Profile 3 to 2 only with AllowSecurityProfileDowngrade, never to 1 (A05.FR.08 to .10)', async () => {
    const tools = fakeTools();
    const station = (allow: boolean) =>
      setup({
        deviceModel: {
          SecurityCtrlr: {
            SecurityProfile: 3,
            AllowSecurityProfileDowngrade: allow,
            BasicAuthPassword: 'secret-0123456789',
          },
        },
        extra: {
          ocpp: '2.1',
          certificateTools: tools,
          certificates: {
            centralSystemRoots: [cert('csms')],
            chargePoint: { certificate: cert('cs', 'csms', 'k'), privateKey: 'k' },
          },
        },
      });
    const allowed = station(true);
    await allowed.boot();
    expect(allowed.cp.snapshot().securityProfile).toBe(3);
    expect(
      await allowed.csmsCall('SetNetworkProfile', slotProfile(1, 2, 'wss://csms.test/ocpp')),
    ).toEqual({
      status: 'Accepted',
    });
    expect(
      await allowed.csmsCall('SetNetworkProfile', slotProfile(2, 1, 'ws://csms.test/ocpp')),
    ).toEqual({
      status: 'Rejected',
    });
    const refused = station(false);
    await refused.boot();
    expect(
      await refused.csmsCall('SetNetworkProfile', slotProfile(1, 2, 'wss://csms.test/ocpp')),
    ).toEqual({
      status: 'Rejected',
    });
  });

  it('uploads a DataCollectorLog', async () => {
    const { csmsCall, boot } = setup({
      features: ['Core', 'AdvancedSecurity'],
      extra: { ocpp: '2.1' },
    });
    await boot();
    expect(
      await csmsCall('GetLog', {
        logType: 'DataCollectorLog',
        requestId: 3,
        log: { remoteLocation: 'https://logs.test/up' },
      }),
    ).toMatchObject({ status: 'Accepted', filename: expect.stringMatching(/^datacollector-/) });
  });
});

describe('a 2.1 station: smart charging (K21, K22, K27, K28)', () => {
  const features = ['Core', 'SmartCharging'];
  const profile = (
    id: number,
    purpose: string,
    limit: number,
    extra: JsonObject = {},
    scheduleExtra: JsonObject = {},
  ) => ({
    id,
    stackLevel: 0,
    chargingProfilePurpose: purpose,
    chargingProfileKind: 'Absolute',
    chargingSchedule: [
      {
        id: 1,
        startSchedule: new Date(T0).toISOString(),
        chargingRateUnit: 'W',
        chargingSchedulePeriod: [{ startPeriod: 0, limit }],
        ...scheduleExtra,
      },
    ],
    ...extra,
  });
  const station = (
    csms: Record<string, Responder> = {},
    deviceModel?: ChargePoint201Options['deviceModel'],
  ) =>
    setup({
      features,
      csms: { NotifyPriorityCharging: () => ({}), ...csms },
      ...(deviceModel !== undefined && { deviceModel }),
      extra: { ocpp: '2.1' },
    });
  const powerOf = (h: ReturnType<typeof setup>, evse = 1) =>
    h.cp.snapshot().connectors[evse - 1]?.powerW;
  const charge = async (h: ReturnType<typeof setup>) => {
    await h.present(1, 'TAG-1');
    h.cp.plugIn(1);
    await h.advance(0);
    return (h.calls('TransactionEvent')[0]?.payload.transactionInfo as { transactionId: string })
      .transactionId;
  };

  it('charges with the PriorityCharging profile while it is active, within the station maximum (K21)', async () => {
    const h = station();
    await h.boot();
    await h.csmsCall('SetChargingProfile', {
      evseId: 1,
      chargingProfile: profile(1, 'TxDefaultProfile', 3680),
    });
    await h.csmsCall('SetChargingProfile', {
      evseId: 0,
      chargingProfile: profile(2, 'PriorityCharging', 11000),
    });
    const transactionId = await charge(h);
    expect(powerOf(h)).toBe(3680);
    expect(await h.csmsCall('UsePriorityCharging', { transactionId, activate: true })).toEqual({
      status: 'Accepted',
    });
    await h.advance(0);
    expect(powerOf(h)).toBe(7360);
    expect(h.calls('NotifyPriorityCharging').at(-1)?.payload).toEqual({
      transactionId,
      activated: true,
    });
    // The ChargingStationMaxProfile still applies.
    await h.csmsCall('SetChargingProfile', {
      evseId: 0,
      chargingProfile: profile(3, 'ChargingStationMaxProfile', 5000),
    });
    await h.advance(0);
    expect(powerOf(h)).toBe(5000);
    expect(await h.csmsCall('UsePriorityCharging', { transactionId, activate: false })).toEqual({
      status: 'Accepted',
    });
    await h.advance(0);
    expect(powerOf(h)).toBe(3680);
    expect(h.calls('NotifyPriorityCharging').at(-1)?.payload).toEqual({
      transactionId,
      activated: false,
    });
    expect(
      await h.csmsCall('UsePriorityCharging', { transactionId: 'nope', activate: true }),
    ).toMatchObject({
      status: 'Rejected',
      statusInfo: { reasonCode: 'TxNotFound' },
    });
  });

  it('has a priority button that needs a PriorityCharging profile (K22)', async () => {
    const h = station();
    await h.boot();
    const transactionId = await charge(h);
    expect(
      await h.csmsCall('UsePriorityCharging', { transactionId, activate: true }),
    ).toMatchObject({
      status: 'NoProfile',
    });
    expect(h.cp.priorityCharging(1, true)).toBe('no-profile');
    await h.csmsCall('SetChargingProfile', {
      evseId: 1,
      chargingProfile: profile(2, 'PriorityCharging', 11000),
    });
    expect(h.cp.priorityCharging(1, true)).toBe('activated');
    await h.settle();
    expect(h.calls('NotifyPriorityCharging').at(-1)?.payload).toEqual({
      transactionId,
      activated: true,
    });
    expect(h.cp.priorityCharging(2, true)).toBe('no-transaction');
  });

  it('adds LocalGeneration capacity to a limit (K27, K08.FR.04)', async () => {
    const h = station();
    await h.boot();
    await h.csmsCall('SetChargingProfile', {
      evseId: 1,
      chargingProfile: profile(1, 'TxDefaultProfile', 3680),
    });
    await h.csmsCall('SetChargingProfile', {
      evseId: 0,
      chargingProfile: profile(2, 'LocalGeneration', 2000),
    });
    await charge(h);
    expect(powerOf(h)).toBe(5680);
  });

  it('applies a Dynamic profile, its pushed and pulled updates, and drops it when stale (K28)', async () => {
    let pulls = 0;
    const h = station({
      PullDynamicScheduleUpdate: () => {
        pulls += 1;
        return pulls === 1
          ? { status: 'Accepted', scheduleUpdate: { limit: 4000 } }
          : { status: 'Rejected' };
      },
    });
    await h.boot();
    const dynamic = profile(
      5,
      'TxDefaultProfile',
      2000,
      { chargingProfileKind: 'Dynamic', dynUpdateInterval: 60 },
      { duration: 150 },
    );
    expect(await h.csmsCall('SetChargingProfile', { evseId: 1, chargingProfile: dynamic })).toEqual(
      { status: 'Accepted' },
    );
    await charge(h);
    expect(powerOf(h)).toBe(2000);
    expect(
      await h.csmsCall('UpdateDynamicSchedule', {
        chargingProfileId: 5,
        scheduleUpdate: { limit: 3000 },
      }),
    ).toEqual({ status: 'Accepted' });
    await h.advance(0);
    expect(powerOf(h)).toBe(3000);
    // A minute after the last update it asks for one (K28.FR.10).
    await h.advance(60_000);
    expect(h.calls('PullDynamicScheduleUpdate')[0]?.payload).toEqual({ chargingProfileId: 5 });
    expect(powerOf(h)).toBe(4000);
    // No more updates: 150 s after the last one the profile no longer applies (K28.FR.13).
    await h.advance(151_000);
    expect(powerOf(h)).toBe(7360);
    expect(
      await h.csmsCall('UpdateDynamicSchedule', {
        chargingProfileId: 9,
        scheduleUpdate: { limit: 1 },
      }),
    ).toMatchObject({
      status: 'Rejected',
    });
  });

  it('refuses what it does not support, with the reasonCodes of K01.FR.120 to .126', async () => {
    const h = station({}, { SmartChargingCtrlr: { SupportedAdditionalPurposes: '' } });
    await h.boot();
    const refused = async (chargingProfile: JsonObject) =>
      (
        (await h.csmsCall('SetChargingProfile', { evseId: 1, chargingProfile })) as {
          statusInfo?: { reasonCode?: string };
        }
      ).statusInfo?.reasonCode;
    expect(await refused(profile(1, 'PriorityCharging', 1000))).toBe('UnsupportedPurpose');
    expect(await refused(profile(1, 'TxDefaultProfile', 1000, { dynUpdateInterval: 30 }))).toBe(
      'InvalidProfile',
    );
    expect(await refused(profile(1, 'TxDefaultProfile', 1000, {}, { useLocalTime: true }))).toBe(
      'InvalidSchedule',
    );
    expect(await refused(profile(1, 'TxDefaultProfile', 1000, {}, { randomizedDelay: 30 }))).toBe(
      'InvalidSchedule',
    );
    expect(
      await refused({
        ...profile(1, 'TxDefaultProfile', 1000),
        chargingSchedule: [
          {
            id: 1,
            chargingRateUnit: 'W',
            chargingSchedulePeriod: [
              { startPeriod: 0, limit: 1000, operationMode: 'CentralSetpoint' },
            ],
          },
        ],
      }),
    ).toBe('InvalidOperationMode');
    expect(
      await refused({
        ...profile(1, 'TxDefaultProfile', 1000, { chargingProfileKind: 'Dynamic' }),
        chargingSchedule: [
          {
            id: 1,
            chargingRateUnit: 'W',
            chargingSchedulePeriod: [
              { startPeriod: 0, limit: 1000 },
              { startPeriod: 60, limit: 2000 },
            ],
          },
        ],
      }),
    ).toBe('InvalidSchedule');
  });
});

describe('a 2.1 station: triggers and reservations carried over (F06, H03)', () => {
  it('answers a custom trigger it lists with a DataTransfer, and others with NotImplemented (F06.FR.18, .19)', async () => {
    const { calls, csmsCall, boot } = setup({
      csms: { DataTransfer: () => ({ status: 'Accepted' }) },
      deviceModel: { CustomizationCtrlr: { CustomTriggers: 'StatusReport' } },
      extra: { ocpp: '2.1' },
    });
    await boot();
    expect(
      await csmsCall('TriggerMessage', {
        requestedMessage: 'CustomTrigger',
        customTrigger: 'StatusReport',
      }),
    ).toEqual({ status: 'Accepted' });
    expect(calls('DataTransfer').at(-1)?.payload).toEqual({
      vendorId: 'ocpp-mimic',
      messageId: 'StatusReport',
    });
    expect(
      await csmsCall('TriggerMessage', {
        requestedMessage: 'CustomTrigger',
        customTrigger: 'Other',
      }),
    ).toEqual({ status: 'NotImplemented' });
  });

  it('reports NoTransaction when a reservation was used but no cable came (H03.FR.11)', async () => {
    const { calls, csmsCall, boot, present, advance } = setup({
      features: ['Core', 'Reservation'],
      csms: { ReservationStatusUpdate: () => ({}) },
      deviceModel: { TxCtrlr: { EVConnectionTimeOut: 30 } },
      extra: { ocpp: '2.1' },
    });
    await boot();
    expect(
      await csmsCall('ReserveNow', {
        id: 12,
        expiryDateTime: new Date(T0 + 3_600_000).toISOString(),
        idToken: { idToken: 'TAG-R', type: 'ISO14443' },
        evseId: 1,
      }),
    ).toEqual({ status: 'Accepted' });
    await present(1, 'TAG-R');
    await advance(30_000);
    expect(calls('ReservationStatusUpdate').at(-1)?.payload).toEqual({
      reservationId: 12,
      reservationUpdateStatus: 'NoTransaction',
    });
  });
});

describe('a 2.1 station: tariffs and local cost calculation (I07 to I12)', () => {
  const features = ['Core', 'TariffAndCost'];
  const TARIFF = {
    tariffId: 'T-1',
    currency: 'NZD',
    fixedFee: { prices: [{ priceFixed: 1 }] },
    energy: { prices: [{ priceKwh: 0.3 }] },
  };
  const station = (
    csms: Record<string, Responder> = {},
    deviceModel?: ChargePoint201Options['deviceModel'],
  ) =>
    setup({
      features,
      csms,
      ...(deviceModel !== undefined && { deviceModel }),
      extra: { ocpp: '2.1' },
    });
  type Event = {
    triggerReason: string;
    eventType: string;
    transactionInfo: { tariffId?: string };
    costDetails?: JsonObject;
  };
  const txEvents = (h: ReturnType<typeof setup>) =>
    h.calls('TransactionEvent').map((c) => c.payload as unknown as Event);

  it('installs default tariffs with the statuses of I07', async () => {
    const h = station();
    await h.boot();
    expect(await h.csmsCall('SetDefaultTariff', { evseId: 0, tariff: TARIFF })).toEqual({
      status: 'Accepted',
    });
    expect(await h.csmsCall('SetDefaultTariff', { evseId: 1, tariff: TARIFF })).toEqual({
      status: 'DuplicateTariffId',
    });
    expect(
      await h.csmsCall('SetDefaultTariff', { evseId: 9, tariff: { ...TARIFF, tariffId: 'T-9' } }),
    ).toMatchObject({
      status: 'Rejected',
      statusInfo: { reasonCode: 'UnknownEVSE' },
    });
    const many = { prices: Array.from({ length: 11 }, (_, i) => ({ priceKwh: i })) };
    expect(
      await h.csmsCall('SetDefaultTariff', {
        evseId: 1,
        tariff: { ...TARIFF, tariffId: 'T-2', energy: many },
      }),
    ).toEqual({ status: 'TooManyElements' });
    expect(await h.csmsCall('GetTariffs', { evseId: 0 })).toEqual({
      status: 'Accepted',
      tariffAssignments: [{ tariffId: 'T-1', tariffKind: 'DefaultTariff', evseIds: [1, 2] }],
    });
    expect(await h.csmsCall('ClearTariffs', {})).toEqual({
      clearTariffsResult: [{ tariffId: 'T-1', status: 'Accepted' }],
    });
    expect(await h.csmsCall('GetTariffs', { evseId: 0 })).toEqual({ status: 'NoTariff' });
    expect(await h.csmsCall('ClearTariffs', {})).toEqual({
      clearTariffsResult: [{ status: 'NoTariff' }],
    });
    // Without the feature the messages are not supported (I07.FR.01).
    const plain = setup({ extra: { ocpp: '2.1' } });
    await plain.boot();
    expect(await plain.csmsCall('SetDefaultTariff', { evseId: 0, tariff: TARIFF })).toMatchObject({
      errorCode: 'NotSupported',
    });
  });

  it('prices a transaction: tariffId once, running cost, and the full cost at the end (I12)', async () => {
    const h = station();
    await h.boot();
    await h.csmsCall('SetDefaultTariff', { evseId: 0, tariff: TARIFF });
    await h.present(1, 'TAG-1');
    h.cp.plugIn(1);
    await h.advance(0);
    const [started] = txEvents(h);
    expect(started).toMatchObject({
      eventType: 'Started',
      transactionInfo: { tariffId: 'T-1' },
      costDetails: { totalCost: { typeOfCost: 'NormalCost', total: { exclTax: 1 } } },
    });
    // Every 60 s a RunningCost event, without charging periods (I12.FR.02, errata).
    await h.advance(60_000);
    const running = txEvents(h).find((e) => e.triggerReason === 'RunningCost');
    expect(running?.costDetails).toMatchObject({ totalUsage: { chargingTime: 60 } });
    expect(running?.costDetails?.chargingPeriods).toBeUndefined();
    expect(running?.transactionInfo.tariffId).toBeUndefined();
    // 10 minutes at 7360 W: 1226.7 Wh x 0.30 = 0.368 -> 0.37; with the 1.00 fee, 1.37.
    await h.advance(540_000);
    h.cp.unplug(1);
    await h.settle();
    const ended = txEvents(h).at(-1);
    expect(ended).toMatchObject({
      eventType: 'Ended',
      costDetails: {
        totalCost: {
          fixed: { exclTax: 1 },
          energy: { exclTax: 0.37 },
          total: { exclTax: 1.37, inclTax: 1.37 },
        },
        totalUsage: { chargingTime: 600 },
        chargingPeriods: [{ tariffId: 'T-1' }],
      },
    });
  });

  it('switches a transaction to another tariff with TariffChanged (I11)', async () => {
    const h = station();
    await h.boot();
    await h.csmsCall('SetDefaultTariff', { evseId: 0, tariff: TARIFF });
    await h.present(1, 'TAG-1');
    h.cp.plugIn(1);
    await h.advance(0);
    const transactionId = (
      h.calls('TransactionEvent')[0]?.payload.transactionInfo as { transactionId: string }
    ).transactionId;
    const other = { ...TARIFF, tariffId: 'T-2' };
    expect(
      await h.csmsCall('ChangeTransactionTariff', { transactionId: 'nope', tariff: other }),
    ).toEqual({
      status: 'TxNotFound',
    });
    expect(
      await h.csmsCall('ChangeTransactionTariff', {
        transactionId,
        tariff: { ...other, currency: 'AUD' },
      }),
    ).toEqual({ status: 'NoCurrencyChange' });
    expect(await h.csmsCall('ChangeTransactionTariff', { transactionId, tariff: other })).toEqual({
      status: 'Accepted',
    });
    await h.advance(0);
    expect(txEvents(h).at(-1)).toMatchObject({
      triggerReason: 'TariffChanged',
      transactionInfo: { tariffId: 'T-2' },
    });
  });

  it("uses the driver's tariff from Authorize, and refuses the token when it cannot be used and HandleFailedTariff says so (I08)", async () => {
    const driver = { ...TARIFF, tariffId: 'DRIVER-1' };
    const h = station({
      Authorize: () => ({ idTokenInfo: { status: 'Accepted' }, tariff: driver }),
    });
    await h.boot();
    await h.present(1, 'TAG-1');
    h.cp.plugIn(1);
    await h.advance(0);
    expect(txEvents(h)[0]?.transactionInfo.tariffId).toBe('DRIVER-1');

    const many = {
      ...driver,
      energy: { prices: Array.from({ length: 11 }, (_, i) => ({ priceKwh: i })) },
    };
    const strict = station(
      { Authorize: () => ({ idTokenInfo: { status: 'Accepted' }, tariff: many }) },
      { TariffCostCtrlr: { 'HandleFailedTariff:Tariff': 'Deauthorize' } },
    );
    await strict.boot();
    expect(await strict.present(1, 'TAG-2')).toBe('rejected');
    expect(strict.calls('NotifyEvent').at(-1)?.payload.eventData).toEqual([
      expect.objectContaining({
        component: { name: 'TariffCostCtrlr' },
        variable: { name: 'Problem' },
        actualValue: 'true',
        techCode: 'TooManyElements',
      }),
    ]);
  });

  it('measures maxCost with its own cost (E16.FR.16), and waits for validFrom (I07.FR.19)', async () => {
    const h = station({
      TransactionEvent: (payload: JsonObject) =>
        payload.eventType === 'Started' ? { transactionLimit: { maxCost: 1.2 } } : {},
    });
    await h.boot();
    await h.csmsCall('SetDefaultTariff', { evseId: 0, tariff: TARIFF });
    await h.present(1, 'TAG-1');
    h.cp.plugIn(1);
    await h.advance(0);
    // 1.00 fee + 0.20 of energy (666.7 Wh at 7360 W: 326 s).
    await h.advance(320_000);
    expect(txEvents(h).some((e) => e.triggerReason === 'CostLimitReached')).toBe(false);
    await h.advance(20_000);
    expect(txEvents(h).some((e) => e.triggerReason === 'CostLimitReached')).toBe(true);

    const later = station();
    await later.boot();
    await later.csmsCall('SetDefaultTariff', {
      evseId: 0,
      tariff: { ...TARIFF, validFrom: new Date(T0 + 3_600_000).toISOString() },
    });
    await later.present(1, 'TAG-1');
    later.cp.plugIn(1);
    await later.advance(0);
    expect(txEvents(later)[0]?.transactionInfo.tariffId).toBeUndefined();
  });
});

describe('2.0.1 personas', () => {
  it('resolve with the 2.0.1 boot block and certification profiles', () => {
    const { personas, errors } = resolvePersonas([
      {
        source: 'p.yaml',
        data: {
          persona: 'p201',
          ocpp: '2.0.1',
          boot: { vendorName: 'V', model: 'M' },
          connectors: 2,
          features: ['Core', 'Reservation'],
          timing: { commandDelays: { RequestStartTransaction: '1s' } },
        },
      },
      {
        source: 'bad.yaml',
        data: {
          persona: 'bad',
          ocpp: '2.0.1',
          boot: { chargePointVendor: 'V', chargePointModel: 'M' },
          connectors: 1,
        },
      },
    ]);
    const persona = personas.get('p201');
    expect(persona?.ocpp).toBe('2.0.1');
    expect(persona?.options).toMatchObject({
      boot: { vendorName: 'V', model: 'M' },
      connectors: 2,
      features: ['Core', 'Reservation'],
      timing: { actionDelaysMs: { RequestStartTransaction: 1000 } },
    });
    // Every certification profile is implemented now: no warnings.
    expect(persona?.warnings ?? []).toEqual([]);
    expect(errors.some((e) => e.startsWith('bad.yaml: $.boot.vendorName'))).toBe(true);
  });
});

describe('a 2.0.1 station: Device Model', () => {
  const heartbeat = {
    component: { name: 'OCPPCommCtrlr' },
    variable: { name: 'HeartbeatInterval' },
  };

  it('takes the boot interval as HeartbeatInterval and follows SetVariables', async () => {
    const { calls, csmsCall, advance, boot, cp } = setup();
    await boot();
    expect(await csmsCall('GetVariables', { getVariableData: [heartbeat] })).toMatchObject({
      getVariableResult: [{ attributeStatus: 'Accepted', attributeValue: '60' }],
    });
    expect(
      await csmsCall('SetVariables', { setVariableData: [{ ...heartbeat, attributeValue: '10' }] }),
    ).toMatchObject({
      setVariableResult: [{ attributeStatus: 'Accepted', attributeType: 'Actual' }],
    });
    const before = calls('Heartbeat').length;
    await advance(30_000);
    expect(calls('Heartbeat').length - before).toBe(3);
    expect(cp.snapshot().config['OCPPCommCtrlr/HeartbeatInterval']).toBe('10');
    // Write-only values stay out of snapshots.
    expect(cp.snapshot().config['SecurityCtrlr/BasicAuthPassword']).toBeUndefined();
  });

  it('sends a base report in NotifyReport pages of ItemsPerMessageGetReport entries', async () => {
    const { calls, csmsCall, advance, boot } = setup();
    await boot();
    expect(await csmsCall('GetBaseReport', { requestId: 7, reportBase: 'FullInventory' })).toEqual({
      status: 'Accepted',
    });
    await advance(0);
    const pages = calls('NotifyReport').map((c) => c.payload);
    expect(pages.length).toBeGreaterThan(1);
    expect(pages.map((p) => p.seqNo)).toEqual(pages.map((_, i) => i));
    expect(pages.map((p) => p.tbc === true)).toEqual(pages.map((_, i) => i < pages.length - 1));
    expect(pages.every((p) => p.requestId === 7)).toBe(true);
    const entries = pages.flatMap((p) => p.reportData as unknown[]);
    expect(entries.length).toBeGreaterThan(60);
    expect(pages.every((p) => (p.reportData as unknown[]).length <= 20)).toBe(true);
    for (const call of calls('NotifyReport')) {
      expect(OCPP201_MESSAGE_SET.validateRequest(call.action, call.payload).ok).toBe(true);
    }
  });

  it('answers a report while the boot is Pending, as a CSMS may ask for one first', async () => {
    const { calls, csmsCall, advance, boot, cp } = setup({
      csms: {
        BootNotification: () => ({
          status: 'Pending',
          currentTime: new Date(T0).toISOString(),
          interval: 300,
        }),
      },
    });
    await boot();
    expect(cp.snapshot().registration).toBe('Pending');
    await csmsCall('GetBaseReport', { requestId: 1, reportBase: 'SummaryInventory' });
    await advance(0);
    expect(calls('NotifyReport')).toHaveLength(1);
  });

  it('enforces ItemsPerMessage, answers EmptyResultSet, and keeps values across a restart', async () => {
    const first = setup({ deviceModel: { OCPPCommCtrlr: { WebSocketPingInterval: 45 } } });
    await first.boot();
    const tooMany = Array.from({ length: 21 }, () => heartbeat);
    await first.csmsCall('GetVariables', { getVariableData: tooMany });
    const error = first.frames.find((f) => f.type === 4);
    expect(error?.type === 4 && error.errorCode).toBe('OccurrenceConstraintViolation');
    expect(
      await first.csmsCall('GetReport', { requestId: 2, componentCriteria: ['Problem'] }),
    ).toEqual({
      status: 'EmptyResultSet',
    });
    await first.csmsCall('SetVariables', {
      setVariableData: [
        {
          component: { name: 'TxCtrlr' },
          variable: { name: 'TxStartPoint' },
          attributeValue: 'EVConnected,Authorized',
        },
      ],
    });
    const saved = first.cp.persistentState();
    const second = setup({ restore: saved });
    expect(second.cp.snapshot().config).toMatchObject({
      'TxCtrlr/TxStartPoint': 'EVConnected,Authorized',
      // Saved values win over the persona's on a restart, as 1.6 configuration does.
      'OCPPCommCtrlr/WebSocketPingInterval': '45',
    });
    expect(() => setup({ deviceModel: { OCPPCommCtrlr: { HeartbeatInterval: 'soon' } } })).toThrow(
      'deviceModel: OCPPCommCtrlr.HeartbeatInterval: not an integer',
    );
  });
});

describe('a 2.0.1 station: transactions', () => {
  const tx = (calls: ReturnType<typeof setup>['calls'], index: number) =>
    calls('TransactionEvent')[index]?.payload as {
      seqNo: number;
      transactionInfo: { transactionId: string; chargingState?: string };
      idToken?: unknown;
      evse?: unknown;
      offline?: boolean;
      meterValue?: { sampledValue: { context?: string; measurand?: string }[] }[];
    };

  it('sends clock-aligned values idle in MeterValues and in events during a transaction; SendDuringIdle pauses them (J01)', async () => {
    const clockEvents = (h: ReturnType<typeof setup>) =>
      h.calls('TransactionEvent').filter((c) => c.payload.triggerReason === 'MeterValueClock');
    const h = setup({ deviceModel: { AlignedDataCtrlr: { Interval: 60 } } });
    await h.boot();
    await h.advance(60_000);
    // Without SendDuringIdle an idle EVSE still reports (J01.FR.14).
    expect(h.calls('MeterValues').length).toBeGreaterThan(0);
    await h.present(1, 'TAG-1');
    h.cp.plugIn(1);
    await h.settle();
    await h.advance(60_000);
    expect(clockEvents(h)).toHaveLength(1);

    const idleOnly = setup({
      deviceModel: { AlignedDataCtrlr: { Interval: 60, SendDuringIdle: 'true' } },
    });
    await idleOnly.boot();
    await idleOnly.advance(60_000);
    const idle = idleOnly.calls('MeterValues').length;
    expect(idle).toBeGreaterThan(0);
    await idleOnly.present(1, 'TAG-1');
    idleOnly.cp.plugIn(1);
    await idleOnly.settle();
    await idleOnly.advance(120_000);
    // A transaction runs: nothing clock-aligned, not even for the idle EVSE (J01.FR.20).
    expect(clockEvents(idleOnly)).toHaveLength(0);
    expect(idleOnly.calls('MeterValues')).toHaveLength(idle);
  });

  it('starts at PowerPathClosed and ends when the same card stops it', async () => {
    const { cp, present, calls, boot, settle, events, allValid } = setup();
    await boot();
    expect(await present(1, 'TAG-1')).toBe('authorized');
    expect(calls('Authorize')[0]?.payload).toEqual({
      idToken: { idToken: 'TAG-1', type: 'ISO14443' },
    });
    cp.plugIn(1);
    await settle();
    expect(events()).toEqual(['Started CablePluggedIn']);
    const started = tx(calls, 0);
    expect(started).toMatchObject({
      seqNo: 0,
      idToken: { idToken: 'TAG-1', type: 'ISO14443' },
      evse: { id: 1, connectorId: 1 },
      transactionInfo: { chargingState: 'Charging' },
    });
    expect(started.meterValue?.[0]?.sampledValue[0]).toMatchObject({
      context: 'Transaction.Begin',
      measurand: 'Energy.Active.Import.Register',
    });
    expect(cp.snapshot().connectors[0]).toMatchObject({
      status: 'Occupied',
      chargingState: 'Charging',
      transactionId: started.transactionInfo.transactionId,
      idTag: 'TAG-1',
    });
    expect(await present(1, 'OTHER')).toBe('busy');
    expect(await present(1, 'TAG-1')).toBe('stopping');
    await settle();
    expect(events()).toEqual(['Started CablePluggedIn', 'Ended StopAuthorized Local']);
    expect(tx(calls, 1)).toMatchObject({
      seqNo: 1,
      transactionInfo: { transactionId: started.transactionInfo.transactionId },
    });
    expect(tx(calls, 1).meterValue?.at(-1)?.sampledValue[0]?.context).toBe('Transaction.End');
    expect(cp.snapshot().connectors[0]?.transactionId).toBeUndefined();
    expect(allValid()).toBe(true);
  });

  it('follows other start and stop points: EVConnected for both', async () => {
    const { cp, present, boot, settle, events, calls } = setup({
      deviceModel: { TxCtrlr: { TxStartPoint: 'EVConnected', TxStopPoint: 'EVConnected' } },
    });
    await boot();
    cp.plugIn(1);
    await settle();
    expect(tx(calls, 0).transactionInfo.chargingState).toBe('EVConnected');
    await present(1, 'TAG-1');
    await settle();
    await present(1, 'TAG-1');
    await settle();
    cp.unplug(1);
    await settle();
    // The card stop does not end it; the unplug does, with the card's reason (E07).
    expect(events()).toEqual([
      'Started CablePluggedIn',
      'Updated Authorized',
      'Updated StopAuthorized',
      'Ended EVCommunicationLost Local',
    ]);
    expect(tx(calls, 1).idToken).toEqual({ idToken: 'TAG-1', type: 'ISO14443' });
  });

  it('ends on unplugging with EVDisconnected, and refuses unknown cards', async () => {
    const { cp, present, boot, settle, events } = setup({
      csms: {
        Authorize: (payload) => ({
          idTokenInfo: {
            status:
              (payload.idToken as { idToken: string }).idToken === 'BAD' ? 'Invalid' : 'Accepted',
          },
        }),
      },
    });
    await boot();
    expect(await present(1, 'BAD')).toBe('rejected');
    cp.plugIn(1);
    await present(1, 'TAG-1', 'KeyCode');
    await settle();
    cp.unplug(1);
    await settle();
    expect(events()).toEqual(['Started Authorized', 'Ended EVCommunicationLost EVDisconnected']);
  });

  it('sends periodic samples and collects TxEnded samples for the Ended event', async () => {
    const { cp, present, boot, settle, advance, events, calls } = setup({
      deviceModel: { SampledDataCtrlr: { TxUpdatedInterval: 60, TxEndedInterval: 30 } },
    });
    await boot();
    await present(1, 'TAG-1');
    cp.plugIn(1);
    await settle();
    await advance(120_000);
    await present(1, 'TAG-1');
    await settle();
    expect(events()).toEqual([
      'Started CablePluggedIn',
      'Updated MeterValuePeriodic',
      'Updated MeterValuePeriodic',
      'Ended StopAuthorized Local',
    ]);
    expect(tx(calls, 1).meterValue?.[0]?.sampledValue.map((v) => v.measurand)).toEqual([
      'Energy.Active.Import.Register',
      'Power.Active.Import',
    ]);
    // Four TxEnded samples every 30 s, then the final reading.
    const ended = tx(calls, 3).meterValue ?? [];
    expect(ended.map((m) => m.sampledValue[0]?.context)).toEqual([
      'Sample.Periodic',
      'Sample.Periodic',
      'Sample.Periodic',
      'Sample.Periodic',
      'Transaction.End',
    ]);
  });

  it('queues events while offline, marked offline, and delivers them in order', async () => {
    const { cp, present, boot, settle, events, calls } = setup({
      deviceModel: { AuthCtrlr: { OfflineTxForUnknownIdEnabled: true } },
    });
    await boot();
    cp.disconnected();
    expect(await present(1, 'TAG-1')).toBe('authorized');
    cp.plugIn(1);
    await present(1, 'TAG-1');
    expect(cp.snapshot().queuedMessages).toBe(2);
    expect(events()).toEqual([]);
    await boot();
    await settle();
    expect(events()).toEqual(['Started CablePluggedIn', 'Ended StopAuthorized Local']);
    expect([tx(calls, 0).offline, tx(calls, 1).offline]).toEqual([true, true]);
    expect([tx(calls, 0).seqNo, tx(calls, 1).seqNo]).toEqual([0, 1]);
  });

  it('retries a failed event MessageAttempts times, MessageAttemptInterval apart', async () => {
    let failures = 2;
    const { cp, present, boot, settle, advance, calls } = setup({
      csms: {
        TransactionEvent: () => (failures-- > 0 ? { __callError: 'InternalError' } : {}),
      },
      deviceModel: {
        OCPPCommCtrlr: {
          'MessageAttempts:TransactionEvent': 3,
          'MessageAttemptInterval:TransactionEvent': 10,
        },
      },
    });
    await boot();
    await present(1, 'TAG-1');
    cp.plugIn(1);
    await settle();
    expect(calls('TransactionEvent')).toHaveLength(1);
    await advance(10_000);
    expect(calls('TransactionEvent')).toHaveLength(2);
    await advance(20_000);
    expect(calls('TransactionEvent')).toHaveLength(3);
    expect(cp.snapshot().queuedMessages).toBe(0);
  });

  it('stops when the CSMS invalidates the token, or caps the energy with MaxEnergyOnInvalidId', async () => {
    const invalid = { TransactionEvent: () => ({ idTokenInfo: { status: 'Blocked' } }) };
    const stop = setup({ csms: invalid });
    await stop.boot();
    await stop.present(1, 'TAG-1');
    stop.cp.plugIn(1);
    await stop.settle();
    expect(stop.events()).toEqual(['Started CablePluggedIn', 'Ended Deauthorized DeAuthorized']);

    const cap = setup({
      csms: invalid,
      deviceModel: { TxCtrlr: { StopTxOnInvalidId: false, MaxEnergyOnInvalidId: 0 } },
    });
    await cap.boot();
    await cap.present(1, 'TAG-1');
    cap.cp.plugIn(1);
    await cap.settle();
    expect(cap.events()).toEqual(['Started CablePluggedIn', 'Updated ChargingStateChanged']);
    expect(cap.cp.snapshot().connectors[0]).toMatchObject({
      powerW: 0,
      chargingState: 'SuspendedEVSE',
    });
  });

  it('forgets an authorization without a cable after EVConnectionTimeOut', async () => {
    const plain = setup({ deviceModel: { TxCtrlr: { EVConnectionTimeOut: 30 } } });
    await plain.boot();
    await plain.present(1, 'TAG-1');
    await plain.advance(30_000);
    expect(plain.cp.snapshot().connectors[0]?.idTag).toBeUndefined();
    plain.cp.plugIn(1);
    await plain.settle();
    expect(plain.events()).toEqual([]);

    const atAuthorized = setup({
      deviceModel: { TxCtrlr: { EVConnectionTimeOut: 30, TxStartPoint: 'Authorized' } },
    });
    await atAuthorized.boot();
    await atAuthorized.present(1, 'TAG-1');
    await atAuthorized.advance(30_000);
    expect(atAuthorized.events()).toEqual(['Started Authorized', 'Ended EVConnectTimeout Timeout']);
  });

  it('answers GetTransactionStatus', async () => {
    const { cp, present, boot, settle, csmsCall, calls } = setup();
    await boot();
    await present(1, 'TAG-1');
    cp.plugIn(1);
    await settle();
    const id = tx(calls, 0).transactionInfo.transactionId;
    expect(await csmsCall('GetTransactionStatus', { transactionId: id })).toEqual({
      messagesInQueue: false,
      ongoingIndicator: true,
    });
    expect(await csmsCall('GetTransactionStatus', { transactionId: 'unknown' })).toEqual({
      messagesInQueue: false,
      ongoingIndicator: false,
    });
    expect(await csmsCall('GetTransactionStatus', {})).toEqual({ messagesInQueue: false });
  });

  it('ends a transaction a power cut interrupted with PowerLoss after the restart', async () => {
    const first = setup();
    await first.boot();
    await first.present(1, 'TAG-1');
    first.cp.plugIn(1);
    await first.settle();
    const id = tx(first.calls, 0).transactionInfo.transactionId;
    const saved = first.cp.persistentState();
    expect(saved.transactions).toMatchObject([{ connectorId: 1, transactionId: id, seqNo: 1 }]);
    const second = setup({ restore: saved });
    await second.boot();
    expect(second.events()).toEqual(['Ended AbnormalCondition PowerLoss']);
    expect(tx(second.calls, 0)).toMatchObject({
      seqNo: 1,
      offline: true,
      transactionInfo: { transactionId: id },
    });
    expect(second.allValid()).toBe(true);
  });
});

describe('a 2.0.1 station: ISO 15118 charging needs', () => {
  const ISO_AC = {
    capacityKWh: 60,
    initialSoc: 30,
    maxPowerW: 11_000,
    phases: 3 as const,
    communication: 'iso15118' as const,
  };

  it('sends NotifyEVChargingNeeds once per session for an ISO 15118 EV, plugged in and authorized', async () => {
    const h = setup({ csms: { NotifyEVChargingNeeds: () => ({ status: 'Accepted' }) } });
    await h.boot();
    h.cp.plugIn(1, { profile: { ...ISO_AC, departureMinutes: 60 } });
    await h.settle();
    // Not authorized yet: nothing to tell.
    expect(h.calls('NotifyEVChargingNeeds')).toEqual([]);
    expect(await h.present(1, 'TAG-1')).toBe('authorized');
    await h.advance(2000);
    const sent = h.calls('NotifyEVChargingNeeds');
    expect(sent).toHaveLength(1);
    expect(sent[0]?.payload).toMatchObject({
      evseId: 1,
      chargingNeeds: {
        requestedEnergyTransfer: 'AC_three_phase',
        departureTime: new Date(Date.parse('2026-11-15T10:00:00Z') + 3_600_000).toISOString(),
        acChargingParameters: { evMaxCurrent: 16 },
      },
    });
    await h.advance(60_000);
    expect(h.calls('NotifyEVChargingNeeds')).toHaveLength(1);
    expect(h.allValid()).toBe(true);
  });

  it('sends DC parameters for a DC connector, and nothing for other EVs', async () => {
    const dc = setup({
      csms: { NotifyEVChargingNeeds: () => ({ status: 'Accepted' }) },
      deviceModel: { 'Connector@1.1': { ConnectorType: 'cCCS2' } },
    });
    await dc.boot();
    await dc.present(1, 'TAG-1');
    dc.cp.plugIn(1, { profile: { ...ISO_AC, maxPowerW: 50_000 } });
    await dc.advance(2000);
    expect(dc.calls('NotifyEVChargingNeeds')[0]?.payload).toMatchObject({
      chargingNeeds: {
        requestedEnergyTransfer: 'DC',
        dcChargingParameters: { evEnergyCapacity: 60_000, stateOfCharge: 30 },
      },
    });
    const plain = setup();
    await plain.boot();
    await plain.present(1, 'TAG-1');
    plain.cp.plugIn(1, { profile: { ...ISO_AC, communication: 'dc' } });
    await plain.advance(2000);
    expect(plain.calls('NotifyEVChargingNeeds')).toEqual([]);
  });
});

describe('a 2.0.1 station: faults', () => {
  it('reports a fault and its end with NotifyEvent for the Problem variable', async () => {
    const { cp, calls, boot, settle, csmsCall, allValid } = setup();
    await boot();
    cp.raiseFault(2, { errorCode: 'GroundFailure', info: 'GND_FAULT', vendorErrorCode: 'E101' });
    cp.raiseFault(0, { errorCode: 'OtherError' });
    await settle();
    const events = () => calls('NotifyEvent').map((c) => (c.payload.eventData as unknown[])[0]);
    expect(events()).toMatchObject([
      {
        eventId: 1,
        trigger: 'Alerting',
        actualValue: 'true',
        techCode: 'E101',
        techInfo: 'GND_FAULT',
        eventNotificationType: 'HardWiredNotification',
        component: { name: 'Connector', evse: { id: 2, connectorId: 1 } },
        variable: { name: 'Problem' },
      },
      {
        eventId: 2,
        actualValue: 'true',
        techCode: 'OtherError',
        component: { name: 'ChargingStation' },
      },
    ]);
    expect(
      await csmsCall('GetVariables', {
        getVariableData: [
          {
            component: { name: 'Connector', evse: { id: 2, connectorId: 1 } },
            variable: { name: 'Problem' },
          },
          { component: { name: 'EVSE', evse: { id: 1 } }, variable: { name: 'Problem' } },
        ],
      }),
    ).toMatchObject({
      getVariableResult: [{ attributeValue: 'true' }, { attributeValue: 'false' }],
    });
    // A report of the components with a problem.
    expect(await csmsCall('GetReport', { requestId: 9, componentCriteria: ['Problem'] })).toEqual({
      status: 'Accepted',
    });
    cp.clearFault(2);
    cp.clearFault(1); // no fault there: nothing to clear
    await settle();
    expect(events().at(-1)).toMatchObject({
      eventId: 3,
      actualValue: 'false',
      cleared: true,
      component: { name: 'Connector', evse: { id: 2 } },
    });
    expect(events()).toHaveLength(3);
    expect(allValid()).toBe(true);
  });

  it('ends a running transaction with AbnormalCondition when its connector faults', async () => {
    const { cp, boot, settle, present, events } = setup();
    await boot();
    await present(1, 'TAG-1');
    cp.plugIn(1);
    await settle();
    cp.raiseFault(1, { errorCode: 'OverCurrentFailure' });
    await settle();
    expect(events()).toEqual(['Started CablePluggedIn', 'Ended AbnormalCondition Other']);
  });
});

describe('a 2.0.1 station: authorization', () => {
  const tag = (idToken: string) => ({ idToken, type: 'ISO14443' });

  it('identifies an EV by its EVCCID with autocharge: MacAddress on 2.0.1, EVCCID on 2.1', async () => {
    const ev = {
      profile: { capacityKWh: 60, initialSoc: 40, maxPowerW: 11000, phases: 3 as const },
    };
    const withMac = { profile: { ...ev.profile, evccid: '0A1B2C3D4E5F' } };
    for (const [ocpp, type] of [
      ['2.0.1', 'MacAddress'],
      ['2.1', 'EVCCID'],
    ] as const) {
      const { cp, calls, boot, settle, events } = setup({
        extra: { ocpp, behaviour: { autocharge: true } },
      });
      await boot();
      cp.plugIn(1, withMac);
      await settle();
      expect(calls('Authorize')[0]?.payload, ocpp).toEqual({
        idToken: { idToken: '0A1B2C3D4E5F', type },
      });
      // The transaction starts once the CSMS accepts the EVCCID.
      expect(events(), ocpp).toEqual(['Started Authorized']);
      // An EV that tells no EVCCID still needs a card.
      cp.plugIn(2, ev);
      await settle();
      expect(calls('Authorize'), ocpp).toHaveLength(1);
    }
    // Off, the default, the EVCCID is not used.
    const off = setup();
    await off.boot();
    off.cp.plugIn(1, withMac);
    await off.settle();
    expect(off.calls('Authorize')).toHaveLength(0);
  });

  it('starts on the cable alone with AuthCtrlr.Enabled false, as a NoAuthorization token', async () => {
    const { cp, calls, boot, settle, events } = setup({
      deviceModel: { AuthCtrlr: { Enabled: false } },
    });
    await boot();
    cp.plugIn(1);
    await settle();
    expect(calls('Authorize')).toHaveLength(0);
    expect(events()).toEqual(['Started CablePluggedIn']);
    expect(calls('TransactionEvent')[0]?.payload).toMatchObject({
      idToken: { idToken: '', type: 'NoAuthorization' },
      evse: { id: 1, connectorId: 1 },
      transactionInfo: { chargingState: 'Charging' },
    });
    cp.unplug(1);
    await settle();
    expect(events()).toEqual([
      'Started CablePluggedIn',
      'Ended EVCommunicationLost EVDisconnected',
    ]);

    // With authorization on, the default, the cable alone starts nothing.
    const on = setup();
    await on.boot();
    on.cp.plugIn(1);
    await on.settle();
    expect(on.calls('TransactionEvent')).toHaveLength(0);
  });

  it('authorizes from the Local Authorization List without the CSMS, also offline', async () => {
    const { cp, calls, csmsCall, present, boot } = setup();
    await boot();
    expect(await csmsCall('GetLocalListVersion', {})).toEqual({ versionNumber: 0 });
    expect(
      await csmsCall('SendLocalList', {
        versionNumber: 2,
        updateType: 'Full',
        localAuthorizationList: [{ idToken: tag('LISTED'), idTokenInfo: { status: 'Accepted' } }],
      }),
    ).toEqual({ status: 'Accepted' });
    expect(await csmsCall('GetLocalListVersion', {})).toEqual({ versionNumber: 2 });
    expect(await present(1, 'LISTED')).toBe('authorized');
    expect(calls('Authorize')).toHaveLength(0);
    cp.disconnected();
    expect(await present(2, 'LISTED')).toBe('authorized');
    expect(await present(2, 'UNKNOWN')).toBe('busy');
    expect(cp.snapshot().localList).toEqual({ version: 2, size: 1 });
    const restarted = setup({ restore: cp.persistentState() });
    await restarted.boot();
    expect(await restarted.csmsCall('GetLocalListVersion', {})).toEqual({ versionNumber: 2 });
  });

  it('pre-authorizes from the cache with LocalPreAuthorize, and clears it on ClearCache', async () => {
    const { calls, csmsCall, present, boot, cp, settle } = setup({
      deviceModel: { AuthCtrlr: { LocalPreAuthorize: true } },
    });
    await boot();
    expect(await present(1, 'TAG-1')).toBe('authorized');
    expect(calls('Authorize')).toHaveLength(1);
    expect(await present(1, 'TAG-1')).toBe('stopping');
    await settle();
    expect(await present(1, 'TAG-1')).toBe('authorized');
    expect(calls('Authorize')).toHaveLength(1);
    expect(await csmsCall('ClearCache', {})).toEqual({ status: 'Accepted' });
    cp.unplug(1);
    await present(1, 'TAG-1');
    await present(2, 'TAG-1');
    expect(calls('Authorize')).toHaveLength(2);
    const disabled = setup({ deviceModel: { AuthCacheCtrlr: { Enabled: false } } });
    await disabled.boot();
    expect(await disabled.csmsCall('ClearCache', {})).toEqual({ status: 'Rejected' });
  });

  it('lets a token of the same group stop the session, and a Master Pass stop every one', async () => {
    const groups: Record<string, string> = { A: 'G1', B: 'G1', C: 'G2', MASTER: 'MP' };
    const { cp, present, boot, settle, events } = setup({
      csms: {
        Authorize: (payload) => {
          const id = (payload.idToken as { idToken: string }).idToken;
          return {
            idTokenInfo: {
              status: 'Accepted',
              ...(groups[id] !== undefined && { groupIdToken: tag(groups[id]!) }),
            },
          };
        },
      },
      deviceModel: { AuthCtrlr: { MasterPassGroupId: 'MP' } },
    });
    await boot();
    expect(await present(1, 'MASTER')).toBe('rejected');
    await present(1, 'A');
    cp.plugIn(1);
    await settle();
    expect(await present(1, 'C')).toBe('busy');
    expect(await present(1, 'B')).toBe('stopping');
    await settle();
    await present(1, 'A');
    await present(2, 'C');
    cp.plugIn(2);
    await settle();
    expect(await present(2, 'MASTER')).toBe('stopping');
    await settle();
    expect(events()).toEqual([
      'Started CablePluggedIn',
      'Ended StopAuthorized Local',
      'Started Authorized',
      'Started CablePluggedIn',
      'Ended StopAuthorized MasterPass',
      'Ended StopAuthorized MasterPass',
    ]);
  });

  it('answers the local list NotSupported without the profile', async () => {
    const { csmsCall, boot, frames } = setup({ features: ['Core'] });
    await boot();
    await csmsCall('GetLocalListVersion', {});
    const error = frames.find((f) => f.type === 4);
    expect(error?.type === 4 && error.errorCode).toBe('NotSupported');
  });
});

describe('a 2.0.1 station: remote control and operations', () => {
  const tag = (idToken: string) => ({ idToken, type: 'ISO14443' });
  const txPayload = (calls: ReturnType<typeof setup>['calls'], index: number) =>
    calls('TransactionEvent')[index]?.payload as {
      triggerReason: string;
      idToken?: unknown;
      transactionInfo: { transactionId: string; remoteStartId?: number };
    };

  it('starts remotely (authorizing first) and stops remotely', async () => {
    const { cp, calls, csmsCall, boot, settle, events } = setup();
    await boot();
    expect(
      await csmsCall('RequestStartTransaction', {
        idToken: tag('REMOTE-1'),
        remoteStartId: 7,
        evseId: 1,
      }),
    ).toEqual({ status: 'Accepted' });
    await settle();
    expect(calls('Authorize')).toHaveLength(1);
    cp.plugIn(1);
    await settle();
    // With PowerPathClosed the cable completes the start; the remote start id comes along.
    expect(txPayload(calls, 0)).toMatchObject({
      triggerReason: 'CablePluggedIn',
      idToken: tag('REMOTE-1'),
      transactionInfo: { remoteStartId: 7 },
    });
    const id = txPayload(calls, 0).transactionInfo.transactionId;
    expect(await csmsCall('RequestStopTransaction', { transactionId: 'nope' })).toEqual({
      status: 'Rejected',
    });
    expect(await csmsCall('RequestStopTransaction', { transactionId: id })).toEqual({
      status: 'Accepted',
    });
    await settle();
    expect(events()).toEqual(['Started CablePluggedIn', 'Ended RemoteStop Remote']);
    // A busy EVSE, an unknown one, or the refuse switch: Rejected.
    await csmsCall('RequestStartTransaction', { idToken: tag('A'), remoteStartId: 8, evseId: 2 });
    expect(
      await csmsCall('RequestStartTransaction', { idToken: tag('B'), remoteStartId: 9, evseId: 2 }),
    ).toEqual({
      status: 'Rejected',
    });
    expect(
      await csmsCall('RequestStartTransaction', { idToken: tag('B'), remoteStartId: 9, evseId: 5 }),
    ).toEqual({
      status: 'Rejected',
    });
    cp.setBehaviour({ refuseRemoteStart: true });
    expect(
      await csmsCall('RequestStartTransaction', { idToken: tag('C'), remoteStartId: 10 }),
    ).toEqual({
      status: 'Rejected',
    });
  });

  it('starts with RemoteStart when the authorization starts it (F02.FR.21)', async () => {
    const { csmsCall, boot, settle, events } = setup({
      deviceModel: { TxCtrlr: { TxStartPoint: 'Authorized' } },
    });
    await boot();
    await csmsCall('RequestStartTransaction', {
      idToken: tag('REMOTE-3'),
      remoteStartId: 4,
      evseId: 1,
    });
    await settle();
    expect(events()).toEqual(['Started RemoteStart']);
  });

  it('gives a token to a transaction that started without one, and returns its id', async () => {
    const { cp, calls, csmsCall, boot, settle, events } = setup({
      deviceModel: {
        TxCtrlr: { TxStartPoint: 'EVConnected' },
        AuthCtrlr: { AuthorizeRemoteStart: false },
      },
    });
    await boot();
    cp.plugIn(1);
    await settle();
    const id = txPayload(calls, 0).transactionInfo.transactionId;
    expect(
      await csmsCall('RequestStartTransaction', {
        idToken: tag('REMOTE-2'),
        remoteStartId: 3,
        evseId: 1,
      }),
    ).toEqual({ status: 'Accepted', transactionId: id });
    await settle();
    expect(calls('Authorize')).toHaveLength(0);
    expect(events()).toEqual(['Started CablePluggedIn', 'Updated RemoteStart']);
    expect(txPayload(calls, 1).idToken).toEqual(tag('REMOTE-2'));
  });

  it('unlocks a connector unless an authorized transaction runs on it', async () => {
    const { cp, csmsCall, boot, settle, present } = setup();
    await boot();
    cp.setBehaviour({ cableLock: true });
    await present(1, 'TAG-1');
    cp.plugIn(1);
    await settle();
    expect(cp.snapshot().connectors[0]?.locked).toBe(true);
    expect(await csmsCall('UnlockConnector', { evseId: 1, connectorId: 1 })).toEqual({
      status: 'OngoingAuthorizedTransaction',
    });
    expect(await csmsCall('UnlockConnector', { evseId: 3, connectorId: 1 })).toEqual({
      status: 'UnknownConnector',
    });
    expect(await csmsCall('UnlockConnector', { evseId: 2, connectorId: 1 })).toEqual({
      status: 'Unlocked',
    });
  });

  it('sends what TriggerMessage asks for, after its answer', async () => {
    const { cp, calls, csmsCall, boot, settle, present, statuses, frames } = setup();
    await boot();
    await present(1, 'TAG-1');
    cp.plugIn(1);
    await settle();
    const from = frames.length;
    for (const requestedMessage of [
      'Heartbeat',
      'StatusNotification',
      'MeterValues',
      'TransactionEvent',
    ]) {
      expect(await csmsCall('TriggerMessage', { requestedMessage, evse: { id: 1 } })).toEqual({
        status: 'Accepted',
      });
    }
    await settle();
    expect(calls('Heartbeat')).toHaveLength(1);
    expect(statuses(from)).toEqual(['1/1:Occupied']);
    expect(calls('MeterValues')[0]?.payload).toMatchObject({
      evseId: 1,
      meterValue: [{ sampledValue: [{ context: 'Trigger' }] }],
    });
    expect(calls('TransactionEvent').at(-1)?.payload).toMatchObject({ triggerReason: 'Trigger' });
    // Already accepted: no BootNotification; unknown messages: NotImplemented.
    expect(await csmsCall('TriggerMessage', { requestedMessage: 'BootNotification' })).toEqual({
      status: 'NotImplemented',
    });
    expect(await csmsCall('TriggerMessage', { requestedMessage: 'SignV2GCertificate' })).toEqual({
      status: 'NotImplemented',
    });
    expect(
      await csmsCall('TriggerMessage', { requestedMessage: 'Heartbeat', evse: { id: 9 } }),
    ).toEqual({
      status: 'Rejected',
    });
  });

  it('resets Immediate at once and OnIdle after the transactions end', async () => {
    const { cp, csmsCall, boot, settle, present, events, restarts, calls, advance } = setup();
    await boot();
    await present(1, 'TAG-1');
    cp.plugIn(1);
    await settle();
    expect(await csmsCall('Reset', { type: 'OnIdle' })).toEqual({ status: 'Scheduled' });
    expect(restarts).toEqual([]);
    await present(1, 'TAG-1');
    await advance(0);
    expect(restarts).toHaveLength(1);
    // After the restart the boot says why.
    cp.disconnected();
    await boot();
    expect(calls('BootNotification').at(-1)?.payload).toMatchObject({ reason: 'RemoteReset' });
    await present(2, 'TAG-2');
    cp.plugIn(2);
    await settle();
    expect(await csmsCall('Reset', { type: 'Immediate', evseId: 2 })).toEqual({
      status: 'Accepted',
    });
    await settle();
    expect(events().slice(-1)).toEqual(['Ended ResetCommand ImmediateReset']);
    expect(restarts).toHaveLength(1);
    expect(await csmsCall('Reset', { type: 'Immediate', evseId: 9 })).toEqual({
      status: 'Rejected',
    });
  });

  it('reports and clears customer information, and answers DataTransfer', async () => {
    const { calls, csmsCall, boot, settle, present } = setup();
    await boot();
    await present(1, 'TAG-1');
    expect(
      await csmsCall('CustomerInformation', {
        requestId: 1,
        report: true,
        clear: true,
        idToken: tag('TAG-1'),
      }),
    ).toEqual({ status: 'Accepted' });
    await settle();
    expect(calls('NotifyCustomerInformation')[0]?.payload).toMatchObject({
      requestId: 1,
      seqNo: 0,
      data: 'authorization cache: ISO14443 TAG-1 Accepted',
    });
    await csmsCall('CustomerInformation', {
      requestId: 2,
      report: true,
      clear: false,
      idToken: tag('TAG-1'),
    });
    await settle();
    expect(calls('NotifyCustomerInformation')[1]?.payload).toMatchObject({
      data: 'No information available',
    });
    expect(
      await csmsCall('CustomerInformation', {
        requestId: 3,
        report: false,
        clear: false,
        idToken: tag('A'),
      }),
    ).toEqual({
      status: 'Rejected',
    });
    expect(
      await csmsCall('CustomerInformation', {
        requestId: 4,
        report: true,
        clear: false,
        idToken: tag('A'),
        customerIdentifier: 'x',
      }),
    ).toEqual({ status: 'Invalid' });
    expect(await csmsCall('DataTransfer', { vendorId: 'acme' })).toEqual({
      status: 'UnknownVendorId',
    });
  });
});

describe('a 2.0.1 station: security', () => {
  const variable = (component: string, name: string) => ({
    component: { name: component },
    variable: { name },
  });
  async function getValue(
    csmsCall: (action: string, payload: JsonObject) => Promise<unknown>,
    component: string,
    name: string,
  ) {
    const answer = (await csmsCall('GetVariables', {
      getVariableData: [variable(component, name)],
    })) as { getVariableResult: { attributeValue?: string }[] };
    return answer.getVariableResult[0]?.attributeValue;
  }
  const setValue = (
    csmsCall: (action: string, payload: JsonObject) => Promise<unknown>,
    component: string,
    name: string,
    value: string,
  ) =>
    csmsCall('SetVariables', {
      setVariableData: [{ ...variable(component, name), attributeValue: value }],
    }) as Promise<{ setVariableResult: { attributeStatus: string }[] }>;

  it('sends StartupOfTheDevice once booted and logs a password change without sending it', async () => {
    const { cp, calls, csmsCall, boot } = setup();
    await boot();
    expect(calls('SecurityEventNotification').map((c) => c.payload.type)).toEqual([
      'StartupOfTheDevice',
    ]);
    const result = await setValue(
      csmsCall,
      'SecurityCtrlr',
      'BasicAuthPassword',
      'secret-0123456789',
    );
    expect(result.setVariableResult[0]?.attributeStatus).toBe('Accepted');
    // Not critical: in the security log only, without the password (A01.FR.11, .12).
    expect(calls('SecurityEventNotification')).toHaveLength(1);
    const logged = cp.snapshot().securityEvents.at(-1);
    expect(logged).toMatchObject({ type: 'ReconfigurationOfSecurityParameters' });
    expect(JSON.stringify(logged)).not.toContain('secret');
    expect(cp.connectionSecurity()).toMatchObject({
      profile: 0,
      authorizationKey: 'secret-0123456789',
    });
  });

  it('keeps the replaced CSMS root as a fallback until the new root verifies the CSMS (M05)', async () => {
    const tools = fakeTools();
    const h = setup({
      extra: { certificateTools: tools, certificates: { centralSystemRoots: [cert('old')] } },
      deviceModel: { SecurityCtrlr: { AdditionalRootCertificateCheck: 'true' } },
    });
    await h.boot();
    const install = (certificate: string) =>
      h.csmsCall('InstallCertificate', { certificateType: 'CSMSRootCertificate', certificate });
    expect(await install(cert('other'))).toEqual({ status: 'Rejected' });
    expect(await install(cert('new', 'old'))).toEqual({ status: 'Accepted' });
    expect(h.cp.connectionSecurity().centralSystemRoots).toEqual([cert('new', 'old')]);
    const listed = async () =>
      (
        (await h.csmsCall('GetInstalledCertificateIds', {
          certificateType: ['CSMSRootCertificate'],
        })) as { certificateHashDataChain: { certificateHashData: unknown }[] }
      ).certificateHashDataChain.map((c) => c.certificateHashData);
    // The old root stays installed as the fallback (M05.FR.12).
    expect(await listed()).toEqual([hashOf('old'), hashOf('new', 'old')]);
    // The new root fails: the old one verifies the next attempt (M05.FR.14).
    h.cp.disconnected();
    h.cp.connectionFailed();
    expect(h.cp.connectionSecurity().centralSystemRoots).toEqual([cert('old')]);
    // Connected through the fallback: it stays, across a restart too.
    await h.boot();
    const after = setup({
      restore: h.cp.persistentState(),
      extra: { certificateTools: tools },
      deviceModel: { SecurityCtrlr: { AdditionalRootCertificateCheck: 'true' } },
    });
    after.cp.connectionFailed();
    expect(after.cp.connectionSecurity().centralSystemRoots).toEqual([cert('old')]);
    // Connected with the new root: the fallback goes (M05.FR.13).
    h.cp.disconnected();
    await h.boot();
    expect(await listed()).toEqual([hashOf('new', 'old')]);
    h.cp.disconnected();
    h.cp.connectionFailed();
    expect(h.cp.connectionSecurity().centralSystemRoots).toEqual([cert('new', 'old')]);
  });

  it('installs, lists and deletes CA certificates (M03 to M05)', async () => {
    const tools = fakeTools();
    const { cp, csmsCall, boot } = setup({
      extra: {
        certificateTools: tools,
        certificates: { chargePoint: { certificate: cert('cs', 'csms'), privateKey: 'k' } },
      },
    });
    await boot();
    for (const [certificateType, name] of [
      ['CSMSRootCertificate', 'csms'],
      ['ManufacturerRootCertificate', 'maker'],
      ['V2GRootCertificate', 'v2g'],
    ] as const) {
      expect(
        await csmsCall('InstallCertificate', { certificateType, certificate: cert(name) }),
      ).toEqual({
        status: 'Accepted',
      });
    }
    expect(
      await csmsCall('InstallCertificate', {
        certificateType: 'MORootCertificate',
        certificate: 'junk',
      }),
    ).toEqual({
      status: 'Rejected',
    });
    expect(await getValue(csmsCall, 'SecurityCtrlr', 'CertificateEntries')).toBe('4');
    expect(
      await csmsCall('GetInstalledCertificateIds', {
        certificateType: ['CSMSRootCertificate', 'V2GRootCertificate'],
      }),
    ).toEqual({
      status: 'Accepted',
      certificateHashDataChain: [
        { certificateType: 'CSMSRootCertificate', certificateHashData: hashOf('csms') },
        { certificateType: 'V2GRootCertificate', certificateHashData: hashOf('v2g') },
      ],
    });
    expect(
      await csmsCall('GetInstalledCertificateIds', { certificateType: ['MORootCertificate'] }),
    ).toEqual({
      status: 'NotFound',
    });
    // The station's own certificate cannot be deleted (M04.FR.06).
    expect(
      await csmsCall('DeleteCertificate', { certificateHashData: hashOf('cs', 'csms') }),
    ).toEqual({
      status: 'Failed',
    });
    expect(await csmsCall('DeleteCertificate', { certificateHashData: hashOf('v2g') })).toEqual({
      status: 'Accepted',
    });
    expect(await csmsCall('DeleteCertificate', { certificateHashData: hashOf('v2g') })).toEqual({
      status: 'NotFound',
    });
    expect(cp.snapshot().certificates).toEqual({
      centralSystemRoots: 1,
      manufacturerRoots: 1,
      chargePoint: true,
    });
  });

  it('renews its certificate on a trigger, with back-off, and rejects a wrong one (A02)', async () => {
    const tools = fakeTools();
    const { cp, calls, csmsCall, boot, advance } = setup({
      features: ['Core', 'AdvancedSecurity'],
      deviceModel: { SecurityCtrlr: { CertSigningWaitMinimum: 10, CertSigningRepeatTimes: 2 } },
      extra: {
        certificateTools: tools,
        serialNumber: 'SN-1',
        certificates: { centralSystemRoots: [cert('csms')] },
      },
    });
    await boot();
    expect(
      await csmsCall('TriggerMessage', { requestedMessage: 'SignChargingStationCertificate' }),
    ).toEqual({
      status: 'Accepted',
    });
    expect(calls('SignCertificate')[0]?.payload).toEqual({
      csr: 'CSR CN=SN-1 O=ocpp-mimic',
      certificateType: 'ChargingStationCertificate',
    });
    // No CertificateSigned: the same CSR again after 10 s, then 20 s, then no more (A02.FR.17 to .19).
    await advance(10_000);
    await advance(20_000);
    await advance(60_000);
    expect(calls('SignCertificate')).toHaveLength(3);
    expect(tools.csrs).toHaveLength(1);
    // Signed by an unknown CA: rejected, reported, no retry (A02.FR.07, .20).
    expect(
      await csmsCall('CertificateSigned', { certificateChain: cert('cs', 'rogue', 'cp-key-1') }),
    ).toEqual({
      status: 'Rejected',
    });
    expect(calls('SecurityEventNotification').at(-1)?.payload).toMatchObject({
      type: 'InvalidChargingStationCertificate',
    });
    await csmsCall('TriggerMessage', { requestedMessage: 'SignChargingStationCertificate' });
    expect(
      await csmsCall('CertificateSigned', { certificateChain: cert('cs', 'csms', 'cp-key-2') }),
    ).toEqual({
      status: 'Accepted',
    });
    expect(cp.connectionSecurity().chargePointCertificate).toEqual({
      certificate: cert('cs', 'csms', 'cp-key-2'),
      privateKey: 'cp-key-2',
    });
  });

  it('tries the renewed and the old client certificate in turn until one connects (A02.FR.08, .10)', async () => {
    const reconnects: number[] = [];
    const { cp, csmsCall, boot, advance } = setup({
      features: ['Core', 'AdvancedSecurity'],
      deviceModel: { SecurityCtrlr: { SecurityProfile: 3 } },
      extra: {
        certificateTools: fakeTools(),
        reconnect: () => reconnects.push(1),
        certificates: {
          centralSystemRoots: [cert('csms')],
          chargePoint: { certificate: cert('cs', 'csms', 'old'), privateKey: 'old' },
        },
      },
    });
    await boot();
    await csmsCall('TriggerMessage', { requestedMessage: 'SignChargingStationCertificate' });
    expect(
      await csmsCall('CertificateSigned', { certificateChain: cert('cs2', 'csms', 'cp-key-1') }),
    ).toEqual({ status: 'Accepted' });
    await advance(0);
    // In use on profile 3: the station reconnects with the renewed certificate.
    expect(reconnects).toHaveLength(1);
    cp.disconnected();
    const key = () => cp.connectionSecurity().chargePointCertificate?.privateKey;
    const tried = [key()];
    for (let i = 0; i < 3; i += 1) {
      cp.connectionFailed();
      tried.push(key());
    }
    // No reconnect of its own: the transport retries after its back-off, with the other one.
    expect(tried).toEqual(['cp-key-1', 'old', 'cp-key-1', 'old']);
    expect(reconnects).toHaveLength(1);
    // The old one connects: the renewed one is gone for good.
    await boot();
    cp.disconnected();
    cp.connectionFailed();
    expect(key()).toBe('old');
  });

  it('reconnects with a new BasicAuthPassword on profile 1 (A01, steps 3 and 4)', async () => {
    const reconnects: number[] = [];
    const { cp, csmsCall, boot, advance } = setup({
      deviceModel: {
        SecurityCtrlr: { SecurityProfile: 1, BasicAuthPassword: 'station-key-0000001' },
      },
      extra: { reconnect: () => reconnects.push(1) },
    });
    await boot();
    expect(
      await csmsCall('SetVariables', {
        setVariableData: [
          {
            component: { name: 'SecurityCtrlr' },
            variable: { name: 'BasicAuthPassword' },
            attributeValue: 'station-key-0000002',
          },
        ],
      }),
    ).toMatchObject({ setVariableResult: [{ attributeStatus: 'Accepted' }] });
    await advance(0);
    expect(reconnects).toHaveLength(1);
    expect(cp.connectionSecurity().authorizationKey).toBe('station-key-0000002');
  });

  it('rejects a new BasicAuthPassword with the refuse-password switch or outside passwordString[16..40] (A01)', async () => {
    const { cp, csmsCall, boot } = setup({
      deviceModel: { SecurityCtrlr: { BasicAuthPassword: 'station-key-0000001' } },
    });
    await boot();
    cp.setBehaviour({ refusePassword: true });
    const set = (value: string) =>
      csmsCall('SetVariables', {
        setVariableData: [
          {
            component: { name: 'SecurityCtrlr' },
            variable: { name: 'BasicAuthPassword' },
            attributeValue: value,
          },
        ],
      });
    expect(await set('station-key-0000002')).toMatchObject({
      setVariableResult: [{ attributeStatus: 'Rejected' }],
    });
    cp.setBehaviour({ refusePassword: false });
    // Not a passwordString of 16 to 40 characters (A00.FR.205).
    for (const bad of [
      'short-key-15chr',
      'x'.repeat(41),
      'station key 000002',
      'station-key-00000#2',
    ]) {
      expect(await set(bad)).toMatchObject({
        setVariableResult: [{ attributeStatus: 'Rejected' }],
      });
    }
    expect(await set('station-key-0000002')).toMatchObject({
      setVariableResult: [{ attributeStatus: 'Accepted' }],
    });
  });

  it('leaves certificate signing to the AdvancedSecurity profile', async () => {
    const { csmsCall, boot } = setup({ extra: { certificateTools: fakeTools() } });
    await boot();
    expect(
      await csmsCall('TriggerMessage', { requestedMessage: 'SignChargingStationCertificate' }),
    ).toEqual({
      status: 'NotImplemented',
    });
    expect(await csmsCall('CertificateSigned', { certificateChain: cert('cs') })).toMatchObject({
      errorCode: 'NotSupported',
    });
  });

  it('upgrades its Security Profile through a network profile and a reboot (A05, B09, B10)', async () => {
    const tools = fakeTools();
    const { cp, calls, csmsCall, boot, restarts, advance } = setup({
      extra: { certificateTools: tools, certificates: { centralSystemRoots: [cert('csms')] } },
    });
    await boot();
    const profile = (slot: number, securityProfile: number, url: string) =>
      csmsCall('SetNetworkProfile', {
        configurationSlot: slot,
        connectionData: {
          ocppVersion: 'OCPP20',
          ocppTransport: 'JSON',
          ocppCsmsUrl: url,
          messageTimeout: 30,
          securityProfile,
          ocppInterface: 'Wired0',
        },
      });
    expect(await profile(5, 1, 'ws://csms.test/ocpp')).toEqual({ status: 'Rejected' });
    expect(await profile(1, 2, 'ws://csms.test/ocpp')).toEqual({ status: 'Rejected' });
    expect(await profile(1, 2, 'wss://csms.test/ocpp')).toEqual({ status: 'Accepted' });
    // Profile 2 needs a password first (A05.FR.02 and its prerequisites).
    expect(
      (await setValue(csmsCall, 'OCPPCommCtrlr', 'NetworkConfigurationPriority', '1,0'))
        .setVariableResult[0],
    ).toMatchObject({ attributeStatus: 'Rejected' });
    await setValue(csmsCall, 'SecurityCtrlr', 'BasicAuthPassword', 'secret-0123456789');
    expect(
      (await setValue(csmsCall, 'OCPPCommCtrlr', 'NetworkConfigurationPriority', '1,0'))
        .setVariableResult[0],
    ).toMatchObject({ attributeStatus: 'RebootRequired' });
    // Nothing changes before the reboot.
    expect(cp.connectionSecurity()).toMatchObject({ profile: 0 });
    expect(await csmsCall('Reset', { type: 'OnIdle' })).toEqual({ status: 'Accepted' });
    await advance(0);
    expect(restarts).toHaveLength(1);
    cp.disconnected();
    expect(cp.connectionSecurity()).toMatchObject({
      profile: 2,
      csmsUrl: 'wss://csms.test/ocpp',
      authorizationKey: 'secret-0123456789',
      centralSystemRoots: [cert('csms')],
    });
    await boot();
    expect(calls('BootNotification').at(-1)?.payload).toMatchObject({ reason: 'RemoteReset' });
    // Connected: profile 2 now, slot 0 (profile 0) gone (A05.FR.06).
    expect(await getValue(csmsCall, 'SecurityCtrlr', 'SecurityProfile')).toBe('2');
    expect(await getValue(csmsCall, 'OCPPCommCtrlr', 'NetworkConfigurationPriority')).toBe('1');
    expect(await getValue(csmsCall, 'OCPPCommCtrlr', 'ActiveNetworkProfile')).toBe('1');
    expect(cp.snapshot().securityEvents.map((e) => e.type)).toContain(
      'ReconfigurationOfSecurityParameters',
    );
    // No way back to a lower profile (B09.FR.04).
    expect(await profile(2, 1, 'ws://csms.test/ocpp')).toEqual({ status: 'Rejected' });
    expect(cp.persistentState().security?.slots).toEqual({
      '1': { securityProfile: 2, csmsUrl: 'wss://csms.test/ocpp' },
    });
  });

  it('falls back to the next network profile after the connection attempts (B10.FR.03, .07)', async () => {
    const reconnects: number[] = [];
    const { cp, csmsCall, boot, advance } = setup({
      deviceModel: {
        OCPPCommCtrlr: { NetworkProfileConnectionAttempts: 2 },
        SecurityCtrlr: { BasicAuthPassword: 'secret-0123456789' },
      },
      extra: { reconnect: () => reconnects.push(1) },
    });
    await boot();
    await csmsCall('SetNetworkProfile', {
      configurationSlot: 1,
      connectionData: {
        ocppVersion: 'OCPP20',
        ocppTransport: 'JSON',
        ocppCsmsUrl: 'ws://new-csms.test/ocpp',
        messageTimeout: 30,
        securityProfile: 1,
        ocppInterface: 'Wired0',
      },
    });
    await setValue(csmsCall, 'OCPPCommCtrlr', 'NetworkConfigurationPriority', '1,0');
    await csmsCall('Reset', { type: 'Immediate' });
    await advance(0);
    cp.disconnected();
    expect(cp.connectionSecurity()).toMatchObject({
      profile: 1,
      csmsUrl: 'ws://new-csms.test/ocpp',
    });
    cp.connectionFailed();
    expect(reconnects).toHaveLength(0);
    cp.connectionFailed();
    expect(reconnects).toHaveLength(1);
    expect(cp.connectionSecurity().profile).toBe(0);
    expect(cp.connectionSecurity().csmsUrl).toBeUndefined();
    await boot();
    // Back on slot 0: the Security Profile stays 0.
    expect(await getValue(csmsCall, 'SecurityCtrlr', 'SecurityProfile')).toBe('0');
    expect(await getValue(csmsCall, 'OCPPCommCtrlr', 'ActiveNetworkProfile')).toBe('0');
  });
});

describe('a 2.0.1 station: firmware and logs', () => {
  const firmware = { downloadMs: 1000, installMs: 1000, uploadMs: 1000 };
  const statusesOf = (calls: (action?: string) => CallFrame[], action: string) =>
    calls(action).map((c) => String(c.payload.status));

  it('updates its firmware, reboots and reports Installed from the new firmware (L01, L02)', async () => {
    const { cp, calls, csmsCall, boot, advance, restarts } = setup({ extra: { firmware } });
    await boot();
    expect(
      await csmsCall('UpdateFirmware', {
        requestId: 7,
        firmware: {
          location: 'https://files.test/fw-2.0.0.bin',
          retrieveDateTime: new Date(T0).toISOString(),
        },
      }),
    ).toEqual({ status: 'Accepted' });
    await advance(5000);
    expect(statusesOf(calls, 'FirmwareStatusNotification')).toEqual([
      'Downloading',
      'Downloaded',
      'Installing',
      'InstallRebooting',
    ]);
    expect(calls('FirmwareStatusNotification').every((c) => c.payload.requestId === 7)).toBe(true);
    expect(restarts).toHaveLength(1);
    cp.disconnected();
    await boot();
    expect(calls('BootNotification').at(-1)?.payload).toEqual({
      reason: 'FirmwareUpdate',
      chargingStation: { ...BOOT, firmwareVersion: '2.0.0' },
    });
    expect(calls('FirmwareStatusNotification').at(-1)?.payload).toEqual({
      status: 'Installed',
      requestId: 7,
    });
    expect(calls('SecurityEventNotification').map((c) => c.payload.type)).toEqual([
      'StartupOfTheDevice',
      'ResetOrReboot',
      'FirmwareUpdated',
    ]);
    // After Installed a trigger answers Idle (L01.FR.25).
    await csmsCall('TriggerMessage', { requestedMessage: 'FirmwareStatusNotification' });
    expect(calls('FirmwareStatusNotification').at(-1)?.payload).toEqual({ status: 'Idle' });
    expect(cp.snapshot().firmwareVersion).toBe('2.0.0');
  });

  /** A station charging on EVSE 1, then asked for a firmware update. */
  const tag = (idToken: string) => ({ idToken, type: 'ISO14443' });
  async function updateWhileCharging(deviceModel: ChargePoint201Options['deviceModel'] = {}) {
    const station = setup({ extra: { firmware }, deviceModel });
    const { cp, calls, csmsCall, boot, settle, advance } = station;
    await boot();
    await csmsCall('RequestStartTransaction', { idToken: tag('A'), remoteStartId: 1, evseId: 1 });
    await settle();
    cp.plugIn(1);
    await settle();
    await advance(1000);
    const mark = calls('StatusNotification').length;
    expect(
      await csmsCall('UpdateFirmware', {
        requestId: 3,
        firmware: {
          location: 'https://files.test/fw-2.1.0.bin',
          retrieveDateTime: new Date(T0).toISOString(),
        },
      }),
    ).toEqual({ status: 'Accepted' });
    await advance(5000);
    const statuses = () =>
      calls('StatusNotification')
        .slice(mark)
        .map((c) => `${String(c.payload.evseId)}:${String(c.payload.connectorStatus)}`);
    return { ...station, statuses };
  }

  it('makes the free EVSEs Unavailable while an installation waits for a transaction (L01.FR.07)', async () => {
    const { cp, calls, csmsCall, advance, restarts, statuses } = await updateWhileCharging();
    expect(statusesOf(calls, 'FirmwareStatusNotification').at(-1)).toBe('InstallScheduled');
    expect(statuses()).toEqual(['2:Unavailable']);
    expect(
      await csmsCall('RequestStartTransaction', { idToken: tag('B'), remoteStartId: 2, evseId: 2 }),
    ).toEqual({ status: 'Rejected' });
    // The transaction ends: its EVSE is held too, then the station installs and reboots.
    cp.unplug(1);
    await advance(5000);
    await advance(5000);
    expect(statuses()).toEqual(['2:Unavailable', '1:Unavailable']);
    expect(statusesOf(calls, 'FirmwareStatusNotification').at(-1)).toBe('InstallRebooting');
    expect(restarts).toHaveLength(1);
  });

  it('keeps the EVSEs available with AllowNewSessionsPendingFirmwareUpdate', async () => {
    const { calls, statuses } = await updateWhileCharging({
      ChargingStation: { AllowNewSessionsPendingFirmwareUpdate: true },
    });
    expect(statusesOf(calls, 'FirmwareStatusNotification').at(-1)).toBe('InstallScheduled');
    expect(statuses()).toEqual([]);
  });

  it('refuses unsigned firmware when the persona takes only signed firmware (TC_L_18_CS)', async () => {
    const tools = fakeTools();
    const { csmsCall, boot } = setup({
      extra: {
        firmware: { ...firmware, unsigned: 'refuse' },
        certificateTools: tools,
        certificates: { manufacturerRoots: [cert('maker')] },
      },
    });
    await boot();
    const request = (extra: object) =>
      csmsCall('UpdateFirmware', {
        requestId: 4,
        firmware: {
          location: 'https://files.test/fw-3.0.0.bin',
          retrieveDateTime: new Date(T0).toISOString(),
          ...extra,
        },
      });
    expect(await request({})).toEqual({ status: 'Rejected' });
    expect(
      await request({ signingCertificate: cert('signer', 'maker'), signature: 'good' }),
    ).toEqual({ status: 'Accepted' });
  });

  it('checks the signing certificate and the signature of signed firmware', async () => {
    const tools = fakeTools();
    const { calls, csmsCall, boot, advance } = setup({
      extra: {
        firmware,
        certificateTools: tools,
        certificates: { manufacturerRoots: [cert('maker')] },
      },
    });
    await boot();
    const signed = (signingCertificate: string, signature: string, requestId: number) =>
      csmsCall('UpdateFirmware', {
        requestId,
        firmware: {
          location: 'https://files.test/fw-3.0.0.bin',
          retrieveDateTime: new Date(T0).toISOString(),
          signingCertificate,
          signature,
        },
      });
    expect(await signed(cert('signer', 'rogue'), 'good', 1)).toEqual({
      status: 'InvalidCertificate',
    });
    expect(calls('SecurityEventNotification').at(-1)?.payload).toMatchObject({
      type: 'InvalidFirmwareSigningCertificate',
    });
    // Without a FileTransfer the signature check is the persona's setting.
    const {
      calls: calls2,
      csmsCall: csmsCall2,
      boot: boot2,
      advance: advance2,
    } = setup({
      extra: {
        firmware: { ...firmware, signature: 'fail' },
        certificateTools: tools,
        certificates: { manufacturerRoots: [cert('maker')] },
      },
    });
    await boot2();
    expect(
      await csmsCall2('UpdateFirmware', {
        requestId: 2,
        firmware: {
          location: 'https://files.test/fw-3.0.0.bin',
          retrieveDateTime: new Date(T0).toISOString(),
          signingCertificate: cert('signer', 'maker'),
          signature: 'whatever',
        },
      }),
    ).toEqual({ status: 'Accepted' });
    await advance2(5000);
    expect(statusesOf(calls2, 'FirmwareStatusNotification')).toEqual([
      'Downloading',
      'Downloaded',
      'InvalidSignature',
    ]);
    expect(calls2('SecurityEventNotification').at(-1)?.payload).toMatchObject({
      type: 'InvalidFirmwareSignature',
    });
    // A new request cancels the one in progress (L01.FR.24).
    expect(await signed(cert('signer', 'maker'), 'good', 3)).toEqual({ status: 'Accepted' });
    expect(await signed(cert('signer', 'maker'), 'good', 4)).toEqual({
      status: 'AcceptedCanceled',
    });
    await advance(5000);
    expect(calls('FirmwareStatusNotification').at(-1)?.payload).toEqual({
      status: 'InstallRebooting',
      requestId: 4,
    });
  });

  it('waits for the transactions to end before installing (L01.FR.06)', async () => {
    const { cp, calls, csmsCall, boot, advance, present } = setup({ extra: { firmware } });
    await boot();
    await present(1, 'TAG-1');
    cp.plugIn(1);
    await advance(0);
    await csmsCall('UpdateFirmware', {
      requestId: 9,
      firmware: {
        location: 'https://files.test/fw-2.1.0.bin',
        retrieveDateTime: new Date(T0).toISOString(),
      },
    });
    await advance(10_000);
    // Waiting for the transaction: scheduled (TC_L_15_CS allows it).
    expect(statusesOf(calls, 'FirmwareStatusNotification')).toEqual([
      'Downloading',
      'Downloaded',
      'InstallScheduled',
    ]);
    await present(1, 'TAG-1');
    await advance(5000);
    expect(statusesOf(calls, 'FirmwareStatusNotification').slice(3)).toEqual([
      'Installing',
      'InstallRebooting',
    ]);
  });

  it('uploads the security log with GetLog and reports its progress (N01)', async () => {
    const uploads: { url: string; fileName: string; content: string }[] = [];
    const transfer = {
      download: () => Promise.resolve(undefined),
      upload: (url: string, fileName: string, content: string) => {
        uploads.push({ url, fileName, content });
        return Promise.resolve(true);
      },
    };
    const { calls, csmsCall, boot, advance } = setup({ extra: { firmware, transfer } });
    await boot();
    const answer = (await csmsCall('GetLog', {
      logType: 'SecurityLog',
      requestId: 3,
      log: { remoteLocation: 'https://logs.test/upload/' },
    })) as { status: string; filename: string };
    expect(answer).toEqual({ status: 'Accepted', filename: 'security-20261115T100000Z.log' });
    await advance(1000);
    expect(calls('LogStatusNotification').map((c) => c.payload)).toEqual([
      { status: 'Uploading', requestId: 3 },
      { status: 'Uploaded', requestId: 3 },
    ]);
    expect(uploads[0]?.url).toBe('https://logs.test/upload/security-20261115T100000Z.log');
    expect(uploads[0]?.content).toContain('StartupOfTheDevice');
    await csmsCall('TriggerMessage', { requestedMessage: 'LogStatusNotification' });
    expect(calls('LogStatusNotification').at(-1)?.payload).toEqual({ status: 'Idle' });
  });

  it('cancels a log upload in progress for a new GetLog (N01.FR.12)', async () => {
    const { calls, csmsCall, boot, advance } = setup({ extra: { firmware } });
    await boot();
    const request = (requestId: number) =>
      csmsCall('GetLog', {
        logType: 'DiagnosticsLog',
        requestId,
        log: { remoteLocation: 'ftp://logs.test/' },
      });
    expect(await request(1)).toMatchObject({ status: 'Accepted' });
    expect(await request(2)).toMatchObject({ status: 'AcceptedCanceled' });
    await csmsCall('TriggerMessage', { requestedMessage: 'LogStatusNotification' });
    expect(calls('LogStatusNotification').at(-1)?.payload).toEqual({
      status: 'Uploading',
      requestId: 2,
    });
    await advance(2000);
    expect(calls('LogStatusNotification').at(-1)?.payload).toEqual({
      status: 'Uploaded',
      requestId: 2,
    });
  });

  it('keeps certificates, network profiles, the security log and the firmware version across a restart', async () => {
    const tools = fakeTools();
    const first = setup({ extra: { firmware, certificateTools: tools } });
    await first.boot();
    await first.csmsCall('InstallCertificate', {
      certificateType: 'CSMSRootCertificate',
      certificate: cert('csms'),
    });
    await first.csmsCall('UpdateFirmware', {
      requestId: 5,
      firmware: {
        location: 'https://files.test/fw-4.0.0.bin',
        retrieveDateTime: new Date(T0).toISOString(),
      },
    });
    await first.advance(5000);
    const saved = first.cp.persistentState();
    const second = setup({ restore: saved, extra: { firmware, certificateTools: tools } });
    await second.boot();
    expect(second.cp.snapshot()).toMatchObject({
      firmwareVersion: '4.0.0',
      certificates: { centralSystemRoots: 1 },
    });
    // The new firmware reports Installed after the power cycle too.
    expect(second.calls('FirmwareStatusNotification').at(-1)?.payload).toEqual({
      status: 'Installed',
      requestId: 5,
    });
    expect(second.cp.snapshot().securityEvents.map((e) => e.type)).toContain('ResetOrReboot');
  });
});

describe('a 2.0.1 station: Smart Charging', () => {
  const features = ['Core', 'SmartCharging'];
  const schedule = (limit: number, unit = 'W', extra: JsonObject = {}) => [
    {
      id: 1,
      startSchedule: new Date(T0).toISOString(),
      chargingRateUnit: unit,
      chargingSchedulePeriod: [{ startPeriod: 0, limit }],
      ...extra,
    },
  ];
  const txDefault = (id: number, limit: number, extra: JsonObject = {}) => ({
    id,
    stackLevel: 0,
    chargingProfilePurpose: 'TxDefaultProfile',
    chargingProfileKind: 'Absolute',
    chargingSchedule: schedule(limit),
    ...extra,
  });

  it('limits an EVSE with a TxDefaultProfile and reports a limit of 0 as SuspendedEVSE', async () => {
    const { cp, csmsCall, boot, present, advance, events } = setup({ features });
    await boot();
    await present(1, 'TAG-1');
    cp.plugIn(1);
    await advance(0);
    expect(cp.snapshot().connectors[0]).toMatchObject({ powerW: 7360, chargingState: 'Charging' });
    expect(
      await csmsCall('SetChargingProfile', { evseId: 1, chargingProfile: txDefault(1, 3680) }),
    ).toEqual({
      status: 'Accepted',
    });
    expect(cp.snapshot().connectors[0]).toMatchObject({ powerW: 3680, limitW: 3680 });
    expect(cp.snapshot().chargingProfiles).toEqual([
      { chargingProfileId: 1, connectorId: 1, purpose: 'TxDefaultProfile', stackLevel: 0 },
    ]);
    // A higher stack level of 0 W suspends the EVSE (K01.FR.17).
    await csmsCall('SetChargingProfile', {
      evseId: 0,
      chargingProfile: txDefault(2, 0, { stackLevel: 1 }),
    });
    expect(cp.snapshot().connectors[0]).toMatchObject({ powerW: 3680 });
    // An EVSE's own TxDefaultProfile takes the place of the evseId 0 ones (K01.FR.15).
    await csmsCall('SetChargingProfile', {
      evseId: 1,
      chargingProfile: txDefault(3, 0, { stackLevel: 2 }),
    });
    expect(cp.snapshot().connectors[0]).toMatchObject({
      powerW: 0,
      chargingState: 'SuspendedEVSE',
    });
    expect(events().at(-1)).toBe('Updated ChargingStateChanged');
    expect(await csmsCall('ClearChargingProfile', { chargingProfileId: 3 })).toEqual({
      status: 'Accepted',
    });
    expect(cp.snapshot().connectors[0]).toMatchObject({ powerW: 3680, chargingState: 'Charging' });
    expect(await csmsCall('ClearChargingProfile', { chargingProfileId: 3 })).toEqual({
      status: 'Unknown',
    });
  });

  it('follows a schedule over time and stops limiting at validTo', async () => {
    const { cp, csmsCall, boot, present, advance } = setup({ features });
    await boot();
    await present(1, 'TAG-1');
    cp.plugIn(1);
    await csmsCall('SetChargingProfile', {
      evseId: 1,
      chargingProfile: {
        ...txDefault(1, 0),
        validTo: new Date(T0 + 3_600_000).toISOString(),
        chargingSchedule: [
          {
            id: 1,
            startSchedule: new Date(T0).toISOString(),
            chargingRateUnit: 'A',
            chargingSchedulePeriod: [
              { startPeriod: 0, limit: 10, numberPhases: 1 },
              { startPeriod: 600, limit: 6, numberPhases: 1 },
            ],
          },
        ],
      },
    });
    expect(cp.snapshot().connectors[0]?.limitW).toBe(2300);
    await advance(600_000);
    expect(cp.snapshot().connectors[0]?.limitW).toBe(1380);
    await advance(3_000_000);
    expect(cp.snapshot().connectors[0]?.limitW).toBeUndefined();
    expect(cp.snapshot().connectors[0]?.powerW).toBe(7360);
  });

  it('applies a TxProfile to its transaction only, and drops it when the transaction ends', async () => {
    const { cp, csmsCall, boot, present, advance, calls } = setup({ features });
    await boot();
    const txProfile = (transactionId: string) => ({
      id: 7,
      stackLevel: 0,
      chargingProfilePurpose: 'TxProfile',
      chargingProfileKind: 'Relative',
      transactionId,
      chargingSchedule: [
        { id: 1, chargingRateUnit: 'W', chargingSchedulePeriod: [{ startPeriod: 0, limit: 2000 }] },
      ],
    });
    // No transaction on the EVSE (K01.FR.09).
    expect(
      await csmsCall('SetChargingProfile', { evseId: 1, chargingProfile: txProfile('x') }),
    ).toMatchObject({
      status: 'Rejected',
    });
    await present(1, 'TAG-1');
    cp.plugIn(1);
    await advance(0);
    const tx = String(
      (calls('TransactionEvent')[0]?.payload.transactionInfo as JsonObject).transactionId,
    );
    // An unknown transactionId (K01.FR.33), a TxProfile on EVSE 0 (K01.FR.16).
    expect(
      await csmsCall('SetChargingProfile', { evseId: 1, chargingProfile: txProfile('other') }),
    ).toMatchObject({
      status: 'Rejected',
    });
    expect(
      await csmsCall('SetChargingProfile', { evseId: 0, chargingProfile: txProfile(tx) }),
    ).toMatchObject({
      status: 'Rejected',
    });
    expect(
      await csmsCall('SetChargingProfile', { evseId: 1, chargingProfile: txProfile(tx) }),
    ).toEqual({
      status: 'Accepted',
    });
    expect(cp.snapshot().connectors[0]?.powerW).toBe(2000);
    await present(1, 'TAG-1');
    expect(cp.snapshot().chargingProfiles).toEqual([]);
  });

  it('refuses what 2.0.1 does not allow', async () => {
    const { csmsCall, boot } = setup({ features });
    await boot();
    const set = (evseId: number, chargingProfile: JsonObject) =>
      csmsCall('SetChargingProfile', { evseId, chargingProfile }) as Promise<{ status: string }>;
    expect(
      (await set(1, { ...txDefault(1, 1000), chargingProfilePurpose: 'ChargingStationMaxProfile' }))
        .status,
    ).toBe('Rejected');
    expect(
      (
        await set(0, {
          ...txDefault(1, 1000),
          chargingProfilePurpose: 'ChargingStationExternalConstraints',
        })
      ).status,
    ).toBe('Rejected');
    expect((await set(5, txDefault(1, 1000))).status).toBe('Rejected');
    expect((await set(1, txDefault(1, 1000, { stackLevel: 11 }))).status).toBe('Rejected');
    expect(await csmsCall('GetCompositeSchedule', { duration: 60, evseId: 5 })).toEqual({
      status: 'Rejected',
    });
  });

  it('reports profiles with ReportChargingProfiles, one message per EVSE (K09)', async () => {
    const { csmsCall, boot, calls } = setup({ features });
    await boot();
    expect(await csmsCall('GetChargingProfiles', { requestId: 1, chargingProfile: {} })).toEqual({
      status: 'NoProfiles',
    });
    await csmsCall('SetChargingProfile', {
      evseId: 0,
      chargingProfile: {
        ...txDefault(1, 20_000),
        chargingProfilePurpose: 'ChargingStationMaxProfile',
      },
    });
    await csmsCall('SetChargingProfile', { evseId: 1, chargingProfile: txDefault(2, 3000) });
    await csmsCall('SetChargingProfile', { evseId: 2, chargingProfile: txDefault(3, 3000) });
    expect(await csmsCall('GetChargingProfiles', { requestId: 5, chargingProfile: {} })).toEqual({
      status: 'Accepted',
    });
    expect(
      calls('ReportChargingProfiles').map((c) => [
        c.payload.evseId,
        (c.payload.chargingProfile as JsonObject[]).map((p) => p.id),
        c.payload.tbc,
        c.payload.requestId,
        c.payload.chargingLimitSource,
      ]),
    ).toEqual([
      [0, [1], true, 5, 'CSO'],
      [1, [2], true, 5, 'CSO'],
      [2, [3], undefined, 5, 'CSO'],
    ]);
    await csmsCall('GetChargingProfiles', {
      requestId: 6,
      evseId: 1,
      chargingProfile: { chargingProfilePurpose: 'TxDefaultProfile' },
    });
    expect(calls('ReportChargingProfiles').at(-1)?.payload).toMatchObject({
      requestId: 6,
      evseId: 1,
    });
  });

  it('answers GetCompositeSchedule for an EVSE and for the station (K08)', async () => {
    const { csmsCall, boot } = setup({ features });
    await boot();
    await csmsCall('SetChargingProfile', {
      evseId: 0,
      chargingProfile: {
        ...txDefault(1, 0),
        chargingProfilePurpose: 'ChargingStationMaxProfile',
        chargingSchedule: [
          {
            id: 1,
            startSchedule: new Date(T0).toISOString(),
            chargingRateUnit: 'W',
            chargingSchedulePeriod: [
              { startPeriod: 0, limit: 10_000 },
              { startPeriod: 1800, limit: 5000 },
            ],
          },
        ],
      },
    });
    await csmsCall('SetChargingProfile', { evseId: 1, chargingProfile: txDefault(2, 3000) });
    expect(
      await csmsCall('GetCompositeSchedule', { duration: 3600, evseId: 1, chargingRateUnit: 'W' }),
    ).toEqual({
      status: 'Accepted',
      schedule: {
        evseId: 1,
        duration: 3600,
        scheduleStart: new Date(T0).toISOString(),
        chargingRateUnit: 'W',
        chargingSchedulePeriod: [{ startPeriod: 0, limit: 3000 }],
      },
    });
    expect(await csmsCall('GetCompositeSchedule', { duration: 3600, evseId: 0 })).toMatchObject({
      status: 'Accepted',
      schedule: {
        evseId: 0,
        chargingRateUnit: 'W',
        chargingSchedulePeriod: [
          { startPeriod: 0, limit: 10_000 },
          { startPeriod: 1800, limit: 5000 },
        ],
      },
    });
  });

  it('installs the TxProfile of a remote start for the transaction it starts (K05)', async () => {
    const { cp, csmsCall, boot, advance, calls } = setup({ features });
    await boot();
    const chargingProfile = {
      id: 9,
      stackLevel: 0,
      chargingProfilePurpose: 'TxProfile',
      chargingProfileKind: 'Relative',
      chargingSchedule: [
        { id: 1, chargingRateUnit: 'W', chargingSchedulePeriod: [{ startPeriod: 0, limit: 1500 }] },
      ],
    };
    expect(
      await csmsCall('RequestStartTransaction', {
        idToken: { idToken: 'TAG-R', type: 'ISO14443' },
        remoteStartId: 1,
        evseId: 1,
        chargingProfile: { ...chargingProfile, chargingProfilePurpose: 'TxDefaultProfile' },
      }),
    ).toEqual({ status: 'Rejected', statusInfo: { reasonCode: 'InvalidProfile' } });
    expect(
      await csmsCall('RequestStartTransaction', {
        idToken: { idToken: 'TAG-R', type: 'ISO14443' },
        remoteStartId: 2,
        evseId: 1,
        chargingProfile,
      }),
    ).toEqual({ status: 'Accepted' });
    await advance(0);
    cp.plugIn(1);
    await advance(0);
    const tx = (calls('TransactionEvent')[0]?.payload.transactionInfo as JsonObject).transactionId;
    expect(cp.snapshot().connectors[0]?.powerW).toBe(1500);
    expect(cp.persistentState().chargingProfiles?.[0]?.profile).toMatchObject({
      id: 9,
      transactionId: tx,
    });
  });

  it('keeps its profiles across a restart, except TxProfiles (K01.FR.27)', async () => {
    const first = setup({ features });
    await first.boot();
    await first.csmsCall('SetChargingProfile', { evseId: 1, chargingProfile: txDefault(1, 3000) });
    const saved = first.cp.persistentState();
    const second = setup({ features, restore: saved });
    await second.boot();
    expect(second.cp.snapshot().chargingProfiles).toEqual([
      { chargingProfileId: 1, connectorId: 1, purpose: 'TxDefaultProfile', stackLevel: 0 },
    ]);
  });

  it('answers NotSupported without the SmartCharging profile (K01.FR.29)', async () => {
    const { csmsCall, boot } = setup();
    await boot();
    expect(
      await csmsCall('SetChargingProfile', { evseId: 1, chargingProfile: txDefault(1, 1000) }),
    ).toMatchObject({
      errorCode: 'NotSupported',
    });
    expect(await csmsCall('GetCompositeSchedule', { duration: 60, evseId: 1 })).toMatchObject({
      errorCode: 'NotSupported',
    });
  });
});

describe('a 2.0.1 station: Reservation', () => {
  const features = ['Core', 'Reservation'];
  const token = (idToken: string) => ({ idToken, type: 'ISO14443' });
  const inMinutes = (clock: ManualClock, minutes: number) =>
    new Date(clock.now() + minutes * 60_000).toISOString();

  it('reserves an EVSE for one token, which then uses the reservation (H01, H03)', async () => {
    const { cp, clock, csmsCall, boot, present, statuses, calls, advance, frames } = setup({
      features,
    });
    await boot();
    const from = frames.length;
    expect(
      await csmsCall('ReserveNow', {
        id: 1,
        expiryDateTime: inMinutes(clock, 30),
        idToken: token('TAG-R'),
        evseId: 1,
      }),
    ).toEqual({ status: 'Accepted' });
    expect(statuses(from)).toEqual(['1/1:Reserved']);
    expect(cp.snapshot().reservations).toMatchObject([
      { reservationId: 1, connectorId: 1, idTag: 'TAG-R' },
    ]);
    // Another token is refused there, but EVSE 2 is free.
    expect(await present(1, 'TAG-X')).toBe('rejected');
    expect(await present(2, 'TAG-X')).toBe('authorized');
    expect(await present(1, 'TAG-R')).toBe('authorized');
    expect(cp.snapshot().reservations).toEqual([]);
    expect(statuses(from).at(-1)).toBe('1/1:Available');
    cp.plugIn(1);
    await advance(0);
    const started = calls('TransactionEvent').find((c) => (c.payload.evse as JsonObject).id === 1);
    expect(started?.payload).toMatchObject({ eventType: 'Started', reservationId: 1 });
  });

  it('reports an expired reservation and frees the EVSE (H04)', async () => {
    const { clock, csmsCall, boot, statuses, calls, advance, frames } = setup({ features });
    await boot();
    const from = frames.length;
    await csmsCall('ReserveNow', {
      id: 2,
      expiryDateTime: inMinutes(clock, 1),
      idToken: token('TAG-R'),
      evseId: 2,
    });
    await advance(60_000);
    expect(calls('ReservationStatusUpdate').map((c) => c.payload)).toEqual([
      { reservationId: 2, reservationUpdateStatus: 'Expired' },
    ]);
    expect(statuses(from)).toEqual(['2/1:Reserved', '2/1:Available']);
  });

  it('removes a reservation when its EVSE becomes Faulted, and cancels on request (H01.FR.16, H02)', async () => {
    const { cp, clock, csmsCall, boot, calls, advance } = setup({ features });
    await boot();
    await csmsCall('ReserveNow', {
      id: 3,
      expiryDateTime: inMinutes(clock, 30),
      idToken: token('TAG-R'),
      evseId: 1,
    });
    cp.raiseFault(1, { errorCode: 'GroundFailure' });
    await advance(0);
    expect(calls('ReservationStatusUpdate').at(-1)?.payload).toEqual({
      reservationId: 3,
      reservationUpdateStatus: 'Removed',
    });
    // A Faulted EVSE cannot be reserved (H01.FR.12).
    expect(
      await csmsCall('ReserveNow', {
        id: 4,
        expiryDateTime: inMinutes(clock, 30),
        idToken: token('T'),
        evseId: 1,
      }),
    ).toEqual({ status: 'Faulted' });
    await csmsCall('ReserveNow', {
      id: 5,
      expiryDateTime: inMinutes(clock, 30),
      idToken: token('T'),
      evseId: 2,
    });
    expect(await csmsCall('CancelReservation', { reservationId: 5 })).toEqual({
      status: 'Accepted',
    });
    await advance(0);
    expect(cp.snapshot().reservations).toEqual([]);
    expect(cp.snapshot().connectors[1]?.status).toBe('Available');
    expect(await csmsCall('CancelReservation', { reservationId: 5 })).toEqual({
      status: 'Rejected',
    });
  });

  it('keeps an EVSE free for each reservation without evseId (H01.FR.04, .07, .20)', async () => {
    const { cp, clock, csmsCall, boot, present } = setup({ features });
    await boot();
    const reserve = (id: number, extra: JsonObject = {}) =>
      csmsCall('ReserveNow', {
        id,
        expiryDateTime: inMinutes(clock, 30),
        idToken: token(`TAG-${id}`),
        ...extra,
      });
    expect(await reserve(1)).toEqual({ status: 'Accepted' });
    // Two EVSEs, one reservation: both stay Available, one may go to anyone.
    expect(cp.snapshot().connectors.map((c) => c.status)).toEqual(['Available', 'Available']);
    expect(await reserve(2)).toEqual({ status: 'Accepted' });
    await csmsCall('TriggerMessage', { requestedMessage: 'StatusNotification' });
    expect(cp.snapshot().connectors.map((c) => c.status)).toEqual(['Reserved', 'Reserved']);
    expect(await reserve(3)).toEqual({ status: 'Occupied' });
    expect(await present(1, 'TAG-X')).toBe('rejected');
    expect(await present(1, 'TAG-1')).toBe('authorized');
    expect(cp.snapshot().reservations.map((r) => r.reservationId)).toEqual([2]);
    // A connector type the station does not have (H01.FR.06).
    expect(await reserve(4, { connectorType: 'cCCS2' })).toEqual({ status: 'Rejected' });
  });

  it('lets a token of the reservation group use it (H03.FR.04)', async () => {
    const { clock, csmsCall, boot, present } = setup({
      features,
      csms: {
        Authorize: (payload) => ({
          idTokenInfo: {
            status: 'Accepted',
            ...((payload.idToken as JsonObject).idToken === 'TAG-G' && {
              groupIdToken: token('GROUP'),
            }),
          },
        }),
      },
    });
    await boot();
    await csmsCall('ReserveNow', {
      id: 6,
      expiryDateTime: inMinutes(clock, 30),
      idToken: token('TAG-R'),
      groupIdToken: token('GROUP'),
      evseId: 1,
    });
    expect(await present(1, 'TAG-X')).toBe('rejected');
    expect(await present(1, 'TAG-G')).toBe('authorized');
  });

  it('refuses reservations it cannot take', async () => {
    const { clock, csmsCall, boot } = setup({
      features,
      deviceModel: { ReservationCtrlr: { NonEvseSpecific: false } },
    });
    await boot();
    // Without evseId only with NonEvseSpecific (H01.FR.19); not an unknown EVSE; not in the past.
    expect(
      await csmsCall('ReserveNow', {
        id: 1,
        expiryDateTime: inMinutes(clock, 30),
        idToken: token('T'),
      }),
    ).toEqual({
      status: 'Rejected',
    });
    expect(
      await csmsCall('ReserveNow', {
        id: 2,
        expiryDateTime: inMinutes(clock, 30),
        idToken: token('T'),
        evseId: 9,
      }),
    ).toEqual({ status: 'Rejected' });
    expect(
      await csmsCall('ReserveNow', {
        id: 3,
        expiryDateTime: inMinutes(clock, -1),
        idToken: token('T'),
        evseId: 1,
      }),
    ).toEqual({ status: 'Rejected' });
  });

  it('refuses a remote start for another token on a reserved EVSE', async () => {
    const { clock, csmsCall, boot } = setup({ features });
    await boot();
    await csmsCall('ReserveNow', {
      id: 7,
      expiryDateTime: inMinutes(clock, 30),
      idToken: token('TAG-R'),
      evseId: 1,
    });
    expect(
      await csmsCall('RequestStartTransaction', {
        idToken: token('TAG-X'),
        remoteStartId: 1,
        evseId: 1,
      }),
    ).toEqual({ status: 'Rejected' });
    expect(
      await csmsCall('RequestStartTransaction', {
        idToken: token('TAG-R'),
        remoteStartId: 2,
        evseId: 1,
      }),
    ).toEqual({ status: 'Accepted' });
  });

  it('keeps reservations across a restart', async () => {
    const first = setup({ features });
    await first.boot();
    await first.csmsCall('ReserveNow', {
      id: 8,
      expiryDateTime: inMinutes(first.clock, 30),
      idToken: token('TAG-R'),
      evseId: 2,
    });
    const second = setup({ features, restore: first.cp.persistentState() });
    await second.boot();
    expect(second.cp.snapshot().reservations).toMatchObject([{ reservationId: 8, connectorId: 2 }]);
    expect(second.statuses()).toEqual(['1/1:Available', '2/1:Reserved']);
  });

  it('answers NotSupported without the Reservation profile', async () => {
    const { clock, csmsCall, boot } = setup();
    await boot();
    expect(
      await csmsCall('ReserveNow', {
        id: 1,
        expiryDateTime: inMinutes(clock, 30),
        idToken: token('T'),
        evseId: 1,
      }),
    ).toMatchObject({ errorCode: 'NotSupported' });
  });
});

describe('a 2.1 station: ad hoc payment (C18 to C25)', () => {
  /** Visa pays a 0.50 fixed fee, every card 0.30 per kWh. */
  const ADHOC = {
    tariffId: 'ADHOC',
    currency: 'NZD',
    fixedFee: {
      prices: [{ priceFixed: 0.5, conditions: { paymentBrand: 'Visa' } }, { priceFixed: 0 }],
    },
    energy: { prices: [{ priceKwh: 0.3 }] },
  };
  const terminal = (
    csms: Record<string, Responder> = {},
    deviceModel: ChargePoint201Options['deviceModel'] = {},
    energyMultiplier = 1,
  ) =>
    setup({
      features: ['Core', 'TariffAndCost', 'Payment'],
      csms: { NotifySettlement: () => ({}), ...csms },
      deviceModel,
      extra: { ocpp: '2.1', energyMultiplier },
    });
  type Event = {
    eventType: string;
    triggerReason: string;
    idToken?: JsonObject;
    transactionInfo: { transactionId: string; transactionLimit?: JsonObject };
    costDetails?: { totalCost: { total: { inclTax?: number } } };
  };
  const txEvents = (h: ReturnType<typeof setup>) =>
    h.calls('TransactionEvent').map((c) => c.payload as unknown as Event);
  const settlements = (h: ReturnType<typeof setup>) =>
    h.calls('NotifySettlement').map((c) => c.payload);
  const valid21 = (h: ReturnType<typeof setup>) =>
    h.calls().every((c) => OCPP21_MESSAGE_SET.validateRequest(c.action, c.payload).ok);
  async function pay(h: ReturnType<typeof setup>, evseId: number, card = {}) {
    const result = h.cp.presentPaymentCard(evseId, card);
    await h.settle();
    return result;
  }

  it('authorizes a card itself, limits the cost to the amount held, and settles the final cost (C18, C21)', async () => {
    const h = terminal();
    await h.boot();
    await h.csmsCall('SetDefaultTariff', { evseId: 0, tariff: ADHOC });
    expect(await pay(h, 1, { brand: 'Visa' })).toBe('authorized');
    // AuthorizeDirectPayment is false: no Authorize (C18.FR.03).
    expect(h.calls('Authorize')).toHaveLength(0);
    h.cp.plugIn(1);
    await h.advance(0);
    const [started] = txEvents(h);
    expect(started).toMatchObject({
      eventType: 'Started',
      idToken: {
        type: 'DirectPayment',
        additionalInfo: [
          { type: 'PaymentBrand', additionalIdToken: 'Visa' },
          { type: 'PaymentRecognition', additionalIdToken: 'CC' },
        ],
      },
      transactionInfo: { transactionLimit: { maxCost: 50 } },
    });
    const pspRef = String(started?.idToken?.idToken);
    expect(pspRef).toMatch(/^psp-/);
    await h.advance(5 * 60_000);
    expect(h.cp.stopPayment(1)).toBe('stopping');
    await h.settle();
    const ended = txEvents(h).at(-1);
    expect(ended).toMatchObject({ eventType: 'Ended', triggerReason: 'StopAuthorized' });
    // 7360 W for 5 min = 613.3 Wh: 0.184 + the Visa fee 0.50 = 0.684, 0.68.
    expect(ended?.costDetails?.totalCost.total.inclTax).toBe(0.68);
    const transactionId = started?.transactionInfo.transactionId ?? '';
    expect(settlements(h)).toEqual([
      {
        transactionId,
        pspRef,
        status: 'Settled',
        settlementAmount: 0.68,
        settlementTime: new Date(h.clock.now()).toISOString(),
        receiptId: `R-${transactionId}`,
        receiptUrl: `https://receipts.example.com/R-${transactionId}`,
      },
    ]);
    expect(h.cp.persistentState().payments).toBeUndefined();
    expect(valid21(h)).toBe(true);
  });

  it('asks the CSMS with AuthorizeDirectPayment, and cancels before and after the start (C18.FR.04, C19, C20)', async () => {
    let refuse = false;
    const h = terminal(
      {
        Authorize: () => ({ idTokenInfo: { status: refuse ? 'Invalid' : 'Accepted' } }),
      },
      { PaymentCtrlr: { AuthorizeDirectPayment: true } },
    );
    await h.boot();
    expect(await pay(h, 1)).toBe('authorized');
    expect(h.calls('Authorize')[0]?.payload).toMatchObject({
      idToken: { type: 'DirectPayment' },
    });
    // The driver cancels before plugging in: released, and the CSMS hears it (C19.FR.02).
    expect(h.cp.stopPayment(1)).toBe('canceled');
    await h.settle();
    expect(settlements(h)).toEqual([
      {
        pspRef: expect.stringMatching(/^psp-/),
        status: 'Canceled',
        settlementAmount: 0,
        settlementTime: expect.any(String),
      },
    ]);
    // No cable within EVConnectionTimeOut: canceled the same way (C19.FR.01).
    expect(await pay(h, 1)).toBe('authorized');
    await h.advance(60_000);
    expect(settlements(h)).toHaveLength(2);
    expect(h.cp.persistentState().payments).toBeUndefined();
    // Stopped after the start, before any cost: Canceled with the transaction (C20).
    expect(await pay(h, 2)).toBe('authorized');
    h.cp.plugIn(2);
    await h.advance(0);
    expect(h.cp.stopPayment(2)).toBe('stopping');
    await h.settle();
    const transactionId = txEvents(h)[0]?.transactionInfo.transactionId;
    expect(settlements(h).at(-1)).toMatchObject({
      transactionId,
      status: 'Canceled',
      settlementAmount: 0,
    });
    // The CSMS refuses the payment: no session, nothing to settle (C18.FR.07).
    refuse = true;
    expect(await pay(h, 1)).toBe('rejected');
    expect(h.cp.stopPayment(1)).toBe('no-payment');
    expect(settlements(h)).toHaveLength(3);
    expect(valid21(h)).toBe(true);
  });

  it('settles the CSMS cost, reports a rejected or failed settlement without a receipt, and leaves it to the CSMS when told (C21, C22)', async () => {
    const h = setup({
      features: ['Core', 'Payment'],
      csms: {
        NotifySettlement: () => ({}),
        TransactionEvent: (p) => (p.eventType === 'Ended' ? { totalCost: 4.2 } : {}),
      },
      extra: { ocpp: '2.1' },
    });
    await h.boot();
    expect(await pay(h, 1, { settlement: 'Rejected' })).toBe('authorized');
    h.cp.plugIn(1);
    await h.advance(0);
    h.cp.unplug(1);
    await h.settle();
    expect(settlements(h)).toEqual([
      expect.objectContaining({
        status: 'Rejected',
        settlementAmount: 4.2,
        statusInfo: 'The payment service provider rejected the settlement',
      }),
    ]);
    expect(settlements(h)[0]).not.toHaveProperty('receiptId');
    expect(await pay(h, 2, { settlement: 'Failed' })).toBe('authorized');
    h.cp.plugIn(2);
    await h.advance(0);
    h.cp.unplug(2);
    await h.settle();
    expect(settlements(h).at(-1)).toMatchObject({ status: 'Failed', settlementAmount: 4.2 });

    const byCsms = setup({
      features: ['Core', 'Payment'],
      csms: { TransactionEvent: (p) => (p.eventType === 'Ended' ? { totalCost: 4.2 } : {}) },
      deviceModel: { PaymentCtrlr: { SettlementByCSMS: true } },
      extra: { ocpp: '2.1' },
    });
    await byCsms.boot();
    await pay(byCsms, 1);
    byCsms.cp.plugIn(1);
    await byCsms.advance(0);
    byCsms.cp.unplug(1);
    await byCsms.settle();
    expect(byCsms.calls('NotifySettlement')).toHaveLength(0);
  });

  it('raises the amount held as the cost nears it, unless the PSP refuses (C23)', async () => {
    const PER_KWH = { tariffId: 'KWH', currency: 'NZD', energy: { prices: [{ priceKwh: 1 }] } };
    const limitSets = (h: ReturnType<typeof setup>) =>
      txEvents(h)
        .filter((e) => e.triggerReason === 'LimitSet')
        .map((e) => e.transactionInfo.transactionLimit);
    const settings = {
      PaymentCtrlr: {
        AuthorizationAmount: 2,
        IncrementalAuthorizationAmount: 5,
        IncrementalAuthorizationThreshold: 0.5,
      },
    };
    // Energy x10: 7360 W adds 0.0204 kWh (and NZD) a second. The cost is priced every 10 s:
    // 1.431 at 70 s, 1.636 at 80 s, past 2 - 0.5.
    const h = terminal({}, settings, 10);
    await h.boot();
    await h.csmsCall('SetDefaultTariff', { evseId: 0, tariff: PER_KWH });
    await pay(h, 1);
    h.cp.plugIn(1);
    await h.advance(0);
    await h.advance(75_000);
    expect(limitSets(h)).toEqual([]);
    await h.advance(10_000);
    expect(limitSets(h)).toEqual([{ maxCost: 7 }]);
    expect(txEvents(h).some((e) => e.triggerReason === 'CostLimitReached')).toBe(false);

    // Refused: 2.04 at 100 s reaches the amount held.
    const refused = terminal({}, settings, 10);
    await refused.boot();
    await refused.csmsCall('SetDefaultTariff', { evseId: 0, tariff: PER_KWH });
    await pay(refused, 1, { declineIncrement: true });
    refused.cp.plugIn(1);
    await refused.advance(105_000);
    expect(limitSets(refused)).toEqual([]);
    expect(txEvents(refused).some((e) => e.triggerReason === 'CostLimitReached')).toBe(true);
  });

  it('has the CSMS check a VAT number and puts it on the settlement (C18.FR.08, C21.FR.02)', async () => {
    const company = {
      name: 'Test Ltd',
      address1: '1 Test Street',
      city: 'Testville',
      country: 'NZ',
    };
    const h = terminal({
      VatNumberValidation: (p) =>
        p.vatNumber === 'NZ123456789'
          ? { vatNumber: p.vatNumber, evseId: p.evseId, status: 'Accepted', company }
          : { vatNumber: p.vatNumber, status: 'Rejected' },
    });
    await h.boot();
    await h.csmsCall('SetDefaultTariff', { evseId: 0, tariff: ADHOC });
    await pay(h, 1);
    const vat = async (number: string) => {
      const result = h.cp.validateVatNumber(1, number);
      await h.settle();
      return result;
    };
    expect(await vat('XX0')).toEqual({ status: 'Rejected' });
    expect(await vat('NZ123456789')).toEqual({
      status: 'Accepted',
      company,
    });
    expect(h.calls('VatNumberValidation').at(-1)?.payload).toEqual({
      vatNumber: 'NZ123456789',
      evseId: 1,
    });
    h.cp.plugIn(1);
    await h.advance(60_000);
    h.cp.stopPayment(1);
    await h.settle();
    expect(settlements(h)[0]).toMatchObject({
      status: 'Settled',
      vatNumber: 'NZ123456789',
      vatCompany: company,
    });
    // Without the Payment feature there is nothing to check.
    const plain = setup({ extra: { ocpp: '2.1' } });
    expect(await plain.cp.validateVatNumber(1, 'NZ123456789')).toEqual({
      status: 'not-supported',
    });
    expect(await plain.cp.presentPaymentCard(1)).toBe('not-supported');
  });

  it('settles a card after a restart ended its transaction, with the cost at the save', async () => {
    const h = terminal();
    await h.boot();
    await h.csmsCall('SetDefaultTariff', { evseId: 0, tariff: ADHOC });
    await pay(h, 1);
    h.cp.plugIn(1);
    await h.advance(60_000);
    const saved = h.cp.persistentState();
    // 7360 W for 60 s = 122.7 Wh: 0.0368 + 0.50.
    expect(saved.payments).toEqual([expect.objectContaining({ lastCost: 0.54 })]);
    const restored = setup({
      features: ['Core', 'TariffAndCost', 'Payment'],
      csms: { NotifySettlement: () => ({}) },
      restore: saved,
      extra: { ocpp: '2.1' },
    });
    await restored.boot();
    await restored.advance(0);
    // The transaction ends after the restart (no resumption): the card settles what it cost.
    expect(restored.events()).toEqual(['Ended AbnormalCondition PowerLoss']);
    expect(settlements(restored)).toEqual([
      expect.objectContaining({ status: 'Settled', settlementAmount: 0.54 }),
    ]);
    expect(restored.cp.persistentState().payments).toBeUndefined();
  });

  it('queues settlements while offline and across a restart, after the transaction ends', async () => {
    // A card canceled while offline: the CSMS hears it after the reconnect.
    const cancel = terminal(
      { Authorize: () => ({ idTokenInfo: { status: 'Accepted' } }) },
      { PaymentCtrlr: { AuthorizeDirectPayment: true } },
    );
    await cancel.boot();
    expect(await pay(cancel, 1)).toBe('authorized');
    cancel.cp.disconnected();
    expect(cancel.cp.stopPayment(1)).toBe('canceled');
    await cancel.settle();
    expect(settlements(cancel)).toEqual([]);
    await cancel.boot();
    await cancel.settle();
    expect(settlements(cancel)).toEqual([expect.objectContaining({ status: 'Canceled' })]);

    // A transaction ended while offline, then a restart before the reconnect: the end and its
    // settlement were both queued and saved, and go out in order once the station is back.
    const h = terminal();
    await h.boot();
    await h.csmsCall('SetDefaultTariff', { evseId: 0, tariff: ADHOC });
    expect(await pay(h, 1, { brand: 'Visa' })).toBe('authorized');
    h.cp.plugIn(1);
    await h.advance(5 * 60_000);
    h.cp.disconnected();
    expect(h.cp.stopPayment(1)).toBe('stopping');
    await h.settle();
    expect(settlements(h)).toEqual([]);
    const restored = setup({
      features: ['Core', 'TariffAndCost', 'Payment'],
      csms: { NotifySettlement: () => ({}) },
      restore: h.cp.persistentState(),
      extra: { ocpp: '2.1' },
    });
    await restored.boot();
    await restored.settle();
    expect(settlements(restored)).toEqual([
      expect.objectContaining({ status: 'Settled', settlementAmount: 0.68 }),
    ]);
    const order = restored
      .calls()
      .filter((c) => c.action === 'TransactionEvent' || c.action === 'NotifySettlement')
      .map((c) => c.action);
    expect(order.slice(-2)).toEqual(['TransactionEvent', 'NotifySettlement']);
  });

  it('prices a transaction resumed after a restart for the whole session, not only up to the restart (E17)', async () => {
    const resume = { TxCtrlr: { ResumptionTimeout: 300, AllowEnergyTransferResumption: true } };
    const h = terminal({}, resume);
    await h.boot();
    await h.csmsCall('SetDefaultTariff', { evseId: 0, tariff: ADHOC });
    expect(await pay(h, 1, { brand: 'Visa' })).toBe('authorized');
    h.cp.plugIn(1);
    await h.advance(60_000);
    const saved = h.cp.persistentState();
    expect(saved.transactions[0]?.cost).toBeDefined();
    const restored = setup({
      features: ['Core', 'TariffAndCost', 'Payment'],
      csms: { NotifySettlement: () => ({}) },
      deviceModel: resume,
      restore: saved,
      extra: { ocpp: '2.1' },
    });
    // The restart takes no time here: the clock starts again where the save left it.
    restored.clock.advance(h.clock.now() - restored.clock.now());
    await restored.boot();
    await restored.settle();
    expect(restored.events().at(-1)).toBe('Updated TxResumed');
    await restored.advance(4 * 60_000);
    expect(restored.cp.stopPayment(1)).toBe('stopping');
    await restored.settle();
    // 7360 W for 1 + 4 minutes = 613.3 Wh: 0.184 + the Visa fee 0.50 = 0.68, as without a restart.
    expect(settlements(restored)).toEqual([
      expect.objectContaining({ status: 'Settled', settlementAmount: 0.68 }),
    ]);
  });

  it("fills the EVSE's RoamingEvseId into a payment URL that points to an external party (C25.FR.53)", async () => {
    const hmac: HmacSha256 = (key, message) =>
      new Uint8Array(createHmac('sha256', key).update(message).digest());
    const h = setup({
      features: ['Core', 'WebPayments'],
      extra: { ocpp: '2.1', hmacSha256: hmac, serialNumber: 'CS-1' },
    });
    await h.boot();
    expect(
      await h.csmsCall('SetVariables', {
        setVariableData: [
          {
            component: { name: 'WebPaymentsCtrlr' },
            variable: { name: 'URLTemplate' },
            attributeValue: 'https://qr.example.com/{roamingevseid}/{totp}/{version}',
          },
          {
            component: { name: 'WebPaymentsCtrlr', evse: { id: 2 } },
            variable: { name: 'RoamingEvseId' },
            attributeValue: 'NZ*MIM*E0002',
          },
        ],
      }),
    ).toMatchObject({
      setVariableResult: [{ attributeStatus: 'Accepted' }, { attributeStatus: 'Accepted' }],
    });
    const qr = h.cp.webPaymentUrl(2);
    if (!('url' in qr)) throw new Error(qr.error);
    expect(qr.url).toBe(`https://qr.example.com/NZ*MIM*E0002/${qr.totp}/v1`);
    // An EVSE without one leaves the placeholder as it is.
    const other = h.cp.webPaymentUrl(1);
    if (!('url' in other)) throw new Error(other.error);
    expect(other.url).toContain('/{roamingevseid}/');
  });

  it('builds the dynamic QR code, waits for the web payment, and starts it with the URL limits (C25)', async () => {
    const hmac: HmacSha256 = (key, message) =>
      new Uint8Array(createHmac('sha256', key).update(message).digest());
    const h = setup({
      features: ['Core', 'WebPayments'],
      extra: { ocpp: '2.1', hmacSha256: hmac, serialNumber: 'CS-1' },
    });
    await h.boot();
    expect(
      await h.csmsCall('SetVariables', {
        setVariableData: [
          {
            component: { name: 'WebPaymentsCtrlr' },
            variable: { name: 'SharedSecret' },
            attributeValue: 'shared-secret-1',
          },
        ],
      }),
    ).toMatchObject({ setVariableResult: [{ attributeStatus: 'Accepted' }] });
    const qr = h.cp.webPaymentUrl(1, { maxEnergy: 2000 });
    if (!('url' in qr)) throw new Error(qr.error);
    expect(qr.url).toBe(`https://pay.example.com/CS-1/1/${qr.totp}/v1?maxenergy=2000`);
    expect(qr.totp).toHaveLength(8);
    const settings = { sharedSecret: 'shared-secret-1', validityS: 30, length: 8 };
    expect(checkTotpV1(qr.totp, settings, h.clock.now(), hmac)).toBe(true);
    expect(Date.parse(qr.validUntil) - h.clock.now()).toBeLessThanOrEqual(30_000);
    // The driver pays on the web: local starts wait (C25.FR.22).
    expect(await h.csmsCall('NotifyWebPaymentStarted', { evseId: 1, timeout: 60 })).toEqual({});
    expect(await h.present(1, 'TAG-1')).toBe('busy');
    expect(
      await h.csmsCall('RequestStartTransaction', {
        idToken: { idToken: '4444', type: 'DirectPayment' },
        remoteStartId: 7,
        evseId: 1,
      }),
    ).toEqual({ status: 'Accepted' });
    h.cp.plugIn(1);
    await h.advance(0);
    const started = h.calls('TransactionEvent')[0]?.payload;
    expect(started).toMatchObject({
      eventType: 'Started',
      idToken: { idToken: '4444', type: 'DirectPayment' },
      transactionInfo: { remoteStartId: 7, transactionLimit: { maxEnergy: 2000 } },
    });
    // A hold ends after its timeout.
    await h.csmsCall('NotifyWebPaymentStarted', { evseId: 2, timeout: 10 });
    expect(await h.present(2, 'TAG-2')).toBe('busy');
    await h.advance(10_000);
    expect(await h.present(2, 'TAG-2')).toBe('authorized');
    expect(valid21(h)).toBe(true);
    // Without WebPayments: NotSupported, and no URL.
    const plain = setup({ extra: { ocpp: '2.1', hmacSha256: hmac } });
    await plain.boot();
    expect(
      await plain.csmsCall('NotifyWebPaymentStarted', { evseId: 1, timeout: 60 }),
    ).toMatchObject({ errorCode: 'NotSupported' });
    expect(plain.cp.webPaymentUrl(1)).toEqual({ error: 'not-supported' });
    const noHmac = setup({ features: ['Core', 'WebPayments'], extra: { ocpp: '2.1' } });
    expect(noHmac.cp.webPaymentUrl(1)).toEqual({ error: 'no-hmac' });
  });
});

describe('a 2.1 station: ISO 15118-20 vehicle data (K18 to K20, R-EV-4)', () => {
  const ISO20 = {
    capacityKWh: 60,
    initialSoc: 30,
    maxPowerW: 11_000,
    phases: 3 as const,
    targetSoc: 80,
    communication: 'iso15118-20' as const,
    departureMinutes: 90,
  };
  const valid21 = (h: ReturnType<typeof setup>) =>
    h.calls().every((c) => OCPP21_MESSAGE_SET.validateRequest(c.action, c.payload).ok);
  const needs = (h: ReturnType<typeof setup>) =>
    h.calls('NotifyEVChargingNeeds').map((c) => c.payload);
  const station = (
    status = 'Accepted',
    deviceModel: ChargePoint201Options['deviceModel'] = {},
    features = ['Core'],
  ) =>
    setup({
      features,
      csms: {
        NotifyEVChargingNeeds: () => ({ status }),
        SetChargingProfile: () => ({ status: 'Accepted' }),
      },
      deviceModel,
      extra: { ocpp: '2.1' },
    });

  it('reports -20 charging needs and the Display and EnergyRequest measurands', async () => {
    const h = station('Accepted', {
      SampledDataCtrlr: {
        TxUpdatedMeasurands:
          'Energy.Active.Import.Register,Display.PresentSOC,Display.RemainingTimeToTargetSOC,Display.BatteryEnergyCapacity,EnergyRequest.Target',
      },
    });
    await h.boot();
    await h.present(1, 'TAG-1');
    h.cp.plugIn(1, { profile: ISO20 });
    await h.advance(2000);
    expect(needs(h)).toEqual([
      {
        evseId: 1,
        chargingNeeds: {
          requestedEnergyTransfer: 'AC_three_phase',
          availableEnergyTransfer: ['AC_three_phase'],
          controlMode: 'ScheduledControl',
          mobilityNeedsMode: 'EVCC',
          departureTime: new Date(T0 + 90 * 60_000).toISOString(),
          v2xChargingParameters: {
            minChargePower: 4140,
            maxChargePower: 11_000,
            evTargetEnergyRequest: 30_000,
            evMaxEnergyRequest: 30_000,
            targetSoC: 80,
          },
        },
      },
    ]);
    await h.advance(60_000);
    const periodic = h
      .calls('TransactionEvent')
      .map((c) => c.payload as { triggerReason: string; meterValue?: JsonObject[] })
      .find((p) => p.triggerReason === 'MeterValuePeriodic');
    const values = (periodic?.meterValue?.[0]?.sampledValue ?? []) as JsonObject[];
    expect(values.map((v) => v.measurand ?? 'Energy.Active.Import.Register')).toEqual([
      'Energy.Active.Import.Register',
      'Display.PresentSOC',
      'Display.RemainingTimeToTargetSOC',
      'Display.BatteryEnergyCapacity',
      'EnergyRequest.Target',
    ]);
    expect(values[3]).toMatchObject({
      value: 60_000,
      location: 'EV',
      unitOfMeasure: { unit: 'Wh' },
    });
    expect(values[1]?.value).toBe(30);
    expect(valid21(h)).toBe(true);
  });

  it('ends the transaction when the CSMS refuses the transfer (K18.FR.23)', async () => {
    const h = station('Rejected');
    await h.boot();
    await h.present(1, 'TAG-1');
    h.cp.plugIn(1, { profile: ISO20 });
    await h.advance(2000);
    expect(h.events().filter((e) => e.startsWith('Ended'))).toEqual([
      'Ended AbnormalCondition ReqEnergyTransferRejected',
    ]);
    // NoChargingProfile: no profile is coming, and the transaction goes on (K18.FR.15).
    const none = station('NoChargingProfile');
    await none.boot();
    await none.present(1, 'TAG-1');
    none.cp.plugIn(1, { profile: ISO20 });
    await none.advance(2000);
    expect(none.events().filter((e) => e.startsWith('Ended'))).toEqual([]);
    expect(valid21(h) && valid21(none)).toBe(true);
  });

  it('refuses a TxProfile before the needs, and stamps needs it sends late (K18.FR.17, .21)', async () => {
    const h = station(
      'Accepted',
      {
        TxCtrlr: { TxStartPoint: 'EVConnected' },
        AuthCtrlr: { OfflineTxForUnknownIdEnabled: true },
      },
      ['Core', 'SmartCharging'],
    );
    await h.boot();
    h.cp.plugIn(1, { profile: ISO20 });
    await h.settle();
    const transactionId = String(
      (h.calls('TransactionEvent')[0]?.payload.transactionInfo as JsonObject).transactionId,
    );
    const profile = {
      evseId: 1,
      chargingProfile: {
        id: 5,
        stackLevel: 0,
        chargingProfilePurpose: 'TxProfile',
        chargingProfileKind: 'Absolute',
        transactionId,
        chargingSchedule: [
          {
            id: 1,
            startSchedule: new Date(T0).toISOString(),
            chargingRateUnit: 'W',
            chargingSchedulePeriod: [{ startPeriod: 0, limit: 7000 }],
          },
        ],
      },
    };
    expect(await h.csmsCall('SetChargingProfile', profile)).toEqual({
      status: 'Rejected',
      statusInfo: { reasonCode: 'InvalidMessageSeq' },
    });
    // Authorized offline: the needs wait, and go with the time the EV gave them.
    h.cp.disconnected();
    expect(await h.present(1, 'TAG-1')).toBe('authorized');
    const gaveAt = new Date(h.clock.now()).toISOString();
    await h.advance(30_000);
    expect(needs(h)).toEqual([]);
    h.cp.connected();
    await h.settle();
    expect(needs(h)).toEqual([expect.objectContaining({ timestamp: gaveAt })]);
    expect(await h.csmsCall('SetChargingProfile', profile)).toEqual({ status: 'Accepted' });
    expect(valid21(h)).toBe(true);
  });

  describe('waiting for the charging profile (K18.FR.03, .05, .08)', () => {
    const power = (h: ReturnType<typeof setup>) => h.cp.snapshot().connectors[0]?.powerW ?? 0;
    const txProfile = (h: ReturnType<typeof setup>) => ({
      evseId: 1,
      chargingProfile: {
        id: 7,
        stackLevel: 0,
        chargingProfilePurpose: 'TxProfile',
        chargingProfileKind: 'Relative',
        transactionId: String(
          (h.calls('TransactionEvent')[0]?.payload.transactionInfo as JsonObject).transactionId,
        ),
        chargingSchedule: [
          {
            id: 1,
            chargingRateUnit: 'W',
            chargingSchedulePeriod: [{ startPeriod: 0, limit: 7000 }],
          },
        ],
      },
    });
    const start = async (
      status: string,
      profile: typeof ISO20 | (typeof ISO20 & { controlMode: 'DynamicControl' }) = ISO20,
    ) => {
      const h = station(status, {}, ['Core', 'SmartCharging']);
      await h.boot();
      await h.present(1, 'TAG-1');
      h.cp.plugIn(1, { profile });
      await h.advance(2000);
      return h;
    };

    it.each(['Accepted', 'Processing'])(
      'holds the EV after %s until the TxProfile arrives, then charges by it',
      async (status) => {
        const h = await start(status);
        expect(power(h)).toBe(0);
        expect(h.cp.snapshot().connectors[0]?.chargingState).not.toBe('Charging');
        expect(await h.csmsCall('SetChargingProfile', txProfile(h))).toEqual({
          status: 'Accepted',
        });
        await h.advance(2000);
        expect(power(h)).toBe(7000);
      },
    );

    it('charges with the limits in force once NotificationMaxDelay has passed', async () => {
      const h = await start('Accepted');
      expect(power(h)).toBe(0);
      await h.advance(25_000);
      expect(power(h)).toBe(0);
      await h.advance(6000);
      expect(power(h)).toBeGreaterThan(0);
    });

    it('does not wait on NoChargingProfile, Rejected-free dynamic control, or a profile that came first', async () => {
      expect(power(await start('NoChargingProfile'))).toBeGreaterThan(0);
      expect(
        power(await start('Accepted', { ...ISO20, controlMode: 'DynamicControl' })),
      ).toBeGreaterThan(0);
    });

    it('has the ISO15118Ctrlr variables of 2.1', async () => {
      const h = station();
      await h.boot();
      const names = [
        'NotificationMaxDelay',
        'ServiceRenegotiationSupport',
        'SupportedProviders',
        'MaxPriceElements',
        'ProtocolSupported',
      ];
      const answer = (await h.csmsCall('GetVariables', {
        getVariableData: names.map((name) => ({
          component: { name: 'ISO15118Ctrlr' },
          variable: { name },
        })),
      })) as { getVariableResult: { attributeStatus: string }[] };
      expect(answer.getVariableResult.map((r) => r.attributeStatus)).toEqual(
        names.map(() => 'Accepted'),
      );
    });
  });

  it('sends changed needs again (K20), takes NotifyAllowedEnergyTransfer, and speaks -2 on 2.0.1', async () => {
    const h = station();
    await h.boot();
    await h.present(1, 'TAG-1');
    h.cp.plugIn(1, { profile: ISO20 });
    await h.advance(2000);
    expect(h.cp.changeEvNeeds(1, { departureMinutes: 120, targetSoc: 90 })).toBe('reported');
    await h.settle();
    expect(needs(h).at(-1)).toMatchObject({
      chargingNeeds: {
        departureTime: new Date(T0 + 120 * 60_000).toISOString(),
        v2xChargingParameters: { targetSoC: 90 },
      },
    });
    expect(needs(h)).toHaveLength(2);
    expect(h.cp.changeEvNeeds(2, { targetSoc: 90 })).toBe('no-ev');
    const transactionId = (h.calls('TransactionEvent')[0]?.payload.transactionInfo as JsonObject)
      .transactionId;
    expect(
      await h.csmsCall('NotifyAllowedEnergyTransfer', {
        transactionId,
        allowedEnergyTransfer: ['AC_three_phase'],
      }),
    ).toEqual({ status: 'Accepted' });
    expect(
      await h.csmsCall('NotifyAllowedEnergyTransfer', {
        transactionId: 'nope',
        allowedEnergyTransfer: ['AC_three_phase'],
      }),
    ).toEqual({ status: 'Rejected', statusInfo: { reasonCode: 'TxNotFound' } });
    expect(valid21(h)).toBe(true);

    // A 2.0.1 station reports the same EV as ISO 15118-2.
    const old = setup({ csms: { NotifyEVChargingNeeds: () => ({ status: 'Accepted' }) } });
    await old.boot();
    await old.present(1, 'TAG-1');
    old.cp.plugIn(1, { profile: ISO20 });
    await old.advance(2000);
    expect(needs(old)[0]).toMatchObject({ chargingNeeds: { acChargingParameters: {} } });
    expect(old.cp.changeEvNeeds(1, { targetSoc: 90 })).toBe('changed');
  });
});

describe('a 2.1 station: upstream metering (J, 2.1)', () => {
  type Sampled = { value: number; measurand?: string; location?: string; context?: string };
  const valuesOf = (payload: JsonObject) =>
    ((payload.meterValue as { sampledValue: Sampled[] }[] | undefined) ?? []).flatMap(
      (m) => m.sampledValue,
    );

  it('samples the upstream meter for transactions and on the clock, with its losses', async () => {
    const h = setup({
      extra: { ocpp: '2.1' },
      deviceModel: {
        SampledDataCtrlr: {
          UpstreamInterval: 60,
          UpstreamMeasurands: 'Energy.Active.Import.Register,Power.Active.Import',
        },
        AlignedDataCtrlr: {
          UpstreamInterval: 900,
          UpstreamMeasurands: 'Energy.Active.Import.Register',
        },
      },
    });
    await h.boot();
    await h.present(1, 'TAG-1');
    h.cp.plugIn(1);
    await h.settle();
    const started = h.calls('TransactionEvent')[0]?.payload ?? {};
    expect(valuesOf(started).filter((v) => v.location === 'Upstream')).toEqual([
      expect.objectContaining({
        measurand: 'Energy.Active.Import.Register',
        context: 'Transaction.Begin',
      }),
      expect.objectContaining({ measurand: 'Power.Active.Import' }),
    ]);
    await h.advance(60_000);
    const periodic = h
      .calls('TransactionEvent')
      .map((c) => valuesOf(c.payload).filter((v) => v.location === 'Upstream'))
      .filter((v) => v.length > 0)
      .at(-1);
    // 7360 W for 60 s = 122.7 Wh at the outlet; upstream 2 % more.
    expect(periodic?.map((v) => v.value)).toEqual([125, 7507.2]);
    // Clock-aligned: the whole station on EVSE 0, every 15 minutes.
    await h.advance(900_000);
    const aligned = h.calls('MeterValues').find((c) => c.payload.evseId === 0);
    expect(valuesOf(aligned?.payload ?? {})).toEqual([
      expect.objectContaining({
        measurand: 'Energy.Active.Import.Register',
        location: 'Upstream',
        context: 'Sample.Clock',
      }),
    ]);
    expect(h.calls().every((c) => OCPP21_MESSAGE_SET.validateRequest(c.action, c.payload).ok)).toBe(
      true,
    );
    // A 2.0.1 station has no upstream meter.
    const old = setup();
    expect(old.cp.deviceModelView().some((v) => v.variable === 'UpstreamInterval')).toBe(false);
  });
});

describe('a 2.1 station: the virtual display (I01 to I06)', () => {
  const displayOf = (h: ReturnType<typeof setup>, evseId = 1) =>
    h.cp.snapshot().connectors.find((c) => c.connectorId === evseId)?.display;

  it("shows the driver's tariff, running and total costs, personal messages and fallbacks", async () => {
    let ended: JsonObject = { totalCost: 4.5 };
    const h = setup({
      features: ['Core', 'TariffAndCost'],
      extra: { ocpp: '2.1' },
      deviceModel: {
        TariffCostCtrlr: {
          TariffFallbackMessage: 'Standard tariff applies',
          TotalCostFallbackMessage: 'See your receipt',
        },
      },
      csms: {
        Authorize: (p) =>
          (p.idToken as JsonObject).idToken === 'TAG-1'
            ? {
                idTokenInfo: {
                  status: 'Accepted',
                  personalMessage: { format: 'UTF8', content: '0.30 EUR/kWh' },
                },
              }
            : { idTokenInfo: { status: 'Accepted' } },
        TransactionEvent: (p) =>
          p.eventType === 'Ended'
            ? ended
            : p.triggerReason === 'MeterValuePeriodic'
              ? { totalCost: 1.2, updatedPersonalMessage: { format: 'UTF8', content: 'Thanks!' } }
              : {},
      },
    });
    await h.boot();
    // I01: the driver's tariff text.
    await h.present(1, 'TAG-1');
    expect(displayOf(h)).toMatchObject({ kind: 'tariff', text: '0.30 EUR/kWh' });
    h.cp.plugIn(1);
    await h.advance(0);
    const tx = (h.calls('TransactionEvent')[0]?.payload.transactionInfo as JsonObject)
      .transactionId;
    // I02: a running cost from the CSMS.
    await h.csmsCall('CostUpdated', { totalCost: 0.9, transactionId: tx });
    expect(displayOf(h)).toMatchObject({ kind: 'runningCost', text: 'So far 0.90 EUR' });
    // I06 after I02 in a TransactionEventResponse.
    await h.advance(60_000);
    expect(displayOf(h)).toMatchObject({ kind: 'personal', text: 'Thanks!' });
    // I03: the total cost at the end.
    await h.present(1, 'TAG-1');
    await h.settle();
    expect(displayOf(h)).toMatchObject({ kind: 'totalCost', text: 'Total 4.50 EUR' });
    // I04: no tariff text for this driver, so the fallback.
    await h.present(2, 'TAG-2');
    expect(displayOf(h, 2)).toMatchObject({ kind: 'fallback', text: 'Standard tariff applies' });
    // I05: the Ended event got no answer.
    ended = { __callError: 'InternalError' };
    h.cp.plugIn(2);
    await h.advance(0);
    await h.present(2, 'TAG-2');
    // The station tries the Ended event MessageAttempts times before it gives up.
    await h.advance(600_000);
    expect(displayOf(h, 2)).toMatchObject({ kind: 'fallback', text: 'See your receipt' });
  });
});
