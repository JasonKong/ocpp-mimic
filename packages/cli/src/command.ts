import { parseArgs } from 'node:util';
import { parseDuration } from '@ocpp-mimic/core';
import {
  DEFAULT_ALLOWED_CSMS,
  DEFAULT_MAX_FRAME_BYTES,
  DEFAULT_PORT,
  isCsmsAllowEntry,
} from '@ocpp-mimic/engine';

export interface ServeCommand {
  kind: 'serve';
  port: number;
  host: string;
  /** SQLite file for station state; omitted = nothing persisted. */
  store?: string;
  /** Records kept per station (default 1000). */
  recordLimit?: number;
  /** Charging sessions kept per station (default 20). */
  sessionsPerStation?: number;
  /** Push metrics over OTLP/HTTP here. */
  otlpEndpoint?: string;
  otlpHeaders?: Record<string, string>;
  /** Extra persona directories. */
  personas: string[];
  /** CSMS URL prefixes stations may connect to, on top of loopback. */
  allowCsms: string[];
  /** Required on the API; main falls back to OCPP_MIMIC_API_TOKEN. */
  apiToken?: string;
  /** The built-in CSMS's control API token, for remote starts through it. */
  csmsApiToken?: string;
  /** The largest frame a station accepts from its CSMS, in bytes. */
  maxFrameBytes?: number;
  /** Directories the API may name PEM files in, besides the test PKI. */
  certDirs?: string[];
}

export interface RunCommand {
  kind: 'run';
  /** Scenario files and directories. */
  paths: string[];
  /** Overrides every scenario's csms. */
  csms?: string;
  vars: Record<string, string>;
  /** Default scenario timeout in milliseconds. */
  timeoutMs?: number;
  bail: boolean;
  /** Where to write the JUnit XML report. */
  junit?: string;
  /** Where to write each scenario's frames as a JSONL log. */
  logDir?: string;
  personas: string[];
  allowCsms: string[];
}

export interface ImportCommand {
  kind: 'import';
  files: string[];
  /** The mapping file; without it the input is ocpp-mimic's own log format. */
  map?: string;
  /** Mask: by default for mapped input, not for ocpp-mimic's own. */
  mask?: boolean;
  salt?: string;
  saltFile?: string;
  /** Output file; standard output without it. */
  out?: string;
}

export interface ReplayCommand {
  kind: 'replay';
  log: string;
  station?: string;
  csms?: string;
  persona?: string;
  speed?: number;
  maxGapMs?: number;
  compare?: 'status' | 'strict' | 'none';
  /** A BootNotification before a log that starts mid-session (default auto). */
  boot?: 'auto' | 'always' | 'never';
  /** Write the scenario (frames inline) here instead of running it. */
  write?: string;
  personas: string[];
  allowCsms: string[];
}

export interface CalibrateCommand {
  kind: 'calibrate';
  logs: string[];
  /** Only these stations (all of the logs' stations otherwise). */
  stations: string[];
  name?: string;
  extends?: string;
  /** Persona file; standard output without it. */
  out?: string;
  /** Markdown report of what was derived. */
  report?: string;
}

/** `ocpp-mimic samples <dir>`: copy the samples there. */
export interface SamplesCommand {
  kind: 'samples';
  target: string;
}

export type ClientCertificateMode = 'none' | 'optional' | 'required';

export interface CsmsCommand {
  kind: 'csms';
  port: number;
  host: string;
  /** Answer delay range in milliseconds. */
  delay?: { minMs: number; maxMs: number };
  /** Heartbeat interval in seconds, given in BootNotification answers. */
  heartbeatInterval: number;
  /** idTags starting with this are Invalid; empty = all accepted. */
  unknownPrefix: string;
  /** Basic Auth password every station must present. */
  password?: string;
  /** PEM file paths for wss://. */
  tls?: {
    cert: string;
    key: string;
    ca?: string;
    clientCertificates: ClientCertificateMode;
    csoName?: string;
    stationIdInCommonName?: boolean;
  };
  /** How often to print a status line, in milliseconds; 0 = never. */
  statusMs: number;
  /** A reference tariff (JSON file) to price 2.0.1 sessions with. */
  tariff?: string;
  /** Send that tariff to 2.1 stations as their default tariff after each accepted boot. */
  installTariff?: boolean;
  /** Required on the control API; main falls back to OCPP_MIMIC_API_TOKEN. */
  apiToken?: string;
  /** The largest frame accepted from a station, in bytes. */
  maxFrameBytes?: number;
}

export interface DemoCommand {
  kind: 'demo';
  /** The engine's port, for its API and the Web UI. */
  port: number;
  /** The built-in CSMS's port. */
  csmsPort: number;
  /** Where the engine listens (default 127.0.0.1); the CSMS stays on loopback. */
  host: string;
  /** Required on the engine's API; main falls back to OCPP_MIMIC_API_TOKEN. */
  apiToken?: string;
}

