/**
 * The built-in test CSMS, used by scenarios (`csms: builtin`) and the
 * integration tests. It accepts OCPP 1.6J, 2.0.1 and 2.1 connections on
 * `/ocpp/<chargeBoxId>` (the subprotocol the station offers), answers every
 * charge point request with a sensible default for its version (or a custom
 * handler, or a reply set per station with setReply), records all frames,
 * and can send CALLs to the charge point.
 */
import { createServer, type IncomingMessage, type RequestListener } from 'node:http';
import { createServer as createHttpsServer } from 'node:https';
import type { AddressInfo } from 'node:net';
import type { TLSSocket } from 'node:tls';
import type { Duplex } from 'node:stream';
import { createTokenCheck, secretsEqual, UNAUTHORIZED } from '../api-token.js';
import { createBrowserGuard } from '../browser-guard.js';
import { DEFAULT_MAX_FRAME_BYTES } from '../transport.js';
import {
  decodeSegment,
  guardRequest,
  guardUpgrade,
  refuseUpgrade,
  requestUrl,
} from '../http-guard.js';
import {
  MessageTypeId,
  messageSetForSubprotocol,
  OCPP16_SUBPROTOCOL,
  OCPP201_SUBPROTOCOL,
  OCPP21_SUBPROTOCOL,
  isOcpp2,
  parseFrame,
  type MessageSet,
  type RpcErrorName,
  type OcppVersion,
  serializeFrame,
  sequentialIds,
  createSessionTracker,
  VERSION,
  priceSession,
  type ReferenceTariff,
  type SessionFrame,
  type CallFrame,
  type CallResultErrorFrame,
  type Frame,
  type SendFrame,
  type JsonObject,
  checkTotpV1,
  OCPP16_CSMS_INITIATED,
  OCPP201_CSMS_ACTIONS,
  OCPP21_CSMS_ACTIONS,
  parseWebPaymentUrl,
} from '@ocpp-mimic/core';
import { hmacSha256 } from '../hmac.js';
import { WebSocketServer, type WebSocket } from 'ws';
import { signCsr } from '../x509.js';
import { createSiteLoad, parseSite, type SiteDefinition, type SiteState } from './site-load.js';
import {
  CARD_OUTCOMES,
  createPayments,
  parseAccount,
  type CardOutcome,
  parsePaymentSettings,
  type Account,
  type PaymentSettings,
  type PaymentsState,
} from './payments.js';

/** Returned by a handler to answer with a CALLERROR instead of a CALLRESULT. */
export class CallErrorReply {
  constructor(
    readonly errorCode: string,
    readonly errorDescription = '',
  ) {}
}

export type CsmsHandler = (
  payload: JsonObject,
  connection: BuiltinCsmsConnection,
) => JsonObject | CallErrorReply | Promise<JsonObject | CallErrorReply>;

/** A reply set for a station's calls of one action: a payload, a CALLERROR, or no answer. */
export type CsmsReply =
  { payload: JsonObject } | { error: string; description?: string } | { ignore: true };

interface ReplyOverride {
  reply: CsmsReply;
  /** Calls left to answer this way; undefined means all of them. */
  remaining?: number;
}

/** A control API answer: HTTP status and JSON body. */
type ControlAnswer = [number, Record<string, unknown>];
type ControlCommand = (
  connection: BuiltinCsmsConnection,
  body: Record<string, unknown>,
) => ControlAnswer | Promise<ControlAnswer>;

/** The payment URL template a 2.1 station starts with (its WebPaymentsCtrlr.URLTemplate). */
const DEFAULT_TEMPLATE = 'https://pay.example.com/{chargingstationid}/{evse}/{totp}/{version}';

/** What the CSMS keeps per 2.1 station: what it set, and what it answers with. */
interface Station21 {
  /** Dynamic profiles by id, with their current values (K28: PullDynamicScheduleUpdate). */
  dynamic: Map<number, JsonObject>;
  /** A limit for the next TransactionEventResponse (E16.FR.02, C25.FR.24). */
  limit?: { transactionId?: string; transactionLimit: JsonObject };
  /** A tariff for the driver in Authorize answers (I08). */
  driverTariff?: JsonObject;
  /** WebPaymentsCtrlr values the CSMS set, to check payment URLs with (C25). */
  sharedSecret?: string;
  validityS?: number;
  urlTemplate?: string;
}

/** Serving wss:// (Security Profiles 2 and 3). */
export interface BuiltinCsmsTls {
  /** Server certificate and key (PEM). */
  cert: string | Buffer;
  key: string | Buffer;
  /** CA certificates (PEM) that client certificates must be signed by. */
  ca?: string | Buffer;
  /**
   * `none` (default): no client certificates. `optional`: asked for and
   * reported on the connection. `required`: the TLS handshake fails without a
   * valid one (Security Profile 3).
   */
  clientCertificates?: 'none' | 'optional' | 'required';
  /**
   * A client certificate's subject O (organizationName) must contain this CSO
   * name, or the connection is refused (A00.FR.404, A00.FR.407).
   */
  csoName?: string;
  /** A client certificate's subject CN must contain the station id (A00.FR.405, A00.FR.407). */
  stationIdInCommonName?: boolean;
}

export interface BuiltinCsmsOptions {
  /** Problems that do not stop the CSMS, such as a station's invalid frame. Default console.warn. */
  onWarning?: (message: string) => void;
  /** The largest frame accepted from a station, in bytes. Default 1 MiB (DEFAULT_MAX_FRAME_BYTES). */
  maxFrameBytes?: number;
  port?: number;
  host?: string;
  /**
   * Handlers by action; they replace the defaults for those actions, for
   * stations of either version (`connection.ocpp` tells them apart).
   */
  handlers?: Record<string, CsmsHandler>;
  /** Accepts or refuses (HTTP 401) a connection, given its Authorization header. */
  authorize?: (chargeBoxId: string, authorization: string | undefined) => boolean;
  /**
   * Basic Auth passwords by chargeBoxId: a listed station must present its
   * password or is refused with HTTP 401; other stations need none.
   */
  passwords?: Record<string, string>;
  /** A Basic Auth password for every station not listed in `passwords`. */
  password?: string;
  /** Serve wss:// with TLS 1.2 or above instead of ws://. */
  tls?: BuiltinCsmsTls;
  /**
   * A CA (PEM certificate and key) that signs the CSRs of SignCertificate:
   * the CSMS accepts the request and sends the signed certificate with
   * CertificateSigned shortly after. Without it SignCertificate is Rejected.
   */
  certificateAuthority?: { certificate: string; key: string };
  /**
   * Keep every frame a station sends on its connection (`received`, used by
   * `waitForCall`). Default true; a long load run turns it off so memory
   * stays flat.
   */
  keepFrames?: boolean;
  /** Answers each station CALL after a random delay in this range (milliseconds). */
  responseDelay?: { minMs: number; maxMs: number };
  /** The heartbeat interval (seconds) BootNotification answers with. Default 60. */
  heartbeatInterval?: number;
  /**
   * idTags (1.6) and idTokens (2.0.1) starting with this are Invalid in the
   * answers to Authorize, StartTransaction and TransactionEvent.
   */
  unknownIdTagPrefix?: string;
  /**
   * What the CSMS knows about particular idTags and idTokens: their status
   * (Blocked, Expired, ...) and group, in the answers to Authorize,
   * StartTransaction and TransactionEvent. Others are Accepted (T156).
   */
  idTokens?: Readonly<Record<string, KnownIdToken>>;
  /**
   * Serve the control API on the same port (default true): `GET /api/health`
   * and `POST /api/stations/:id/remote-start`, so a test tool such as the
   * engine's Web UI can make the CSMS start a session remotely.
   */
  controlApi?: boolean;
  /** Require `Authorization: Bearer <token>` on the control API, except `/api/health`. */
  apiToken?: string;
  /**
   * Price 2.0.1 sessions with this tariff: TransactionEvent answers carry the
   * running (and finally the total) cost, and CostUpdated goes out every
   * `costUpdatedEveryMs` (default 60 s) for running transactions.
   */
  tariff?: ReferenceTariff;
  costUpdatedEveryMs?: number;
  /**
   * Send `tariff` to 2.1 stations as their default tariff (SetDefaultTariff
   * on EVSE 0) after each accepted boot, so they price sessions themselves.
   */
  installTariff?: boolean;
}

/** The token the CSMS starts sessions with when it starts them on plug-in. */
export interface AutoStartToken {
  idToken: string;
  /** 2.x IdTokenType type; default Central. */
  type?: string;
}

/**
 * The connector states a station call reports: StatusNotification (1.6 and
 * 2.x) and 2.1's NotifyEvent on Connector.AvailabilityState. `id` is the 1.6
 * connectorId or the 2.x evseId.
 */