export interface LoadCommand {
  kind: 'load';
  /** The load plan file. */
  plan: string;
  csms?: string;
  durationMs?: number;
  reportDir?: string;
  junit?: string;
  /** Serve the API and Web UI here while running. */
  port?: number;
  /** The Web UI build to serve with --port; set by main. */
  webRoot?: string;
  recordLimit?: number;
  logDir?: string;
  otlpEndpoint?: string;
  otlpHeaders?: Record<string, string>;
  personas: string[];
  allowCsms: string[];
  /** Required on the API served with --port; main falls back to OCPP_MIMIC_API_TOKEN. */
  apiToken?: string;
}

export interface AdversarialCommand {
  kind: 'adversarial';
  /** The CSMS to test; without it, a built-in CSMS on loopback. */
  csms?: string;
  ocpp: '1.6' | '2.0.1' | '2.1';
  /** Two station ids the CSMS knows. */
  stations: [string, string];
  password?: string;
  idToken?: string;
  /** Only these cases. */
  cases: string[];
  reportDir?: string;
  junit?: string;
  timeoutMs?: number;
  allowCsms: string[];
}

export interface PrecertCommand {
  kind: 'precert';
  /** precert.yaml; without it, the pack against the built-in CSMS. */
  config?: string;
  /** A person makes the CSMS act, told what to do; no driver. */
  interactive: boolean;
  /** Only these test cases (`TC_B_01`). */
  cases: string[];
  reportDir?: string;
  junit?: string;
  logDir?: string;
  allowCsms: string[];
}

export type Command =
  | AdversarialCommand
  | PrecertCommand
  | ServeCommand
  | RunCommand
  | CsmsCommand
  | ImportCommand
  | ReplayCommand
  | CalibrateCommand
  | SamplesCommand
  | LoadCommand
  | DemoCommand
  | { kind: 'version' }
  | { kind: 'help' }
  | { kind: 'error'; message: string };

/** Default port of `ocpp-mimic csms`; the M4 load plans use it. */
export const DEFAULT_CSMS_PORT = 9100;

export const USAGE = `Usage: ocpp-mimic <command> [options]

Commands:
  serve                  Start the engine, its HTTP API and the Web UI
  run <file|dir>...      Run scenario files (directories are searched for
                         .yaml / .yml files)
  csms                   Run the built-in test CSMS on its own, e.g. as the
                         target of a load test
  import <file>...       Turn logs into ocpp-mimic's log format, masked
  replay <log>           Replay a station's log against a CSMS and compare
                         its answers with the log's
  calibrate <log>...     Derive a persona from logs of stations of one model
  load <plan>            Run a load plan and judge its thresholds
  samples <dir>          Copy the sample personas, scenarios, load plans,
                         import mappings, logs and the precert pack into <dir>
  demo                   Start the built-in CSMS and the engine together and
                         open the Web UI's interactive Demo page
  adversarial            Test a CSMS with stations that misbehave on purpose
                         and write a report (only a CSMS you may test)
  precert [config]       Rehearse OCA's CSMS test cases against a CSMS with the
                         pre-certification pack (default: the built-in CSMS)

Options for serve:
  --port <number>        Port for the HTTP API (default ${DEFAULT_PORT})
  --host <host>          Interface to bind (default 127.0.0.1)
  --store <file>         SQLite file that keeps stations across restarts
                         (default: nothing is kept)
  --record-limit <n>     Messages and log lines kept per station for the
                         Web UI and API (0 keeps none). Default: 200,000
                         shared, 1000 per station up to 200 stations
  --sessions-per-station <n>
                         Charging sessions kept per station, with their
                         frames (default 20)
  --otlp-endpoint <url>  Push metrics to an OpenTelemetry collector over
                         OTLP/HTTP (default: OTEL_EXPORTER_OTLP_ENDPOINT)
  --otlp-header <k=v>    Header for the OTLP export; repeat for more
  --api-token <token>    Require Authorization: Bearer <token> on the API,
                         /metrics and events; the Web UI asks for it (default:
                         OCPP_MIMIC_API_TOKEN)
  --csms-api-token <t>   Token of the built-in CSMS's control API, for remote
                         starts (default: OCPP_MIMIC_CSMS_API_TOKEN)

Options for run:
  --csms <url>           Run every scenario against this CSMS instead of its
                         own csms (builtin or a ws:// / wss:// URL)
  --var <NAME=value>     Template variable; repeat for more
  --timeout <duration>   Timeout for scenarios without their own (default 5m)
  --bail                 Stop after the first scenario that does not pass
  --junit <file>         Also write a JUnit XML report to <file>
  --log-dir <dir>        Write each scenario's frames to <dir> as JSONL logs

Options for import (output on standard output unless -o):
  --map <file>           Mapping for JSONL, CSV or log lines (without it the
                         input is ocpp-mimic's own log format)
  --mask / --no-mask     Mask identifiers (default: on for mapped input)
  --salt <text>          Salt for the pseudonyms (or --salt-file, or the
                         OCPP_MIMIC_MASK_SALT variable; random otherwise)
  --salt-file <file>     Read the salt from a file
  -o, --out <file>       Write the log to <file>

Options for load:
  --csms <url>           Run against this CSMS instead of the plan's
  --duration <d>         Run this long instead of the plan's duration
  --report-dir <dir>     Write report.json and report.md there
  --junit <file>         Also write a JUnit XML report (a test case per threshold)
  --port <number>        Also serve the API, the Web UI and /metrics there
  --record-limit <n>     Records kept per station for the Web UI (default 10)
  --log-dir <dir>        Stream every frame to <dir>/frames.jsonl
  --otlp-endpoint <url>, --otlp-header <k=v>
                         Push metrics over OTLP/HTTP, as for serve
  --api-token <token>    Require it on the API served with --port, as for serve

Options for replay:
  --station <id>         The log's station, when it has several
  --csms <url>           The CSMS to replay against (default builtin)
  --persona <id>         Persona of the replay station (default
                         generic-<the log's OCPP version>)
  --speed <n>            Divide the recorded gaps by <n> (default 1)
  --max-gap <d>          Longest wait between two frames (default 30s)
  --compare <mode>       status (default), strict or none
  --boot <mode>          auto (default): boot first when the log starts
                         mid-session; always; or never
  --write <file>         Write the scenario, frames inline, instead of running

Options for calibrate:
  --station <id>         Only this station; repeat for more
  --name <id>            The persona's id (default: <model>-calibrated)
  --extends <id>         The persona it extends (default
                         generic-<the logs' OCPP version>)
  -o, --out <file>       Write the persona there (default: standard output)
  --report <file>        Write what was derived, with samples, as Markdown

Options for serve, run, load and replay:
  --personas <dir>       Extra persona directory; repeat for more
  --allow-csms <url>     Also allow this CSMS address: its host, its port and
                         path if it names them; repeat for more (default:
                         ${DEFAULT_ALLOWED_CSMS.slice(0, 2).join(', ')}, ...)

Options for demo (the CSMS listens on 127.0.0.1 only):
  --port <number>        Port for the engine and the Web UI (default ${DEFAULT_PORT})
  --csms-port <number>   Port for the built-in CSMS (default ${DEFAULT_CSMS_PORT})
  --host <host>          Interface the engine binds (default 127.0.0.1), e.g.
                         0.0.0.0 in a container
  --api-token <token>    Require Authorization: Bearer <token> on the engine's
                         API and events; the Web UI asks for it (default:
                         OCPP_MIMIC_API_TOKEN)
  --max-frame <bytes>    The largest OCPP frame a station accepts from its CSMS
                         (default ${DEFAULT_MAX_FRAME_BYTES}); a larger one closes the connection
  --cert-dir <dir>       A directory the API may name PEM files in (station
                         security); repeat for more. test-pki:<file> always works

Options for adversarial (exit 1 when a case fails):
  --csms <url>           The CSMS to test, allowed by --allow-csms (default: a
                         built-in CSMS on loopback)
  --ocpp <version>       1.6, 2.0.1 or 2.1 (default 1.6)
  --station <id>         A station id the CSMS knows; give two (default
                         ADVERSARIAL-1 and ADVERSARIAL-2)
  --password <password>  The stations' Basic Auth password
  --id-token <token>     A token the CSMS accepts (default ADVERSARIAL)
  --case <id>            Only this case; repeat for more
  --report-dir <dir>     Write adversarial.md and adversarial.json there
  --junit <file>         Write a JUnit report
  --timeout <d>          How long to wait for an answer (default 3s)

Options for precert (exit 1 when a test case fails; config: see
scenarios/precert/builtin.yaml):
  --interactive          You make the CSMS send each command; ocpp-mimic says
                         which and waits for it (no driver needed)
  --case <id>            Only this test case, such as TC_B_01; repeat for more
  --report-dir <dir>     Write precert.md and precert.json there
  --junit <file>         Write a JUnit report
  --log-dir <dir>        Write each scenario's frames to <dir>
  --allow-csms <url>     Also allow this CSMS address (a CSMS beyond this machine)

Options for csms (stations connect to ws://<host>:<port>/ocpp/<id>):
  --port <number>        Port to listen on (default ${DEFAULT_CSMS_PORT})
  --host <host>          Interface to bind (default 127.0.0.1)
  --delay <d>[-<d>]      Answer every station request after this delay, or a
                         random one in the range, e.g. 50ms or 20ms-100ms
  --heartbeat-interval <seconds>
                         Interval given in BootNotification answers (default 60)
  --unknown-prefix <s>   idTags starting with <s> are Invalid (default
                         UNKNOWN-; an empty string accepts every idTag)
  --password <password>  Basic Auth password every station must present
  --tls-cert <file>      Serve wss:// with this certificate (PEM) ...
  --tls-key <file>       ... and its private key (PEM)
  --tls-ca <file>        CA (PEM) that client certificates must be signed by
  --client-certificates <none|optional|required>
                         Ask stations for a client certificate (default none)
  --cso-name <name>      Refuse a client certificate whose subject O does not
                         contain this CSO name
  --station-id-in-cn     Refuse a client certificate whose subject CN does not
                         contain the station id
  --status <duration>    Print a status line this often (default 60s; 0: never)
  --tariff <file>        Price 2.0.1 sessions with this reference tariff (a
                         2.1 TariffType as JSON; energy prices by time of day
                         in UTC): totalCost in TransactionEvent answers and
                         CostUpdated each minute
  --install-tariff       Also send it to 2.1 stations as their default tariff
                         (SetDefaultTariff) after each accepted boot
  --api-token <token>    Require Authorization: Bearer <token> on the control
                         API (default: OCPP_MIMIC_API_TOKEN)
  --max-frame <bytes>    The largest OCPP frame accepted from a station (default
                         ${DEFAULT_MAX_FRAME_BYTES}); a larger one closes the connection

  -v, --version          Print the version
  -h, --help             Print this help`;