export function reportedStatuses(
  ocpp: OcppVersion,
  action: string,
  payload: JsonObject,
): { id: number; status: string }[] {
  if (action === 'StatusNotification') {
    const id = Number(ocpp === '1.6' ? payload.connectorId : payload.evseId);
    const status = ocpp === '1.6' ? payload.status : payload.connectorStatus;
    return Number.isInteger(id) && id > 0 && typeof status === 'string' ? [{ id, status }] : [];
  }
  if (action !== 'NotifyEvent' || !Array.isArray(payload.eventData)) return [];
  return (payload.eventData as JsonObject[]).flatMap((event) => {
    const component = event.component as JsonObject | undefined;
    const variable = event.variable as JsonObject | undefined;
    const id = Number((component?.evse as JsonObject | undefined)?.id);
    if (
      component?.name !== 'Connector' ||
      variable?.name !== 'AvailabilityState' ||
      !Number.isInteger(id) ||
      id < 1 ||
      typeof event.actualValue !== 'string'
    ) {
      return [];
    }
    return [{ id, status: event.actualValue }];
  });
}

/** A request body as a JSON object (at most 64 KiB), or undefined when it is not one. */
function readBody(req: IncomingMessage): Promise<Record<string, unknown> | undefined> {
  return new Promise((resolve) => {
    let size = 0;
    const chunks: Buffer[] = [];
    req.on('data', (chunk: Buffer) => {
      size += chunk.length;
      if (size <= 64 * 1024) chunks.push(chunk);
    });
    req.on('end', () => {
      try {
        const value: unknown = JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}');
        resolve(
          typeof value === 'object' && value !== null && !Array.isArray(value)
            ? (value as Record<string, unknown>)
            : undefined,
        );
      } catch {
        resolve(undefined);
      }
    });
  });
}

/** What `GET /api/health` of the built-in CSMS answers with. */
export const BUILTIN_CSMS_SERVICE = 'ocpp-mimic-csms';

/** Counters over the CSMS's life, for a summary. */
export interface BuiltinCsmsStats {
  /** Connections open now. */
  connected: number;
  /** Connections accepted, and closed, since the start. */
  opened: number;
  closed: number;
  /** Upgrade requests refused (wrong path, password or subprotocol). */
  refused: number;
  /** CALLs received from charge points, by action. */
  callsReceived: Record<string, number>;
  /** Answers sent to those CALLs: CALLRESULTs and CALLERRORs. */
  results: number;
  errors: number;
}

/** The client certificate a charge point presented over TLS. */
export interface ClientCertificate {
  /** Subject fields, e.g. { O: 'ocpp-mimic', CN: 'ocpp-mimic-test-cp' }. */
  subject: Record<string, string>;
  /** Whether it was signed by one of the CSMS's client CAs. */
  authorized: boolean;
}

/** The BasicAuthPassword a SetVariables set, if the station accepted it. */
function acceptedPassword(request: unknown, response: unknown): string | undefined {
  const data = (request as { setVariableData?: unknown }).setVariableData;
  const results = (response as { setVariableResult?: unknown }).setVariableResult;
  if (!Array.isArray(data) || !Array.isArray(results)) return undefined;
  for (const entry of data as {
    component?: { name?: unknown };
    variable?: { name?: unknown };
    attributeValue?: unknown;
  }[]) {
    if (entry.component?.name !== 'SecurityCtrlr' || entry.variable?.name !== 'BasicAuthPassword')
      continue;
    const accepted = (
      results as {
        component?: { name?: unknown };
        variable?: { name?: unknown };
        attributeStatus?: unknown;
      }[]
    ).some(
      (r) =>
        r.component?.name === 'SecurityCtrlr' &&
        r.variable?.name === 'BasicAuthPassword' &&
        r.attributeStatus === 'Accepted',
    );
    if (accepted && typeof entry.attributeValue === 'string') return entry.attributeValue;
  }
  return undefined;
}

export interface BuiltinCsmsConnection {
  readonly chargeBoxId: string;
  readonly protocol: string;
  /** The OCPP version the connection speaks. */
  readonly ocpp: OcppVersion;
  /** Headers of the WebSocket upgrade request. */
  readonly headers: IncomingMessage['headers'];
  /** The client certificate, when the connection uses TLS and the station sent one. */
  readonly clientCertificate?: ClientCertificate;
  /** WebSocket pings received from the charge point. */
  readonly pings: number;
  /** Every frame received from the charge point, in order. */
  readonly received: readonly Frame[];
  /**
   * OCPP-J 2.1 frames received from a 2.1 station: SENDs (never answered) and
   * CALLRESULTERRORs (the station could not process an answer of the CSMS).
   */
  readonly unconfirmed: readonly (SendFrame | CallResultErrorFrame)[];
  /** Resolves with the next CALL of `action` not yet returned by an earlier wait. */
  waitForCall(action: string, timeoutMs?: number): Promise<CallFrame>;
  /**
   * Sends a CALL and resolves with the CALLRESULT or CALLERROR frame. With
   * `resultError` (2.1), the CSMS answers the CALLRESULT with a CALLRESULTERROR
   * of that code, as if it could not process it (a fault to test stations with).
   */
  call(
    action: string,
    payload: JsonObject,
    timeoutMs?: number,
    options?: { resultError?: string },
  ): Promise<Frame>;
  /** Sends a WebSocket ping and resolves with whether a pong came back in time. */
  ping(timeoutMs?: number): Promise<boolean>;
  close(): void;
  /** Resolves when the connection closes. */
  readonly closed: Promise<void>;
}

export interface BuiltinCsms {
  /** Base URL; a charge point connects to `${url}/<chargeBoxId>`. */
  readonly url: string;
  /** Resolves with the charge point's current connection; with `previous`, waits for a newer one. */
  waitForConnection(
    chargeBoxId: string,
    timeoutMs?: number,
    previous?: BuiltinCsmsConnection,
  ): Promise<BuiltinCsmsConnection>;
  /**
   * Answers the station's next `times` calls of `action` (all of them when
   * undefined) with `reply` instead of the handler. Replaces an earlier reply
   * for the same station and action.
   */
  setReply(chargeBoxId: string, action: string, reply: CsmsReply, times?: number): void;
  /** Closes the station's WebSocket from the CSMS side; false when it is not connected. */
  disconnect(chargeBoxId: string): boolean;
  clearReplies(): void;
  /**
   * Starts a session remotely, with this token, whenever an EV is plugged in
   * at the station (as a valet car park's CSMS does); undefined stops that.
   * The station need not be connected yet.
   */
  setAutoStart(chargeBoxId: string, idToken: AutoStartToken | undefined): void;
  /** Creates or replaces a site whose capacity the CSMS shares between its sessions. */
  setSite(id: string, site: SiteDefinition): SiteState;
  /** A site with its allocation, sessions and the limits sent. */
  site(id: string): SiteState | undefined;
  /** Removes a site and clears the limits it set; false when there was none. */
  deleteSite(id: string): boolean;
  /** Takes payments for a site's stations (M10): holds, captures, idle fees. */
  setPayments(id: string, stations: string[], settings: PaymentSettings): PaymentsState;
  payments(id: string): PaymentsState | undefined;
  /** A driver's test card and who pays for the token's sessions. */
  setAccount(account: Account): Account;
  stats(): BuiltinCsmsStats;
  stop(): Promise<void>;
}

const now = () => new Date().toISOString();

/** A token the built-in CSMS knows: its status and, for 2.x, the idToken of its group. */
export interface KnownIdToken {
  status: string;
  /** The group (1.6 parentIdTag, 2.x groupIdToken with type Central). */
  group?: string;
}

/** The status (and group) the CSMS answers for a token. */
function tokenAnswer(options: BuiltinCsmsOptions, token: unknown): KnownIdToken {
  const known = typeof token === 'string' ? options.idTokens?.[token] : undefined;
  if (known !== undefined) return known;
  const prefix = options.unknownIdTagPrefix;
  return {
    status:
      prefix !== undefined && prefix !== '' && String(token).startsWith(prefix)
        ? 'Invalid'
        : 'Accepted',
  };
}

function defaultHandlers(options: BuiltinCsmsOptions): Record<string, CsmsHandler> {
  let nextTransactionId = 1;
  const interval = options.heartbeatInterval ?? 60;
  const idTagInfo = (idTag: unknown) => {
    const { status, group } = tokenAnswer(options, idTag);
    return { status, ...(group !== undefined && { parentIdTag: group }) };
  };
  return {
    BootNotification: () => ({ status: 'Accepted', currentTime: now(), interval }),
    Heartbeat: () => ({ currentTime: now() }),
    StatusNotification: () => ({}),
    FirmwareStatusNotification: () => ({}),
    DiagnosticsStatusNotification: () => ({}),
    SecurityEventNotification: () => ({}),
    LogStatusNotification: () => ({}),
    SignedFirmwareStatusNotification: () => ({}),
    MeterValues: () => ({}),
    Authorize: (payload) => ({ idTagInfo: idTagInfo(payload.idTag) }),
    StartTransaction: (payload) => ({
      idTagInfo: idTagInfo(payload.idTag),
      transactionId: nextTransactionId++,
    }),
    StopTransaction: () => ({ idTagInfo: { status: 'Accepted' } }),
    // It knows no vendor's extensions (P02.FR.06 in 2.x, the same in 1.6).
    DataTransfer: () => ({ status: 'UnknownVendorId' }),
  };
}