const OPTIONS = {
  port: { type: 'string' },
  'csms-port': { type: 'string' },
  host: { type: 'string' },
  store: { type: 'string' },
  personas: { type: 'string', multiple: true },
  'allow-csms': { type: 'string', multiple: true },
  csms: { type: 'string' },
  var: { type: 'string', multiple: true },
  timeout: { type: 'string' },
  bail: { type: 'boolean' },
  junit: { type: 'string' },
  delay: { type: 'string' },
  'heartbeat-interval': { type: 'string' },
  'unknown-prefix': { type: 'string' },
  password: { type: 'string' },
  'tls-cert': { type: 'string' },
  'tls-key': { type: 'string' },
  'tls-ca': { type: 'string' },
  'client-certificates': { type: 'string' },
  'cso-name': { type: 'string' },
  'station-id-in-cn': { type: 'boolean' },
  tariff: { type: 'string' },
  'install-tariff': { type: 'boolean' },
  status: { type: 'string' },
  'log-dir': { type: 'string' },
  station: { type: 'string', multiple: true },
  name: { type: 'string' },
  extends: { type: 'string' },
  report: { type: 'string' },
  persona: { type: 'string' },
  speed: { type: 'string' },
  'max-gap': { type: 'string' },
  compare: { type: 'string' },
  boot: { type: 'string' },
  write: { type: 'string' },
  'record-limit': { type: 'string' },
  'max-frame': { type: 'string' },
  ocpp: { type: 'string' },
  'id-token': { type: 'string' },
  case: { type: 'string', multiple: true },
  'cert-dir': { type: 'string', multiple: true },
  'sessions-per-station': { type: 'string' },
  'otlp-endpoint': { type: 'string' },
  'otlp-header': { type: 'string', multiple: true },
  map: { type: 'string' },
  mask: { type: 'boolean' },
  'no-mask': { type: 'boolean' },
  salt: { type: 'string' },
  'salt-file': { type: 'string' },
  out: { type: 'string', short: 'o' },
  duration: { type: 'string' },
  'report-dir': { type: 'string' },
  'api-token': { type: 'string' },
  interactive: { type: 'boolean' },
  'csms-api-token': { type: 'string' },
  version: { type: 'boolean', short: 'v' },
  help: { type: 'boolean', short: 'h' },
} as const;

type OptionName = keyof typeof OPTIONS;
type Values = ReturnType<typeof parseArgs<{ options: typeof OPTIONS }>>['values'];

/** Each command and the options it takes. */
export const COMMANDS = {
  adversarial: [
    'csms',
    'ocpp',
    'station',
    'password',
    'id-token',
    'case',
    'report-dir',
    'junit',
    'timeout',
    'allow-csms',
  ],
  serve: [
    'port',
    'host',
    'store',
    'record-limit',
    'sessions-per-station',
    'otlp-endpoint',
    'otlp-header',
    'personas',
    'allow-csms',
    'api-token',
    'csms-api-token',
    'max-frame',
    'cert-dir',
  ],
  run: ['csms', 'var', 'timeout', 'bail', 'junit', 'log-dir', 'personas', 'allow-csms'],
  precert: ['interactive', 'case', 'report-dir', 'junit', 'log-dir', 'allow-csms'],
  csms: [
    'port',
    'host',
    'delay',
    'heartbeat-interval',
    'unknown-prefix',
    'password',
    'tls-cert',
    'tls-key',
    'tls-ca',
    'client-certificates',
    'cso-name',
    'station-id-in-cn',
    'status',
    'tariff',
    'install-tariff',
    'api-token',
    'max-frame',
  ],
  import: ['map', 'mask', 'no-mask', 'salt', 'salt-file', 'out'],
  calibrate: ['station', 'name', 'extends', 'out', 'report'],
  replay: [
    'station',
    'csms',
    'persona',
    'speed',
    'max-gap',
    'compare',
    'boot',
    'write',
    'personas',
    'allow-csms',
  ],
  samples: [],
  demo: ['port', 'csms-port', 'host', 'api-token'],
  load: [
    'csms',
    'duration',
    'report-dir',
    'junit',
    'port',
    'record-limit',
    'log-dir',
    'otlp-endpoint',
    'otlp-header',
    'personas',
    'allow-csms',
    'api-token',
  ],
} as const satisfies Record<string, readonly OptionName[]>;

type CommandName = keyof typeof COMMANDS;

const error = (message: string): Command => ({ kind: 'error', message });

export function parseCommand(argv: readonly string[]): Command {
  try {
    const { values, positionals } = parseArgs({
      args: [...argv],
      allowPositionals: true,
      options: OPTIONS,
    });

    if (values.version) return { kind: 'version' };
    const [name, ...rest] = positionals;
    if (values.help || name === undefined) return { kind: 'help' };
    if (!(name in COMMANDS)) return error(`Unknown command: ${name}`);
    const command = name as CommandName;

    // An option of another command is named as such.
    const allowed: readonly string[] = COMMANDS[command];
    for (const option of Object.keys(values)) {
      if (option === 'version' || option === 'help' || allowed.includes(option)) continue;
      const owners = Object.entries(COMMANDS)
        .filter(([, options]) => (options as readonly string[]).includes(option))
        .map(([owner]) => owner);
      const list =
        owners.length > 1 ? `${owners.slice(0, -1).join(', ')} and ${owners.at(-1)}` : owners[0];
      return error(`--${option} is an option of ${list}`);
    }

    const badPrefix = values['allow-csms']?.find((prefix) => !isCsmsAllowEntry(prefix));
    if (badPrefix !== undefined) {
      return error(
        `--allow-csms needs a ws:// or wss:// address without user info, got ${badPrefix}`,
      );
    }
    if (command === 'adversarial') return parseAdversarial(rest, values);
    if (command === 'precert') {
      if (rest.length > 1) return error(`Unexpected argument: ${rest[1]}`);
      const bad = (values.case ?? []).find((c) => !/^TC_[A-Z]_\d+$/.test(c));
      if (bad !== undefined)
        return error(`--case takes a test case id such as TC_B_01, got ${bad}`);
      return {
        kind: 'precert',
        ...(rest[0] !== undefined && { config: rest[0] }),
        interactive: values.interactive === true,
        cases: values.case ?? [],
        ...(values['report-dir'] !== undefined && { reportDir: values['report-dir'] }),
        ...(values.junit !== undefined && { junit: values.junit }),
        ...(values['log-dir'] !== undefined && { logDir: values['log-dir'] }),
        allowCsms: values['allow-csms'] ?? [],
      };
    }
    if (command === 'run') return parseRun(rest, values);
    if (command === 'import') return parseImport(rest, values);
    if (command === 'replay') return parseReplay(rest, values);
    if (command === 'calibrate') return parseCalibrate(rest, values);
    if (command === 'load') return parseLoad(rest, values);
    if (command === 'samples') {
      if (rest.length !== 1)
        return error('samples needs one directory, e.g. ocpp-mimic samples samples');
      return { kind: 'samples', target: rest[0]! };
    }
    if (rest.length > 0) return error(`Unexpected argument: ${rest[0]}`);
    if (command === 'csms') return parseCsms(values);
    if (command === 'demo') {
      const port = parsePort(values.port, DEFAULT_PORT);
      if (port === undefined) return error(`Invalid port: ${values.port}`);
      const csmsPort = parsePort(values['csms-port'], DEFAULT_CSMS_PORT);
      if (csmsPort === undefined) return error(`Invalid port: ${values['csms-port']}`);
      if (csmsPort === port && port !== 0) return error('--port and --csms-port must differ');
      return {
        kind: 'demo',
        port,
        csmsPort,
        host: values.host ?? '127.0.0.1',
        ...(tokenOptions(values).apiToken !== undefined && {
          apiToken: tokenOptions(values).apiToken,
        }),
      };
    }

    const port = parsePort(values.port, DEFAULT_PORT);
    if (port === undefined) return error(`Invalid port: ${values.port}`);
    const recordLimit =
      values['record-limit'] === undefined ? undefined : Number(values['record-limit']);
    if (recordLimit !== undefined && !(Number.isInteger(recordLimit) && recordLimit >= 0)) {
      return error(`--record-limit needs a whole number, got ${values['record-limit']}`);
    }
    const perStation =
      values['sessions-per-station'] === undefined
        ? undefined
        : Number(values['sessions-per-station']);
    if (perStation !== undefined && !(Number.isInteger(perStation) && perStation >= 1)) {
      return error(
        `--sessions-per-station needs a whole number from 1, got ${values['sessions-per-station']}`,
      );
    }
    const maxFrame = maxFrameOf(values);
    if (typeof maxFrame === 'string') return error(maxFrame);
    return {
      kind: 'serve',
      port,
      host: values.host ?? '127.0.0.1',
      ...(values.store !== undefined && { store: values.store }),
      ...(recordLimit !== undefined && { recordLimit }),
      ...(perStation !== undefined && { sessionsPerStation: perStation }),
      ...otlpOptions(values),
      personas: values.personas ?? [],
      allowCsms: values['allow-csms'] ?? [],
      ...tokenOptions(values),
      ...(maxFrame !== undefined && { maxFrameBytes: maxFrame }),
      ...(values['cert-dir'] !== undefined && { certDirs: values['cert-dir'] }),
    };
  } catch (caught) {
    return error(caught instanceof Error ? caught.message : String(caught));
  }
}