/** Default answers to a 2.0.1 station's requests. */
function defaultHandlers201(options: BuiltinCsmsOptions): Record<string, CsmsHandler> {
  const interval = options.heartbeatInterval ?? 60;
  const idTokenInfo = (idToken: unknown) => {
    const token = (idToken as { idToken?: unknown } | undefined)?.idToken;
    const { status, group } = tokenAnswer(options, token);
    return {
      status,
      ...(group !== undefined && { groupIdToken: { idToken: group, type: 'Central' } }),
    };
  };
  const empty: CsmsHandler = () => ({});
  return {
    BootNotification: () => ({ status: 'Accepted', currentTime: now(), interval }),
    Heartbeat: () => ({ currentTime: now() }),
    Authorize: (payload) => ({ idTokenInfo: idTokenInfo(payload.idToken) }),
    // A token in the event is authorized like an Authorize (E01.FR.05 and on).
    TransactionEvent: (payload) =>
      payload.idToken === undefined ? {} : { idTokenInfo: idTokenInfo(payload.idToken) },
    // It knows no vendor's extensions (P02.FR.06 in 2.x, the same in 1.6).
    DataTransfer: () => ({ status: 'UnknownVendorId' }),
    StatusNotification: empty,
    MeterValues: empty,
    NotifyReport: empty,
    NotifyEvent: empty,
    NotifyCustomerInformation: empty,
    NotifyEVChargingNeeds: () => ({ status: 'Accepted' }),
    SecurityEventNotification: empty,
    FirmwareStatusNotification: empty,
    LogStatusNotification: empty,
    ReportChargingProfiles: empty,
    ReservationStatusUpdate: empty,
  };
}

/** The CSMS commands of a version, for the control API's `call`. */
function csmsActions(ocpp: OcppVersion): ReadonlySet<string> {
  return new Set<string>(
    ocpp === '1.6'
      ? OCPP16_CSMS_INITIATED
      : ocpp === '2.1'
        ? OCPP21_CSMS_ACTIONS
        : OCPP201_CSMS_ACTIONS,
  );
}

/** The values of a schedule period that a ChargingScheduleUpdate carries (K28). */
function scheduleValues(period: JsonObject): JsonObject {
  const keys = [
    'limit',
    'limit_L2',
    'limit_L3',
    'dischargeLimit',
    'dischargeLimit_L2',
    'dischargeLimit_L3',
    'setpoint',
    'setpoint_L2',
    'setpoint_L3',
    'setpointReactive',
    'setpointReactive_L2',
    'setpointReactive_L3',
  ];
  return Object.fromEntries(
    keys.filter((key) => period[key] !== undefined).map((key) => [key, period[key]]),
  ) as JsonObject;
}

/** Waits for `predicate` to hold, re-checking whenever `subscribe` signals a change. */
function waitUntil<T>(
  check: () => T | undefined,
  subscribe: (listener: () => void) => () => void,
  timeoutMs: number,
  what: string,
): Promise<T> {
  const found = check();
  if (found !== undefined) return Promise.resolve(found);
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      unsubscribe();
      reject(new Error(`timed out after ${timeoutMs} ms waiting for ${what}`));
    }, timeoutMs);
    const unsubscribe = subscribe(() => {
      const value = check();
      if (value === undefined) return;
      clearTimeout(timer);
      unsubscribe();
      resolve(value);
    });
  });
}

/** What a connection needs from its CSMS. */
interface ConnectionContext {
  /** Handlers for the connection's version. */
  handlers: Record<string, CsmsHandler>;
  messages: MessageSet;
  takeOverride: (chargeBoxId: string, action: string) => CsmsReply | undefined;
  onKeyChanged: (chargeBoxId: string, key: string) => void;
  keepFrames: boolean;
  /** Milliseconds to wait before answering a CALL. */
  delay: () => number;
  stats: BuiltinCsmsStats;
  /** Prices 2.0.1 sessions (see BuiltinCsmsOptions.tariff). */
  pricing?: { tariff: ReferenceTariff; everyMs: number };
  /** Sees each CALL the CSMS sent with its answer, to keep what it set. */
  observe: (chargeBoxId: string, action: string, payload: JsonObject, answer: Frame) => void;
  /** Sees every frame of a connection, as a session tracker reads it. */
  frame?: (chargeBoxId: string, ocpp: OcppVersion, frame: SessionFrame) => void;
  /** Sees each station CALL a handler answered, with the answer, once it is on its way. */
  answered?: (
    connection: BuiltinCsmsConnection,
    action: string,
    payload: JsonObject,
    reply: JsonObject,
  ) => void;
}