/** `--api-token` and `--csms-api-token`; empty values count as none. */
function tokenOptions(values: Values): { apiToken?: string; csmsApiToken?: string } {
  const apiToken = values['api-token'];
  const csmsApiToken = values['csms-api-token'];
  return {
    ...(apiToken !== undefined && apiToken !== '' && { apiToken }),
    ...(csmsApiToken !== undefined && csmsApiToken !== '' && { csmsApiToken }),
  };
}

/** `--otlp-endpoint` and `--otlp-header`, checked; throws a readable Error. */
function otlpOptions(values: Values): {
  otlpEndpoint?: string;
  otlpHeaders?: Record<string, string>;
} {
  const endpoint = values['otlp-endpoint'];
  const headers: Record<string, string> = {};
  for (const entry of values['otlp-header'] ?? []) {
    const at = entry.indexOf('=');
    if (at <= 0) throw new Error(`--otlp-header needs name=value, got ${entry}`);
    headers[entry.slice(0, at)] = entry.slice(at + 1);
  }
  if (endpoint === undefined) {
    if (Object.keys(headers).length > 0) throw new Error('--otlp-header needs --otlp-endpoint');
    return {};
  }
  if (!/^https?:\/\/\S+$/.test(endpoint)) {
    throw new Error(`--otlp-endpoint needs an http:// or https:// URL, got ${endpoint}`);
  }
  return {
    otlpEndpoint: endpoint,
    ...(Object.keys(headers).length > 0 && { otlpHeaders: headers }),
  };
}

function parsePort(value: string | undefined, fallback: number): number | undefined {
  const port = value === undefined ? fallback : Number(value);
  return Number.isInteger(port) && port >= 0 && port <= 65535 ? port : undefined;
}

function parseRun(paths: string[], values: Values): Command {
  if (paths.length === 0) return error('run needs a scenario file or directory');
  if (
    values.csms !== undefined &&
    values.csms !== 'builtin' &&
    !/^wss?:\/\/\S+$/.test(values.csms)
  ) {
    return error(`--csms must be builtin or a ws:// or wss:// URL, got ${values.csms}`);
  }
  const vars: Record<string, string> = {};
  for (const entry of values.var ?? []) {
    const match = /^([A-Za-z_][A-Za-z0-9_]*)=(.*)$/s.exec(entry);
    if (match === null || match[1] === 'env') {
      return error(`--var needs NAME=value, got ${entry}`);
    }
    vars[match[1] ?? ''] = match[2] ?? '';
  }
  let timeoutMs: number | undefined;
  if (values.timeout !== undefined) {
    timeoutMs = parseDuration(values.timeout);
    if (timeoutMs === undefined || timeoutMs <= 0) {
      return error(`--timeout needs a duration such as 30s or 5m, got ${values.timeout}`);
    }
  }
  return {
    kind: 'run',
    paths,
    ...(values.csms !== undefined && { csms: values.csms }),
    vars,
    ...(timeoutMs !== undefined && { timeoutMs }),
    bail: values.bail ?? false,
    ...(values.junit !== undefined && { junit: values.junit }),
    ...(values['log-dir'] !== undefined && { logDir: values['log-dir'] }),
    personas: values.personas ?? [],
    allowCsms: values['allow-csms'] ?? [],
  };
}

function parseImport(files: string[], values: Values): Command {
  if (files.length === 0) return error('import needs a log file');
  if (values.mask && values['no-mask']) return error('--mask and --no-mask contradict each other');
  if (values.salt !== undefined && values['salt-file'] !== undefined) {
    return error('give --salt or --salt-file, not both');
  }
  return {
    kind: 'import',
    files,
    ...(values.map !== undefined && { map: values.map }),
    ...(values.mask === true && { mask: true }),
    ...(values['no-mask'] === true && { mask: false }),
    ...(values.salt !== undefined && { salt: values.salt }),
    ...(values['salt-file'] !== undefined && { saltFile: values['salt-file'] }),
    ...(values.out !== undefined && { out: values.out }),
  };
}

function parseAdversarial(rest: string[], values: Values): Command {
  if (rest.length > 0) return error(`Unexpected argument: ${rest[0]}`);
  if (values.csms !== undefined && !/^wss?:\/\/\S+$/.test(values.csms)) {
    return error(`--csms must be a ws:// or wss:// URL, got ${values.csms}`);
  }
  const ocpp = values.ocpp ?? '1.6';
  if (ocpp !== '1.6' && ocpp !== '2.0.1' && ocpp !== '2.1') {
    return error(`--ocpp must be 1.6, 2.0.1 or 2.1, got ${ocpp}`);
  }
  const given = values.station ?? [];
  if (given.length !== 0 && given.length !== 2) {
    return error('adversarial takes two --station ids the CSMS knows, or none');
  }
  const stations: [string, string] =
    given.length === 2 ? [given[0]!, given[1]!] : ['ADVERSARIAL-1', 'ADVERSARIAL-2'];
  if (stations[0] === stations[1]) return error('the two --station ids must differ');
  let timeoutMs: number | undefined;
  if (values.timeout !== undefined) {
    timeoutMs = parseDuration(values.timeout);
    if (timeoutMs === undefined || timeoutMs <= 0) {
      return error(`--timeout needs a duration such as 3s, got ${values.timeout}`);
    }
  }
  return {
    kind: 'adversarial',
    ...(values.csms !== undefined && { csms: values.csms }),
    ocpp,
    stations,
    ...(values.password !== undefined && { password: values.password }),
    ...(values['id-token'] !== undefined && { idToken: values['id-token'] }),
    cases: values.case ?? [],
    ...(values['report-dir'] !== undefined && { reportDir: values['report-dir'] }),
    ...(values.junit !== undefined && { junit: values.junit }),
    ...(timeoutMs !== undefined && { timeoutMs }),
    allowCsms: values['allow-csms'] ?? [],
  };
}

function parseCalibrate(logs: string[], values: Values): Command {
  if (logs.length === 0) return error('calibrate needs a log file');
  return {
    kind: 'calibrate',
    logs,
    stations: values.station ?? [],
    ...(values.name !== undefined && { name: values.name }),
    ...(values.extends !== undefined && { extends: values.extends }),
    ...(values.out !== undefined && { out: values.out }),
    ...(values.report !== undefined && { report: values.report }),
  };
}

function parseReplay(rest: string[], values: Values): Command {
  const [log, extra] = rest;
  if (log === undefined) return error('replay needs a log file');
  if ((values.station?.length ?? 0) > 1) return error('replay takes one --station');
  if (extra !== undefined) return error(`Unexpected argument: ${extra}`);
  if (
    values.csms !== undefined &&
    values.csms !== 'builtin' &&
    !/^wss?:\/\/\S+$/.test(values.csms)
  ) {
    return error(`--csms must be builtin or a ws:// or wss:// URL, got ${values.csms}`);
  }
  const speed = values.speed === undefined ? undefined : Number(values.speed);
  if (speed !== undefined && !(speed > 0))
    return error(`--speed needs a number above 0, got ${values.speed}`);
  const maxGapMs = values['max-gap'] === undefined ? undefined : parseDuration(values['max-gap']);
  if (values['max-gap'] !== undefined && maxGapMs === undefined) {
    return error(`--max-gap needs a duration such as 10s, got ${values['max-gap']}`);
  }
  const compare = values.compare;
  if (compare !== undefined && compare !== 'status' && compare !== 'strict' && compare !== 'none') {
    return error(`--compare must be status, strict or none, got ${compare}`);
  }
  const boot = values.boot;
  if (boot !== undefined && boot !== 'auto' && boot !== 'always' && boot !== 'never') {
    return error(`--boot must be auto, always or never, got ${boot}`);
  }
  return {
    kind: 'replay',
    log,
    ...(values.station?.length === 1 && { station: values.station[0] }),
    ...(values.csms !== undefined && { csms: values.csms }),
    ...(values.persona !== undefined && { persona: values.persona }),
    ...(speed !== undefined && { speed }),
    ...(maxGapMs !== undefined && { maxGapMs }),
    ...(compare !== undefined && { compare }),
    ...(boot !== undefined && { boot }),
    ...(values.write !== undefined && { write: values.write }),
    personas: values.personas ?? [],
    allowCsms: values['allow-csms'] ?? [],
  };
}

function parseLoad(rest: string[], values: Values): Command {
  const [plan, extra] = rest;
  if (plan === undefined) return error('load needs a load plan file');
  if (extra !== undefined) return error(`Unexpected argument: ${extra}`);
  if (
    values.csms !== undefined &&
    values.csms !== 'builtin' &&
    !/^wss?:\/\/\S+$/.test(values.csms)
  ) {
    return error(`--csms must be builtin or a ws:// or wss:// URL, got ${values.csms}`);
  }
  let durationMs: number | undefined;
  if (values.duration !== undefined) {
    durationMs = parseDuration(values.duration);
    if (durationMs === undefined || durationMs <= 0) {
      return error(`--duration needs a duration such as 10m, got ${values.duration}`);
    }
  }
  let port: number | undefined;
  if (values.port !== undefined) {
    port = parsePort(values.port, 0);
    if (port === undefined) return error(`Invalid port: ${values.port}`);
  }
  const recordLimit =
    values['record-limit'] === undefined ? undefined : Number(values['record-limit']);
  if (recordLimit !== undefined && !(Number.isInteger(recordLimit) && recordLimit >= 0)) {
    return error(`--record-limit needs a whole number, got ${values['record-limit']}`);
  }
  return {
    kind: 'load',
    plan,
    ...(values.csms !== undefined && { csms: values.csms }),
    ...(durationMs !== undefined && { durationMs }),
    ...(values['report-dir'] !== undefined && { reportDir: values['report-dir'] }),
    ...(values.junit !== undefined && { junit: values.junit }),
    ...(port !== undefined && { port }),
    ...(recordLimit !== undefined && { recordLimit }),
    ...(values['log-dir'] !== undefined && { logDir: values['log-dir'] }),
    ...otlpOptions(values),
    personas: values.personas ?? [],
    allowCsms: values['allow-csms'] ?? [],
    // Only --api-token is allowed for load, so tokenOptions gives at most that.
    ...tokenOptions(values),
  };
}