function createConnection(
  socket: WebSocket,
  chargeBoxId: string,
  headers: IncomingMessage['headers'],
  clientCertificate: ClientCertificate | undefined,
  context: ConnectionContext,
): BuiltinCsmsConnection {
  const { handlers, takeOverride, stats } = context;
  const received: Frame[] = [];
  const unconfirmed: (SendFrame | CallResultErrorFrame)[] = [];
  let pings = 0;
  socket.on('ping', () => {
    pings += 1;
  });
  const closed = new Promise<void>((resolve) => socket.once('close', () => resolve()));
  const returned = new Set<Frame>();
  const listeners = new Set<() => void>();
  const ids = sequentialIds('csms-');
  const subscribe = (listener: () => void) => {
    listeners.add(listener);
    return () => listeners.delete(listener);
  };
  // With a tariff, the CSMS follows each session as a CSMS would, from the frames it sees.
  const pricing = isOcpp2(context.messages.version) ? context.pricing : undefined;
  const tracker =
    pricing === undefined
      ? undefined
      : createSessionTracker({ stationId: chargeBoxId, ocpp: context.messages.version });
  let seq = 0;
  const actionOf = new Map<string, string>();
  const follow = (direction: SessionFrame['direction'], frame: Frame) => {
    if (tracker === undefined && context.frame === undefined) return;
    const record: SessionFrame = {
      seq: ++seq,
      at: new Date().toISOString(),
      direction,
      messageType: frame.type,
      uniqueId: frame.id,
    };
    if (frame.type === MessageTypeId.Call) {
      record.action = frame.action;
      record.payload = frame.payload;
      actionOf.set(frame.id, frame.action);
    } else {
      const action = actionOf.get(frame.id);
      actionOf.delete(frame.id);
      if (action !== undefined) record.action = action;
      if (frame.type === MessageTypeId.CallResult) record.payload = frame.payload;
      else record.errorCode = frame.errorCode;
    }
    tracker?.frame(record);
    context.frame?.(chargeBoxId, context.messages.version, record);
  };
  /** The running cost of a transaction, tax included, as the tariff makes it. */
  const costOf = (transactionId: unknown): number | undefined => {
    const session = tracker?.open().find((s) => s.transactionId === transactionId);
    return session === undefined || pricing === undefined || session.startedAt === undefined
      ? undefined
      : priceSession(session, pricing.tariff, new Date().toISOString()).inclTax;
  };
  const send = (frame: Frame) => {
    follow('csms-to-cp', frame);
    socket.send(serializeFrame(frame));
  };

  const connection: BuiltinCsmsConnection = {
    chargeBoxId,
    protocol: socket.protocol,
    ocpp: context.messages.version,
    headers,
    ...(clientCertificate !== undefined && { clientCertificate }),
    get pings() {
      return pings;
    },
    closed,
    received,
    unconfirmed,
    waitForCall(action, timeoutMs = 2000) {
      return waitUntil(
        () => {
          const frame = received.find(
            (f): f is CallFrame =>
              f.type === MessageTypeId.Call && f.action === action && !returned.has(f),
          );
          if (frame !== undefined) returned.add(frame);
          return frame;
        },
        subscribe,
        timeoutMs,
        `${action} from ${chargeBoxId}`,
      );
    },
    async call(action, payload, timeoutMs = 2000, callOptions = {}) {
      const id = ids();
      send({ type: MessageTypeId.Call, id, action, payload });
      const answer = await waitUntil(
        () => received.find((f) => f.type !== MessageTypeId.Call && f.id === id),
        subscribe,
        timeoutMs,
        `the answer to ${action} (${id})`,
      );
      // 2.1: an answer that breaks its definition gets a CALLRESULTERROR (Part 4, 4.2.3).
      if (answer.type === MessageTypeId.CallResult && context.messages.ocppj21) {
        const checked = context.messages.validateResponse(action, answer.payload);
        if (checked.ok && callOptions.resultError !== undefined) {
          socket.send(
            serializeFrame({
              type: 5,
              id,
              errorCode: callOptions.resultError,
              errorDescription: 'the built-in CSMS refused this answer on purpose',
              errorDetails: {},
            }),
          );
        } else if (!checked.ok) {
          socket.send(
            serializeFrame({
              type: 5,
              id,
              errorCode: checked.errorCode,
              errorDescription: checked.issues[0]?.message ?? 'invalid payload',
              errorDetails: {},
            }),
          );
        }
      }
      context.observe(chargeBoxId, action, payload, answer);
      // Like a real CSMS, take an accepted AuthorizationKey as the new password (A01.FR.03).
      if (
        action === 'ChangeConfiguration' &&
        payload.key === 'AuthorizationKey' &&
        typeof payload.value === 'string' &&
        answer.type === MessageTypeId.CallResult &&
        answer.payload.status === 'Accepted'
      ) {
        context.onKeyChanged(chargeBoxId, payload.value);
      }
      // ... and on 2.x an accepted BasicAuthPassword.
      if (action === 'SetVariables' && answer.type === MessageTypeId.CallResult) {
        const password = acceptedPassword(payload, answer.payload);
        if (password !== undefined) context.onKeyChanged(chargeBoxId, password);
      }
      return answer;
    },
    ping(timeoutMs = 500) {
      return new Promise((resolve) => {
        const timer = setTimeout(() => {
          socket.off('pong', onPong);
          resolve(false);
        }, timeoutMs);
        const onPong = () => {
          clearTimeout(timer);
          resolve(true);
        };
        socket.once('pong', onPong);
        socket.ping();
      });
    },
    close() {
      socket.close();
    },
  };

  /** Sends the answer to a station CALL, after the configured delay. */
  const answer = (frame: Frame) => {
    if (frame.type === MessageTypeId.CallError) stats.errors += 1;
    else stats.results += 1;
    const ms = context.delay();
    if (ms <= 0) send(frame);
    else
      setTimeout(() => {
        if (socket.readyState === socket.OPEN) send(frame);
      }, ms);
  };

  if (pricing !== undefined) {
    const timer = setInterval(() => {
      for (const session of tracker?.open() ?? []) {
        if (session.state !== 'running' || typeof session.transactionId !== 'string') continue;
        const totalCost = costOf(session.transactionId);
        if (totalCost === undefined) continue;
        void connection
          .call('CostUpdated', { totalCost, transactionId: session.transactionId }, 10_000)
          .catch(() => {});
      }
    }, pricing.everyMs);
    timer.unref();
    void closed.then(() => clearInterval(timer));
  }

  socket.on('message', async (data) => {
    const parsed = parseFrame(data.toString(), { ocppj21: context.messages.ocppj21 });
    if (!parsed.ok) {
      // A broken CALL with an id to answer gets the CALLERROR the parser names (too deep,
      // the wrong shape); anything else is dropped, as OCPP-J asks.
      const { error } = parsed;
      if (error.replyWith !== undefined && error.id !== undefined) {
        answer({
          type: MessageTypeId.CallError,
          id: error.id,
          errorCode: context.messages.errorCode(error.replyWith),
          errorDescription: error.message.slice(0, 255),
          errorDetails: {},
        });
      }
      return;
    }
    const { frame } = parsed;
    if (frame.type === 5 || frame.type === 6) {
      // A SEND is never answered; a CALLRESULTERROR needs no answer either.
      unconfirmed.push(frame);
      listeners.forEach((listener) => listener());
      return;
    }
    follow('cp-to-csms', frame);
    if (context.keepFrames || frame.type !== MessageTypeId.Call) received.push(frame);
    listeners.forEach((listener) => listener());
    if (frame.type !== MessageTypeId.Call) {
      // Answers to the CSMS's own CALLs are only needed until call() takes them.
      if (!context.keepFrames) {
        setTimeout(() => {
          const index = received.indexOf(frame);
          if (index >= 0) received.splice(index, 1);
        }, 0);
      }
      return;
    }
    stats.callsReceived[frame.action] = (stats.callsReceived[frame.action] ?? 0) + 1;

    const override = takeOverride(chargeBoxId, frame.action);
    if (override !== undefined) {
      if ('ignore' in override) return;
      if ('error' in override) {
        answer({
          type: MessageTypeId.CallError,
          id: frame.id,
          errorCode: override.error,
          errorDescription: override.description ?? '',
          errorDetails: {},
        });
      } else {
        answer({ type: MessageTypeId.CallResult, id: frame.id, payload: override.payload });
      }
      return;
    }

    const handler = handlers[frame.action];
    if (handler === undefined) {
      // 2.x tells an action it knows but does not handle from one it does not know.
      const known = isOcpp2(context.messages.version) && context.messages.isAction(frame.action);
      answer({
        type: MessageTypeId.CallError,
        id: frame.id,
        errorCode: known ? 'NotSupported' : 'NotImplemented',
        errorDescription: `the built-in CSMS has no handler for ${frame.action}`,
        errorDetails: {},
      });
      return;
    }
    // A CALL that breaks its schema gets a CALLERROR, never a handler (OCPP-J 4.2.3).
    const checked = context.messages.validateRequest(frame.action, frame.payload);
    if (!checked.ok) {
      const [issue] = checked.issues;
      answer({
        type: MessageTypeId.CallError,
        id: frame.id,
        errorCode: context.messages.errorCode(
          (issue?.errorCode ?? 'FormationViolation') as RpcErrorName,
        ),
        errorDescription: checked.issues
          .map((i) => `${i.path}: ${i.message}`)
          .join('; ')
          .slice(0, 255),
        errorDetails: {},
      });
      return;
    }
    try {
      const reply = await handler(frame.payload, connection);
      if (reply instanceof CallErrorReply) {
        answer({
          type: MessageTypeId.CallError,
          id: frame.id,
          errorCode: reply.errorCode,
          errorDescription: reply.errorDescription,
          errorDetails: {},
        });
      } else {
        const totalCost =
          frame.action === 'TransactionEvent'
            ? costOf((frame.payload.transactionInfo as JsonObject | undefined)?.transactionId)
            : undefined;
        answer({
          type: MessageTypeId.CallResult,
          id: frame.id,
          payload: totalCost === undefined ? reply : { ...reply, totalCost },
        });
        context.answered?.(connection, frame.action, frame.payload, reply);
      }
    } catch (error) {
      answer({
        type: MessageTypeId.CallError,
        id: frame.id,
        errorCode: 'InternalError',
        errorDescription: error instanceof Error ? error.message : String(error),
        errorDetails: {},
      });
    }
  });

  return connection;
}