/** `50ms`, or a range `20ms-100ms`; durations without a unit are milliseconds. */
export function parseDelay(value: string): { minMs: number; maxMs: number } | undefined {
  const match = /^([^-]+)(?:-([^-]+))?$/.exec(value.trim());
  if (match === null) return undefined;
  const ms = (text: string) => {
    const number = Number(text);
    return Number.isFinite(number) ? number : parseDuration(text);
  };
  const minMs = ms(match[1] ?? '');
  const maxMs = match[2] === undefined ? minMs : ms(match[2]);
  if (minMs === undefined || maxMs === undefined || minMs < 0 || maxMs < minMs) return undefined;
  return { minMs, maxMs };
}

/** --max-frame: whole bytes from 1 KiB; undefined when absent, a problem when invalid. */
function maxFrameOf(values: Values): number | undefined | string {
  const text = values['max-frame'];
  if (text === undefined) return undefined;
  const bytes = Number(text);
  return Number.isInteger(bytes) && bytes >= 1024
    ? bytes
    : `--max-frame needs a number of bytes from 1024, got ${text}`;
}

function parseCsms(values: Values): Command {
  const port = parsePort(values.port, DEFAULT_CSMS_PORT);
  if (port === undefined) return error(`Invalid port: ${values.port}`);

  let delay: { minMs: number; maxMs: number } | undefined;
  if (values.delay !== undefined) {
    delay = parseDelay(values.delay);
    if (delay === undefined) {
      return error(`--delay needs a duration or a range such as 20ms-100ms, got ${values.delay}`);
    }
  }

  const heartbeatInterval =
    values['heartbeat-interval'] === undefined ? 60 : Number(values['heartbeat-interval']);
  if (!Number.isInteger(heartbeatInterval) || heartbeatInterval <= 0) {
    return error(`--heartbeat-interval needs whole seconds, got ${values['heartbeat-interval']}`);
  }

  const statusMs =
    values.status === undefined ? 60_000 : values.status === '0' ? 0 : parseDuration(values.status);
  if (statusMs === undefined || statusMs < 0) {
    return error(`--status needs a duration such as 30s, got ${values.status}`);
  }

  const mode = values['client-certificates'] ?? 'none';
  if (mode !== 'none' && mode !== 'optional' && mode !== 'required') {
    return error(`--client-certificates must be none, optional or required, got ${mode}`);
  }
  const cert = values['tls-cert'];
  const key = values['tls-key'];
  if ((cert === undefined) !== (key === undefined)) {
    return error('--tls-cert and --tls-key go together');
  }
  if (cert === undefined && (values['tls-ca'] !== undefined || mode !== 'none')) {
    return error('--tls-ca and --client-certificates need --tls-cert and --tls-key');
  }
  if (
    mode === 'none' &&
    (values['cso-name'] !== undefined || values['station-id-in-cn'] === true)
  ) {
    return error(
      '--cso-name and --station-id-in-cn need --client-certificates optional or required',
    );
  }
  if (values['install-tariff'] === true && values.tariff === undefined) {
    return error('--install-tariff needs --tariff');
  }
  const maxFrame = maxFrameOf(values);
  if (typeof maxFrame === 'string') return error(maxFrame);

  return {
    kind: 'csms',
    port,
    host: values.host ?? '127.0.0.1',
    ...(delay !== undefined && { delay }),
    heartbeatInterval,
    unknownPrefix: values['unknown-prefix'] ?? 'UNKNOWN-',
    ...(values.password !== undefined && { password: values.password }),
    ...(cert !== undefined &&
      key !== undefined && {
        tls: {
          cert,
          key,
          ...(values['tls-ca'] !== undefined && { ca: values['tls-ca'] }),
          clientCertificates: mode,
          ...(values['cso-name'] !== undefined && { csoName: values['cso-name'] }),
          ...(values['station-id-in-cn'] === true && { stationIdInCommonName: true }),
        },
      }),
    statusMs,
    ...(values.tariff !== undefined && { tariff: values.tariff }),
    ...(values['install-tariff'] === true && { installTariff: true }),
    ...tokenOptions(values),
    ...(maxFrame !== undefined && { maxFrameBytes: maxFrame }),
  };
}