export async function startBuiltinCsms(options: BuiltinCsmsOptions = {}): Promise<BuiltinCsms> {
  const { port = 0, host = '127.0.0.1' } = options;
  const authority = options.certificateAuthority;
  const signCertificate: CsmsHandler = (payload, connection) => {
    if (authority === undefined) return { status: 'Rejected' };
    let certificate: string;
    try {
      certificate = signCsr(String(payload.csr), authority);
    } catch {
      return { status: 'Rejected' };
    }
    // The signed certificate follows the answer, as from a CA server (A02 steps 6 to 9).
    setTimeout(() => {
      void connection
        .call(
          'CertificateSigned',
          {
            certificateChain: certificate,
            // 2.0.1 names the certificate it signs when the request did (A02.FR.06).
            ...(isOcpp2(connection.ocpp) &&
              payload.certificateType !== undefined && {
                certificateType: payload.certificateType,
              }),
            // 2.1 echoes the CSR's requestId (A02.FR.25).
            ...(connection.ocpp === '2.1' &&
              payload.requestId !== undefined && { requestId: payload.requestId }),
          },
          5000,
        )
        .catch(() => {});
    }, 50);
    return { status: 'Accepted' };
  };
  const state21 = new Map<string, Station21>();
  const stateOf = (chargeBoxId: string): Station21 => {
    let state = state21.get(chargeBoxId);
    if (state === undefined) {
      state = { dynamic: new Map() };
      state21.set(chargeBoxId, state);
    }
    return state;
  };
  /** Keeps what an accepted CALL set: Dynamic profiles' values, web payment settings. */
  const observe: ConnectionContext['observe'] = (chargeBoxId, action, payload, answer) => {
    if (answer.type !== MessageTypeId.CallResult) return;
    if (action === 'SetChargingProfile' && answer.payload.status === 'Accepted') {
      const profile = payload.chargingProfile as JsonObject | undefined;
      const schedules = profile?.chargingSchedule as JsonObject[] | undefined;
      const period = (schedules?.[0]?.chargingSchedulePeriod as JsonObject[] | undefined)?.[0];
      if (profile?.chargingProfileKind === 'Dynamic' && period !== undefined) {
        stateOf(chargeBoxId).dynamic.set(Number(profile.id), scheduleValues(period));
      }
    }
    if (action === 'UpdateDynamicSchedule' && answer.payload.status === 'Accepted') {
      const update = payload.scheduleUpdate as JsonObject | undefined;
      const values = stateOf(chargeBoxId).dynamic;
      const id = Number(payload.chargingProfileId);
      values.set(id, { ...values.get(id), ...update });
    }
    if (action === 'SetVariables') {
      const results = (answer.payload.setVariableResult as JsonObject[] | undefined) ?? [];
      const data = (payload.setVariableData as JsonObject[] | undefined) ?? [];
      data.forEach((entry, i) => {
        const component = (entry.component as JsonObject | undefined)?.name;
        const variable = (entry.variable as JsonObject | undefined)?.name;
        if (component !== 'WebPaymentsCtrlr' || results[i]?.attributeStatus !== 'Accepted') return;
        const value = String(entry.attributeValue);
        const state = stateOf(chargeBoxId);
        if (variable === 'SharedSecret') state.sharedSecret = value;
        if (variable === 'ValidityTime') state.validityS = Number(value);
        if (variable === 'URLTemplate') state.urlTemplate = value;
      });
    }
  };
  const base201 = defaultHandlers201(options);
  const handlersFor: Record<OcppVersion, Record<string, CsmsHandler>> = {
    '1.6': { ...defaultHandlers(options), SignCertificate: signCertificate, ...options.handlers },
    '2.0.1': {
      ...base201,
      SignCertificate: signCertificate,
      ...options.handlers,
    },
    // 2.1 stations get the 2.0.1 answers and the 2.1 ones.
    '2.1': {
      ...base201,
      // I07: with installTariff, the reference tariff becomes the station's default tariff
      // once the boot answer (and any response delay) is through.
      BootNotification: async (payload, connection) => {
        const answer = (await base201.BootNotification?.(payload, connection)) as JsonObject;
        const tariff = options.tariff;
        if (
          options.installTariff === true &&
          tariff !== undefined &&
          answer.status === 'Accepted'
        ) {
          setTimeout(
            () => {
              void connection
                .call(
                  'SetDefaultTariff',
                  { evseId: 0, tariff: tariff as unknown as JsonObject },
                  10_000,
                )
                .catch(() => {});
            },
            (options.responseDelay?.maxMs ?? 0) + 100,
          ).unref();
        }
        return answer;
      },
      // I08: a driver tariff set for the station goes with an accepted token.
      Authorize: async (payload, connection) => {
        const answer = (await base201.Authorize?.(payload, connection)) as JsonObject;
        const tariff = state21.get(connection.chargeBoxId)?.driverTariff;
        const accepted = (answer.idTokenInfo as JsonObject | undefined)?.status === 'Accepted';
        return tariff !== undefined && accepted ? { ...answer, tariff } : answer;
      },
      // E16.FR.02: a queued limit goes with the next answer for its transaction.
      TransactionEvent: async (payload, connection) => {
        const answer = (await base201.TransactionEvent?.(payload, connection)) as JsonObject;
        const state = state21.get(connection.chargeBoxId);
        const queued = state?.limit;
        const transactionId = (payload.transactionInfo as JsonObject | undefined)?.transactionId;
        if (
          state === undefined ||
          queued === undefined ||
          payload.eventType === 'Ended' ||
          (queued.transactionId !== undefined && queued.transactionId !== transactionId)
        ) {
          return answer;
        }
        delete state.limit;
        return { ...answer, transactionLimit: queued.transactionLimit };
      },
      // K21: acknowledged. K28: the profile's current values, as the CSMS last set them.
      NotifyPriorityCharging: () => ({}),
      PullDynamicScheduleUpdate: (payload, connection) => {
        const values = state21
          .get(connection.chargeBoxId)
          ?.dynamic.get(Number(payload.chargingProfileId));
        return values === undefined
          ? { status: 'Rejected', statusInfo: { reasonCode: 'NotFound' } }
          : { status: 'Accepted', scheduleUpdate: values };
      },
      // C21, C22: the settlement is noted; the station gives the receipt.
      NotifySettlement: () => ({}),
      // C18.FR.09, .10: a number of 2 letters and 2 to 18 digits or letters is valid,
      // and belongs to a test company; the EVSE comes back as it was asked.
      VatNumberValidation: (payload) => {
        const vatNumber = String(payload.vatNumber);
        const valid = /^[A-Z]{2}[0-9A-Z]{2,18}$/.test(vatNumber);
        return {
          vatNumber,
          status: valid ? 'Accepted' : 'Rejected',
          ...(typeof payload.evseId === 'number' && { evseId: payload.evseId }),
          ...(valid && {
            company: {
              name: 'Test Company Ltd',
              address1: '1 Test Street',
              city: 'Testville',
              country: vatNumber.slice(0, 2),
            },
          }),
        };
      },
      SignCertificate: signCertificate,
      ...options.handlers,
    },
  };
  const connections = new Map<string, BuiltinCsmsConnection>();
  const listeners = new Set<() => void>();
  const stats: BuiltinCsmsStats = {
    connected: 0,
    opened: 0,
    closed: 0,
    refused: 0,
    callsReceived: {},
    results: 0,
    errors: 0,
  };
  /** `${chargeBoxId} ${action}` → the reply that replaces the handler. */
  const overrides = new Map<string, ReplyOverride>();
  const takeOverride = (chargeBoxId: string, action: string): CsmsReply | undefined => {
    const key = `${chargeBoxId} ${action}`;
    const override = overrides.get(key);
    if (override === undefined) return undefined;
    if (override.remaining !== undefined) {
      override.remaining -= 1;
      if (override.remaining <= 0) overrides.delete(key);
    }
    return override.reply;
  };

  // The first subprotocol the station offers that the CSMS speaks.
  const wss = new WebSocketServer({
    noServer: true,
    maxPayload: options.maxFrameBytes ?? DEFAULT_MAX_FRAME_BYTES,
    handleProtocols: (protocols) =>
      [...protocols].find((protocol) => messageSetForSubprotocol(protocol) !== undefined) ?? false,
  });
  let remoteStartIds = 0;
  /** A connected station as the site load and payment managers use it: its version, a CALL. */
  const stationAccess = (chargeBoxId: string) => {
    const connection = connections.get(chargeBoxId);
    if (connection === undefined) return undefined;
    return {
      ocpp: connection.ocpp,
      async call(action: string, payload: JsonObject) {
        const answer = await connection.call(action, payload, 10_000);
        if (answer.type === MessageTypeId.CallResult) {
          const status = answer.payload.status;
          return { ok: true, ...(typeof status === 'string' && { status }) };
        }
        return {
          ok: false,
          status: answer.type === MessageTypeId.CallError ? answer.errorCode : 'error',
        };
      },
    };
  };
  /** Sites whose capacity the CSMS shares between their sessions with smart charging. */
  const siteLoad = createSiteLoad({ station: stationAccess });
  /** Stations the CSMS starts sessions on as EVs are plugged in (setAutoStart). */
  const autoStarts = new Map<string, AutoStartToken>();
  /** The simulated payment provider: holds, captures, idle fees (M10). */
  const payments = createPayments({
    station: stationAccess,
    valetToken: (chargeBoxId) => autoStarts.get(chargeBoxId)?.idToken,
  });
  // A card the payment provider declines is not authorized, so its session does not start:
  // Authorize, StartTransaction and TransactionEvent answers say Invalid (M10, T131).
  for (const table of Object.values(handlersFor)) {
    for (const action of ['Authorize', 'StartTransaction', 'TransactionEvent']) {
      const handler = table[action];
      if (handler === undefined) continue;
      table[action] = async (payload, connection) =>
        withPaymentCost(
          action,
          payload,
          connection,
          paymentAuthorized(action, payload, connection, await handler(payload, connection)),
        );
    }
  }
  /**
   * 2.x: a session on a payments site gets its price as totalCost in TransactionEvent answers,
   * so a station's payment terminal settles what the CSMS charges (unless a tariff gave one).
   */
  function withPaymentCost(
    action: string,
    payload: JsonObject,
    connection: BuiltinCsmsConnection,
    answer: JsonObject | CallErrorReply,
  ): JsonObject | CallErrorReply {
    if (action !== 'TransactionEvent' || answer instanceof CallErrorReply) return answer;
    if (answer.totalCost !== undefined) return answer;
    const transactionId = (payload.transactionInfo as JsonObject | undefined)?.transactionId;
    const price = payments.priceOf(connection.chargeBoxId, transactionId);
    return price === undefined ? answer : { ...answer, totalCost: price };
  }
  function paymentAuthorized(
    action: string,
    payload: JsonObject,
    connection: BuiltinCsmsConnection,
    answer: JsonObject | CallErrorReply,
  ): JsonObject | CallErrorReply {
    if (answer instanceof CallErrorReply) return answer;
    const v16 = connection.ocpp === '1.6';
    const field = v16 ? 'idTagInfo' : 'idTokenInfo';
    const info = answer[field] as JsonObject | undefined;
    // Only accepted tokens are asked about, and never the end of a transaction.
    if (info?.status !== 'Accepted' || payload.eventType === 'Ended') return answer;
    const token = v16 ? undefined : (payload.idToken as JsonObject | undefined);
    const evseId = v16
      ? payload.connectorId
      : ((payload.evse as JsonObject | undefined)?.id ?? payload.evseId);
    const check = payments.authorize(connection.chargeBoxId, {
      via: action === 'Authorize' ? 'authorize' : 'start',
      idToken: String(v16 ? payload.idTag : token?.idToken),
      ...(typeof token?.type === 'string' && { type: token.type }),
      ...(typeof evseId === 'number' && { evseId }),
    });
    return check.allowed ? answer : { ...answer, [field]: { ...info, status: 'Invalid' } };
  }
  /** `${chargeBoxId} ${id}` of connectors started that way, until they report another state. */
  const autoStarted = new Set<string>();
  /** The control API's commands, `POST /api/stations/:id/<command>`. */
  const commands: Record<string, ControlCommand> = {
    // Starts a session as a third-party app would (M6).
    'remote-start': async (connection, body) => {
      const token = body.idToken as Record<string, unknown> | undefined;
      const evseId = body.evseId;
      if (typeof token?.idToken !== 'string' || token.idToken === '') {
        return [400, { error: '"idToken" needs an idToken string' }];
      }
      if (evseId !== undefined && !(Number.isInteger(evseId) && Number(evseId) > 0)) {
        return [400, { error: '"evseId" must be a whole number from 1' }];
      }
      // The app holds on the driver's card first; a declined card is not started (M10).
      const check = payments.authorize(connection.chargeBoxId, {
        via: 'remote',
        idToken: token.idToken,
        ...(typeof token.type === 'string' && { type: token.type }),
        ...(evseId !== undefined && { evseId: Number(evseId) }),
      });
      if (!check.allowed) return [200, { status: 'Declined', reason: check.reason }];
      const remoteStartId = ++remoteStartIds;
      const [action, payload]: [string, JsonObject] =
        connection.ocpp === '1.6'
          ? [
              'RemoteStartTransaction',
              {
                idTag: token.idToken,
                ...(evseId !== undefined && { connectorId: Number(evseId) }),
              },
            ]
          : [
              'RequestStartTransaction',
              {
                remoteStartId,
                idToken: {
                  idToken: token.idToken,
                  type: typeof token.type === 'string' ? token.type : 'Central',
                },
                ...(evseId !== undefined && { evseId: Number(evseId) }),
              },
            ];
      return relay(connection, action, payload, {
        ...(connection.ocpp !== '1.6' && { remoteStartId }),
      });
    },
    // Stops a session as a third-party app would, by its transaction id.
    'remote-stop': (connection, body) => {
      const id = body.transactionId;
      if (connection.ocpp === '1.6') {
        if (!Number.isInteger(id)) {
          return [400, { error: '"transactionId" must be a whole number on OCPP 1.6' }];
        }
        return relay(connection, 'RemoteStopTransaction', { transactionId: Number(id) });
      }
      if (typeof id !== 'string' || id === '') {
        return [400, { error: `"transactionId" must be a string on OCPP ${connection.ocpp}` }];
      }
      return relay(connection, 'RequestStopTransaction', { transactionId: id });
    },
    // Any command of the station's version, as a CSMS operator would send it.
    call: (connection, body) => {
      const action = body.action;
      if (typeof action !== 'string' || !csmsActions(connection.ocpp).has(action)) {
        return [400, { error: `"action" must be a CSMS command of OCPP ${connection.ocpp}` }];
      }
      const payload = body.payload ?? {};
      if (typeof payload !== 'object' || payload === null || Array.isArray(payload)) {
        return [400, { error: '"payload" must be an object' }];
      }
      return relay(connection, action, payload as JsonObject);
    },
    // 2.1: the reference tariff (or the one given) as a default tariff (I07).
    'default-tariff': (connection, body) => {
      if (connection.ocpp !== '2.1') return only21(connection);
      const tariff = body.tariff ?? options.tariff;
      if (typeof tariff !== 'object' || tariff === null || Array.isArray(tariff)) {
        return [409, { error: 'give a "tariff", or start the CSMS with one' }];
      }
      const evseId = body.evseId ?? 0;
      if (!(Number.isInteger(evseId) && Number(evseId) >= 0)) {
        return [400, { error: '"evseId" must be a whole number from 0' }];
      }
      return relay(connection, 'SetDefaultTariff', {
        evseId: Number(evseId),
        tariff: tariff as JsonObject,
      });
    },
    // 2.1: a limit for the next TransactionEventResponse (E16.FR.02), of one transaction or any.
    'transaction-limit': (connection, body) => {
      if (connection.ocpp !== '2.1') return only21(connection);
      const limit = body.transactionLimit;
      if (typeof limit !== 'object' || limit === null || Array.isArray(limit)) {
        return [400, { error: '"transactionLimit" must be an object' }];
      }
      const transactionId = typeof body.transactionId === 'string' ? body.transactionId : undefined;
      stateOf(connection.chargeBoxId).limit = {
        transactionLimit: limit as JsonObject,
        ...(transactionId !== undefined && { transactionId }),
      };
      return [200, { queued: true }];
    },
    // 2.1: a tariff for the driver in Authorize answers (I08); null removes it.
    'driver-tariff': (connection, body) => {
      if (connection.ocpp !== '2.1') return only21(connection);
      const state = stateOf(connection.chargeBoxId);
      if (body.tariff === null) {
        delete state.driverTariff;
        return [200, { driverTariff: null }];
      }
      if (typeof body.tariff !== 'object' || Array.isArray(body.tariff)) {
        return [400, { error: '"tariff" must be an object or null' }];
      }
      state.driverTariff = body.tariff as JsonObject;
      return [200, { driverTariff: state.driverTariff }];
    },
    // 2.1: the payment page behind the dynamic QR code (C25): checks the TOTP, tells the
    // station a web payment started, and has the URL's limits answered at the start.
    'web-payment': async (connection, body) => {
      if (connection.ocpp !== '2.1') return only21(connection);
      const state = stateOf(connection.chargeBoxId);
      const url = body.url;
      const secret = typeof body.sharedSecret === 'string' ? body.sharedSecret : state.sharedSecret;
      if (typeof url !== 'string') return [400, { error: '"url" must be the payment URL' }];
      if (secret === undefined) {
        return [409, { error: 'give "sharedSecret", or set WebPaymentsCtrlr.SharedSecret first' }];
      }
      const template =
        typeof body.template === 'string' ? body.template : (state.urlTemplate ?? DEFAULT_TEMPLATE);
      const parsed = parseWebPaymentUrl(template, url);
      const totp = parsed?.values.totp;
      const evseId = Number(parsed?.values.evse ?? 0);
      if (parsed === undefined || totp === undefined) {
        return [200, { valid: false, reason: 'the URL does not fit the template' }];
      }
      const valid = checkTotpV1(
        totp,
        { sharedSecret: secret, validityS: state.validityS ?? 30, length: totp.length },
        Date.now(),
        hmacSha256,
      );
      if (!valid) return [200, { valid: false, reason: 'the code is not valid now' }];
      // The page takes the driver's card: held, or declined without NotifyWebPaymentStarted (M10).
      const card = body.card as Record<string, unknown> | undefined;
      if (
        card !== undefined &&
        (typeof card !== 'object' ||
          card === null ||
          typeof card.brand !== 'string' ||
          !/^\d{4}$/.test(String(card.last4)))
      ) {
        return [400, { error: '"card" must be { brand, last4 } with four digits' }];
      }
      if (
        body.outcome !== undefined &&
        !(CARD_OUTCOMES as readonly unknown[]).includes(body.outcome)
      ) {
        return [400, { error: `"outcome" must be one of ${CARD_OUTCOMES.join(', ')}` }];
      }
      const paid = payments.authorize(connection.chargeBoxId, {
        via: 'web',
        evseId,
        ...(card !== undefined && {
          card: { brand: String(card.brand), last4: String(card.last4) },
        }),
        ...(body.outcome !== undefined && { outcome: body.outcome as CardOutcome }),
      });
      if (!paid.allowed) return [200, { valid: true, paid: false, evseId, reason: paid.reason }];
      if (Object.keys(parsed.limits).length > 0) {
        state.limit = { transactionLimit: parsed.limits as JsonObject };
      }
      const timeout = Number.isInteger(body.timeout) ? Number(body.timeout) : 60;
      return relay(
        connection,
        'NotifyWebPaymentStarted',
        { evseId, timeout },
        {
          valid: true,
          evseId,
          limits: parsed.limits,
          ...(paid.held !== undefined && { paid: true, held: paid.held }),
        },
      );
    },
  };
  /** Control API settings, `POST /api/stations/:id/<setting>`: for any station, connected or not. */
  const settings: Record<
    string,
    (chargeBoxId: string, body: Record<string, unknown>) => ControlAnswer
  > = {
    // `{ idToken: { idToken, type? } }` starts sessions on plug-in; `{ idToken: null }` stops that.
    'auto-start': (chargeBoxId, body) => {
      if (body.idToken === null) {
        autoStarts.delete(chargeBoxId);
        return [200, { autoStart: null }];
      }
      const token = body.idToken as Record<string, unknown> | undefined;
      if (
        typeof token?.idToken !== 'string' ||
        token.idToken === '' ||
        (token.type !== undefined && typeof token.type !== 'string')
      ) {
        return [400, { error: '"idToken" needs an idToken string, or is null to stop' }];
      }
      const idToken: AutoStartToken = {
        idToken: token.idToken,
        ...(typeof token.type === 'string' && { type: token.type }),
      };
      autoStarts.set(chargeBoxId, idToken);
      return [200, { autoStart: { idToken } }];
    },
  };
  /**
   * Auto start: an EV plugged in (1.6 Preparing, 2.x Occupied) gets one
   * remote start per plug-in, sent after the station has its answer.
   */
  const answered: ConnectionContext['answered'] = (connection, action, payload, reply) => {
    siteLoad.observe(connection.chargeBoxId, action, payload, reply);
    scheduleProfile(connection, action, payload, reply);
    const token = autoStarts.get(connection.chargeBoxId);
    const plugged = connection.ocpp === '1.6' ? 'Preparing' : 'Occupied';
    for (const { id, status } of reportedStatuses(connection.ocpp, action, payload)) {
      const key = `${connection.chargeBoxId} ${id}`;
      if (status !== plugged) {
        autoStarted.delete(key);
        continue;
      }
      if (token === undefined || autoStarted.has(key)) continue;
      autoStarted.add(key);
      setTimeout(
        () => void commands['remote-start']?.(connection, { idToken: { ...token }, evseId: id }),
        (options.responseDelay?.maxMs ?? 0) + 100,
      ).unref();
    }
  };
  /** The transaction on each EVSE of a 2.x station, to address the profile of its EV's needs. */
  const transactionOn = new Map<string, string>();
  /**
   * An ISO 15118-20 EV in scheduled control waits for the profile the CSMS promised after
   * Accepted or Processing (K18.FR.03, .05, .08): the built-in CSMS keeps it, sending the
   * EV's own maximum power as a TxProfile one stack level under a site manager's limits.
   */
  function scheduleProfile(
    connection: BuiltinCsmsConnection,
    action: string,
    payload: JsonObject,
    reply: JsonObject,
  ): void {
    if (connection.ocpp === '1.6') return;
    if (action === 'TransactionEvent') {
      const evse = (payload.evse as JsonObject | undefined)?.id;
      const id = (payload.transactionInfo as JsonObject | undefined)?.transactionId;
      if (typeof evse !== 'number' || typeof id !== 'string') return;
      const key = `${connection.chargeBoxId} ${evse}`;
      if (payload.eventType === 'Ended') transactionOn.delete(key);
      else transactionOn.set(key, id);
      return;
    }
    if (action !== 'NotifyEVChargingNeeds' || connection.ocpp !== '2.1') return;
    if (reply.status !== 'Accepted' && reply.status !== 'Processing') return;
    const evseId = payload.evseId;
    const needs = payload.chargingNeeds as JsonObject | undefined;
    const maxW = (needs?.v2xChargingParameters as JsonObject | undefined)?.maxChargePower;
    const transactionId = transactionOn.get(`${connection.chargeBoxId} ${String(evseId)}`);
    if (needs?.controlMode !== 'ScheduledControl' || typeof maxW !== 'number') return;
    if (typeof evseId !== 'number' || transactionId === undefined) return;
    const id = 8000 + evseId;
    setTimeout(
      () =>
        void connection
          .call('SetChargingProfile', {
            evseId,
            chargingProfile: {
              id,
              stackLevel: 0,
              chargingProfilePurpose: 'TxProfile',
              chargingProfileKind: 'Relative',
              transactionId,
              chargingSchedule: [
                {
                  id,
                  chargingRateUnit: 'W',
                  chargingSchedulePeriod: [{ startPeriod: 0, limit: maxW }],
                },
              ],
            },
          })
          .catch(() => undefined),
      (options.responseDelay?.maxMs ?? 0) + 50,
    ).unref();
  }
  const only21 = (connection: BuiltinCsmsConnection): ControlAnswer => [
    404,
    { error: `${connection.chargeBoxId} speaks OCPP ${connection.ocpp}, not 2.1` },
  ];
  /** Sends a CALL and answers with its result (200), CALLERROR (502) or timeout (504). */
  async function relay(
    connection: BuiltinCsmsConnection,
    action: string,
    payload: JsonObject,
    extra: Record<string, unknown> = {},
  ): Promise<ControlAnswer> {
    try {
      const answer = await connection.call(action, payload, 10_000);
      if (answer.type === MessageTypeId.CallResult) {
        return [200, { action, ...answer.payload, ...extra }];
      }
      if (answer.type === MessageTypeId.CallError) {
        return [502, { action, error: answer.errorCode, description: answer.errorDescription }];
      }
      return [502, { action, error: 'unexpected answer' }];
    } catch (caught) {
      return [504, { action, error: caught instanceof Error ? caught.message : String(caught) }];
    }
  }
  const controlAuthorized = createTokenCheck(options.apiToken);
  const controlBrowserGuard = createBrowserGuard(options.apiToken);
  // Nothing a client sends may end the process: a failing handler answers 500.
  const warn = options.onWarning ?? ((message: string) => console.warn(message));
  const control: RequestListener = (req, res) => {
    const json = (status: number, body: unknown) => {
      res.writeHead(status, { 'content-type': 'application/json; charset=utf-8' });
      res.end(JSON.stringify(body));
    };
    /** A handler that failed after the request was read: 500, never the process. */
    const failed = (error: unknown) => {
      warn(`control API request failed: ${error instanceof Error ? error.message : String(error)}`);
      if (res.headersSent) res.destroy();
      else json(500, { error: 'internal error' });
    };
    const url = requestUrl(req);
    if (url === undefined) {
      json(400, { error: 'bad request: the path cannot be parsed' });
      return;
    }
    if (options.controlApi === false || !url.pathname.startsWith('/api/')) {
      res.writeHead(404).end();
      return;
    }
    if (req.method === 'GET' && url.pathname === '/api/health') {
      json(200, {
        service: BUILTIN_CSMS_SERVICE,
        version: VERSION,
        protocols: [OCPP16_SUBPROTOCOL, OCPP201_SUBPROTOCOL, OCPP21_SUBPROTOCOL],
      });
      return;
    }
    if (!controlAuthorized(req)) {
      res.writeHead(UNAUTHORIZED.status, UNAUTHORIZED.headers).end(UNAUTHORIZED.body);
      return;
    }
    // Without a token: no other origins, and no host names DNS rebinding could use.
    const refused = controlBrowserGuard(req);
    if (refused !== undefined) {
      json(403, { error: refused });
      return;
    }
    // Payments: a site's settings and payments, and drivers' accounts.
    const sitePayments = /^\/api\/sites\/([^/]+)\/payments$/.exec(url.pathname);
    const account = /^\/api\/accounts\/([^/]+)$/.exec(url.pathname);
    if (sitePayments !== null || account !== null) {
      const id = decodeSegment((sitePayments ?? account)?.[1] ?? '');
      if (id === undefined) {
        json(400, { error: 'bad request: the path cannot be parsed' });
        return;
      }
      if (req.method === 'GET') {
        const found = sitePayments !== null ? payments.site(id) : payments.account(id);
        json(
          found === undefined ? 404 : 200,
          found ?? { error: `no ${sitePayments ? 'site' : 'account'} ${id}` },
        );
      } else if (req.method === 'DELETE' && sitePayments !== null) {
        const deleted = payments.deleteSite(id);
        json(deleted ? 200 : 404, deleted ? { deleted: id } : { error: `no site ${id}` });
      } else if (req.method === 'PUT') {
        void readBody(req)
          .then((body) => {
            if (body === undefined) return json(400, { error: 'the body must be a JSON object' });
            if (sitePayments !== null) {
              const parsed = parsePaymentSettings(body);
              if (typeof parsed === 'string') return json(400, { error: parsed });
              json(200, payments.setSite(id, parsed.stations, parsed.settings));
            } else {
              const parsed = parseAccount(id, body);
              if (typeof parsed === 'string') return json(400, { error: parsed });
              json(200, payments.setAccount(parsed));
            }
          })
          .catch(failed);
      } else {
        json(404, { error: 'not found' });
      }
      return;
    }
    // Sites: PUT creates or replaces one, GET shows its allocation, DELETE removes it.
    const site = /^\/api\/sites\/([^/]+)$/.exec(url.pathname);
    if (site !== null) {
      const siteId = decodeSegment(site[1] ?? '');
      if (siteId === undefined) {
        json(400, { error: 'bad request: the path cannot be parsed' });
        return;
      }
      if (req.method === 'GET') {
        const state = siteLoad.site(siteId);
        json(state === undefined ? 404 : 200, state ?? { error: `no site ${siteId}` });
      } else if (req.method === 'DELETE') {
        const deleted = siteLoad.deleteSite(siteId);
        json(deleted ? 200 : 404, deleted ? { deleted: siteId } : { error: `no site ${siteId}` });
      } else if (req.method === 'PUT') {
        void readBody(req)
          .then((body) => {
            if (body === undefined) return json(400, { error: 'the body must be a JSON object' });
            const parsed = parseSite(body);
            if (typeof parsed === 'string') return json(400, { error: parsed });
            json(200, siteLoad.setSite(siteId, parsed));
          })
          .catch(failed);
      } else {
        json(404, { error: 'not found' });
      }
      return;
    }
    const match = /^\/api\/stations\/([^/]+)\/([a-z-]+)$/.exec(url.pathname);
    const command = match === null ? undefined : commands[match[2] ?? ''];
    const setting = match === null ? undefined : settings[match[2] ?? ''];
    if (req.method !== 'POST' || match === null || (command ?? setting) === undefined) {
      json(404, { error: 'not found' });
      return;
    }
    const chargeBoxId = decodeSegment(match[1] ?? '');
    if (chargeBoxId === undefined) {
      json(400, { error: 'bad request: the path cannot be parsed' });
      return;
    }
    void readBody(req)
      .then(async (body) => {
        if (body === undefined) {
          json(400, { error: 'the body must be a JSON object' });
          return;
        }
        if (setting !== undefined) {
          json(...setting(chargeBoxId, body));
          return;
        }
        const connection = connections.get(chargeBoxId);
        if (connection === undefined || command === undefined) {
          json(404, { error: `${chargeBoxId} is not connected` });
          return;
        }
        const [status, answer] = await command(connection, body);
        json(status, answer);
      })
      .catch(failed);
  };
  const tls = options.tls;
  const clientCertificates = tls?.clientCertificates ?? 'none';
  const server =
    tls === undefined
      ? createServer(guardRequest(control, warn))
      : createHttpsServer(
          {
            cert: tls.cert,
            key: tls.key,
            ...(tls.ca !== undefined && { ca: tls.ca }),
            minVersion: 'TLSv1.2',
            requestCert: clientCertificates !== 'none',
            rejectUnauthorized: clientCertificates === 'required',
          },
          guardRequest(control, warn),
        );
  const passwords: Record<string, string> = { ...options.passwords };
  const delay = options.responseDelay;
  const context: Omit<ConnectionContext, 'handlers' | 'messages'> = {
    takeOverride,
    onKeyChanged: (chargeBoxId, key) => {
      if (options.passwords !== undefined || options.password !== undefined) {
        passwords[chargeBoxId] = key;
      }
    },
    keepFrames: options.keepFrames ?? true,
    observe,
    answered,
    frame: (chargeBoxId, ocpp, frame) => payments.frame(chargeBoxId, ocpp, frame),
    ...(options.tariff !== undefined && {
      pricing: { tariff: options.tariff, everyMs: options.costUpdatedEveryMs ?? 60_000 },
    }),
    delay: () =>
      delay === undefined ? 0 : delay.minMs + Math.random() * (delay.maxMs - delay.minMs),
    stats,
  };
  const passwordOk = (chargeBoxId: string, authorization: string | undefined) => {
    const password = passwords[chargeBoxId] ?? options.password;
    if (password === undefined) return true;
    const expected = `Basic ${Buffer.from(`${chargeBoxId}:${password}`).toString('base64')}`;
    return secretsEqual(authorization ?? '', expected);
  };
  const clientCertificateOf = (req: IncomingMessage): ClientCertificate | undefined => {
    if (tls === undefined || clientCertificates === 'none') return undefined;
    const socket = req.socket as TLSSocket;
    const peer = socket.getPeerCertificate();
    if (Object.keys(peer).length === 0) return undefined;
    const subject = Object.fromEntries(
      Object.entries(peer.subject).map(([key, value]) => [key, String(value)]),
    );
    return { subject, authorized: socket.authorized };
  };

  /** Why a trusted client certificate does not belong to this CSO and station, if it does not. */
  const subjectProblem = (certificate: ClientCertificate, chargeBoxId: string) => {
    const { O: organization = '', CN: commonName = '' } = certificate.subject;
    if (tls?.csoName !== undefined && !organization.includes(tls.csoName)) {
      return `its O (${organization}) does not name the CSO ${tls.csoName}`;
    }
    if (tls?.stationIdInCommonName === true && !commonName.includes(chargeBoxId)) {
      return `its CN (${commonName}) does not contain the station id`;
    }
    return undefined;
  };

  const upgrade = (req: IncomingMessage, socket: Duplex, head: Buffer) => {
    const url = requestUrl(req);
    const match = url === undefined ? null : /^\/ocpp\/([^/?]+)$/.exec(url.pathname);
    if (match?.[1] === undefined) {
      stats.refused += 1;
      socket.end('HTTP/1.1 404 Not Found\r\n\r\n');
      return;
    }
    const chargeBoxId = decodeSegment(match[1]);
    if (chargeBoxId === undefined) {
      stats.refused += 1;
      refuseUpgrade(socket, '400 Bad Request');
      return;
    }
    const clientCertificate = clientCertificateOf(req);
    // A trusted client certificate authenticates the station instead of a password (profile 3).
    const certified = clientCertificate?.authorized === true;
    // ... once it belongs to this CSO and this station; else the connection ends (A00.FR.407).
    const problem = certified ? subjectProblem(clientCertificate, chargeBoxId) : undefined;
    if (problem !== undefined) {
      stats.refused += 1;
      warn(`${chargeBoxId}: client certificate refused: ${problem}`);
      socket.end('HTTP/1.1 401 Unauthorized\r\n\r\n');
      return;
    }
    if (
      (!certified && !passwordOk(chargeBoxId, req.headers.authorization)) ||
      (options.authorize !== undefined &&
        !options.authorize(chargeBoxId, req.headers.authorization))
    ) {
      stats.refused += 1;
      socket.end('HTTP/1.1 401 Unauthorized\r\n\r\n');
      return;
    }
    wss.handleUpgrade(req, socket, head, (ws) => {
      // An invalid or oversized frame closes this station's connection, never the process.
      ws.on('error', (error) => warn(`${chargeBoxId}: ${error.message}`));
      const messages = messageSetForSubprotocol(ws.protocol);
      if (messages === undefined) {
        stats.refused += 1;
        ws.close(
          1002,
          `${OCPP16_SUBPROTOCOL}, ${OCPP201_SUBPROTOCOL} or ${OCPP21_SUBPROTOCOL} subprotocol required`,
        );
        return;
      }
      const connection = createConnection(ws, chargeBoxId, req.headers, clientCertificate, {
        ...context,
        handlers: handlersFor[messages.version],
        messages,
      });
      // One connection per station id: a new one replaces the old, which is closed, so a
      // command never goes to a connection the station has left (or that someone else opened).
      const previous = connections.get(chargeBoxId);
      connections.set(chargeBoxId, connection);
      if (previous !== undefined) previous.close();
      stats.opened += 1;
      stats.connected += 1;
      ws.on('close', () => {
        stats.closed += 1;
        stats.connected -= 1;
        if (connections.get(chargeBoxId) === connection) connections.delete(chargeBoxId);
      });
      listeners.forEach((listener) => listener());
    });
  };
  server.on('upgrade', guardUpgrade(upgrade, warn));

  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(port, host, () => resolve());
  });
  const { port: boundPort } = server.address() as AddressInfo;

  return {
    url: `${tls === undefined ? 'ws' : 'wss'}://${host}:${boundPort}/ocpp`,
    waitForConnection(chargeBoxId, timeoutMs = 2000, previous) {
      return waitUntil(
        () => {
          const current = connections.get(chargeBoxId);
          return current === previous ? undefined : current;
        },
        (listener) => {
          listeners.add(listener);
          return () => listeners.delete(listener);
        },
        timeoutMs,
        `a connection from ${chargeBoxId}`,
      );
    },
    disconnect(chargeBoxId) {
      const connection = connections.get(chargeBoxId);
      if (connection === undefined) return false;
      connection.close();
      return true;
    },
    setReply(chargeBoxId, action, reply, times) {
      overrides.set(`${chargeBoxId} ${action}`, {
        reply,
        ...(times !== undefined && { remaining: times }),
      });
    },
    clearReplies() {
      overrides.clear();
    },
    setAutoStart(chargeBoxId, idToken) {
      if (idToken === undefined) autoStarts.delete(chargeBoxId);
      else autoStarts.set(chargeBoxId, { ...idToken });
    },
    stats() {
      return { ...stats, callsReceived: { ...stats.callsReceived } };
    },
    setSite: (id, site) => siteLoad.setSite(id, site),
    site: (id) => siteLoad.site(id),
    deleteSite: (id) => siteLoad.deleteSite(id),
    setPayments: (id, stations, settings) => payments.setSite(id, stations, settings),
    payments: (id) => payments.site(id),
    setAccount: (account) => payments.setAccount(account),
    async stop() {
      siteLoad.stop();
      for (const client of wss.clients) client.terminate();
      await new Promise<void>((resolve) => wss.close(() => resolve()));
      await new Promise<void>((resolve, reject) =>
        server.close((error) => (error ? reject(error) : resolve())),
      );
    },
  };
}
