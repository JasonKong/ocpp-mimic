import { describe, expect, it } from 'vitest';
import { parseCommand } from './command.js';

describe('parseCommand', () => {
  it('starts the engine on the default port and loopback interface', () => {
    expect(parseCommand(['serve'])).toEqual({
      kind: 'serve',
      port: 7300,
      host: '127.0.0.1',
      personas: [],
      allowCsms: [],
    });
  });

  it('takes --port and --host', () => {
    expect(parseCommand(['serve', '--port', '9000', '--host', '0.0.0.0'])).toEqual({
      kind: 'serve',
      port: 9000,
      host: '0.0.0.0',
      personas: [],
      allowCsms: [],
    });
  });

  it('takes a store file, extra persona directories and allowed CSMS prefixes', () => {
    expect(
      parseCommand([
        'serve',
        '--store',
        'state.db',
        '--personas',
        './personas',
        '--personas',
        './more',
        '--allow-csms',
        'wss://csms.example.com',
      ]),
    ).toEqual({
      kind: 'serve',
      port: 7300,
      host: '127.0.0.1',
      store: 'state.db',
      personas: ['./personas', './more'],
      allowCsms: ['wss://csms.example.com'],
    });
    expect(parseCommand(['serve', '--record-limit', '0'])).toMatchObject({ recordLimit: 0 });
    expect(parseCommand(['serve', '--sessions-per-station', '5'])).toMatchObject({
      sessionsPerStation: 5,
    });
    expect(parseCommand(['serve', '--sessions-per-station', '0'])).toMatchObject({ kind: 'error' });
    expect(
      parseCommand([
        'serve',
        '--otlp-endpoint',
        'http://localhost:4318',
        '--otlp-header',
        'x-key=v=1',
      ]),
    ).toMatchObject({ otlpEndpoint: 'http://localhost:4318', otlpHeaders: { 'x-key': 'v=1' } });
    expect(parseCommand(['serve', '--otlp-endpoint', 'localhost:4318'])).toMatchObject({
      kind: 'error',
    });
    expect(parseCommand(['serve', '--otlp-header', 'a=b'])).toMatchObject({ kind: 'error' });
    expect(parseCommand(['serve', '--record-limit', 'lots'])).toMatchObject({ kind: 'error' });
    expect(parseCommand(['serve', '--allow-csms', 'csms.example.com'])).toMatchObject({
      kind: 'error',
    });
    expect(parseCommand(['serve', '--allow-csms', 'ws://a@csms.example.com'])).toMatchObject({
      kind: 'error',
    });
  });

  it('takes --max-frame for serve and csms, in bytes from 1024', () => {
    expect(parseCommand(['serve', '--max-frame', '4194304'])).toMatchObject({
      kind: 'serve',
      maxFrameBytes: 4194304,
    });
    expect(parseCommand(['csms', '--max-frame', '1024'])).toMatchObject({
      kind: 'csms',
      maxFrameBytes: 1024,
    });
    expect(parseCommand(['serve'])).not.toHaveProperty('maxFrameBytes');
    for (const bad of ['1023', '1.5', '4MiB', '-1']) {
      expect(parseCommand(['csms', '--max-frame', bad])).toMatchObject({ kind: 'error' });
    }
    expect(parseCommand(['run', 'x.yaml', '--max-frame', '4096'])).toMatchObject({ kind: 'error' });
  });

  it('takes API tokens for serve, load and csms, and only there', () => {
    expect(
      parseCommand(['serve', '--api-token', 'engine-secret', '--csms-api-token', 'csms-secret']),
    ).toMatchObject({ kind: 'serve', apiToken: 'engine-secret', csmsApiToken: 'csms-secret' });
    expect(parseCommand(['serve', '--api-token', ''])).not.toHaveProperty('apiToken');
    expect(parseCommand(['csms', '--api-token', 'csms-secret'])).toMatchObject({
      kind: 'csms',
      apiToken: 'csms-secret',
    });
    expect(parseCommand(['load', 'plan.yaml', '--port', '0', '--api-token', 't'])).toMatchObject({
      kind: 'load',
      apiToken: 't',
    });
    expect(parseCommand(['run', 'x.yaml', '--api-token', 't'])).toMatchObject({ kind: 'error' });
    expect(parseCommand(['csms', '--csms-api-token', 't'])).toMatchObject({ kind: 'error' });
  });

  it('parses samples with one directory', () => {
    expect(parseCommand(['samples', 'my-samples'])).toEqual({
      kind: 'samples',
      target: 'my-samples',
    });
    expect(parseCommand(['samples'])).toMatchObject({ kind: 'error' });
    expect(parseCommand(['samples', 'a', 'b'])).toMatchObject({ kind: 'error' });
    expect(parseCommand(['samples', 'a', '--port', '1'])).toMatchObject({ kind: 'error' });
  });

  it('rejects a port that is not a valid number', () => {
    expect(parseCommand(['serve', '--port', 'abc'])).toMatchObject({ kind: 'error' });
    expect(parseCommand(['serve', '--port', '70000'])).toMatchObject({ kind: 'error' });
  });

  it('rejects unknown commands and options', () => {
    expect(parseCommand(['launch'])).toEqual({ kind: 'error', message: 'Unknown command: launch' });
    expect(parseCommand(['serve', '--nope'])).toMatchObject({ kind: 'error' });
  });

  it('parses run with its options', () => {
    expect(
      parseCommand([
        'run',
        'scenarios/regression',
        'extra.yaml',
        '--csms',
        'ws://localhost:9000/ocpp',
        '--var',
        'TAG=TAG-1',
        '--var',
        'URL=http://x/?a=b',
        '--timeout',
        '2m',
        '--bail',
        '--junit',
        'reports/junit.xml',
        '--personas',
        'scenarios/personas',
        '--allow-csms',
        'wss://csms.example.com',
      ]),
    ).toEqual({
      kind: 'run',
      paths: ['scenarios/regression', 'extra.yaml'],
      csms: 'ws://localhost:9000/ocpp',
      vars: { TAG: 'TAG-1', URL: 'http://x/?a=b' },
      timeoutMs: 120_000,
      bail: true,
      junit: 'reports/junit.xml',
      personas: ['scenarios/personas'],
      allowCsms: ['wss://csms.example.com'],
    });
    expect(parseCommand(['run', 'a.yaml'])).toEqual({
      kind: 'run',
      paths: ['a.yaml'],
      vars: {},
      bail: false,
      personas: [],
      allowCsms: [],
    });
  });

  it('rejects bad run arguments and options that belong to the other command', () => {
    expect(parseCommand(['run'])).toEqual({
      kind: 'error',
      message: 'run needs a scenario file or directory',
    });
    expect(parseCommand(['run', 'a.yaml', '--var', 'oops'])).toEqual({
      kind: 'error',
      message: '--var needs NAME=value, got oops',
    });
    expect(parseCommand(['run', 'a.yaml', '--timeout', 'soon'])).toMatchObject({ kind: 'error' });
    expect(parseCommand(['run', 'a.yaml', '--csms', 'http://x'])).toMatchObject({ kind: 'error' });
    expect(parseCommand(['run', 'a.yaml', '--port', '1'])).toEqual({
      kind: 'error',
      message: '--port is an option of serve, csms, demo and load',
    });
    expect(parseCommand(['serve', '--delay', '1s'])).toEqual({
      kind: 'error',
      message: '--delay is an option of csms',
    });
    expect(parseCommand(['serve', '--bail'])).toEqual({
      kind: 'error',
      message: '--bail is an option of run',
    });
  });

  it('starts the demo on the engine and CSMS ports, which must differ', () => {
    expect(parseCommand(['demo'])).toEqual({
      kind: 'demo',
      port: 7300,
      csmsPort: 9100,
      host: '127.0.0.1',
    });
    expect(parseCommand(['demo', '--port', '8300', '--csms-port', '9300'])).toEqual({
      kind: 'demo',
      port: 8300,
      csmsPort: 9300,
      host: '127.0.0.1',
    });
    // In a container: the engine on every interface, with a token.
    expect(parseCommand(['demo', '--host', '0.0.0.0', '--api-token', 's3cret'])).toEqual({
      kind: 'demo',
      port: 7300,
      csmsPort: 9100,
      host: '0.0.0.0',
      apiToken: 's3cret',
    });
    expect(parseCommand(['demo', '--csms-port', '7300'])).toMatchObject({
      kind: 'error',
      message: '--port and --csms-port must differ',
    });
    expect(parseCommand(['demo', '--store', 'x.db'])).toMatchObject({
      kind: 'error',
      message: '--store is an option of serve',
    });
  });

  it('runs the built-in CSMS on port 9100 by default', () => {
    expect(parseCommand(['csms'])).toEqual({
      kind: 'csms',
      port: 9100,
      host: '127.0.0.1',
      heartbeatInterval: 60,
      unknownPrefix: 'UNKNOWN-',
      statusMs: 60_000,
    });
  });

  it('parses csms with its options', () => {
    expect(
      parseCommand([
        'csms',
        '--port',
        '0',
        '--host',
        '0.0.0.0',
        '--delay',
        '20ms-100ms',
        '--heartbeat-interval',
        '300',
        '--unknown-prefix',
        '',
        '--password',
        'secret-password',
        '--tls-cert',
        'server.pem',
        '--tls-key',
        'server.key',
        '--tls-ca',
        'ca.pem',
        '--client-certificates',
        'required',
        '--status',
        '0',
      ]),
    ).toEqual({
      kind: 'csms',
      port: 0,
      host: '0.0.0.0',
      delay: { minMs: 20, maxMs: 100 },
      heartbeatInterval: 300,
      unknownPrefix: '',
      password: 'secret-password',
      tls: { cert: 'server.pem', key: 'server.key', ca: 'ca.pem', clientCertificates: 'required' },
      statusMs: 0,
    });
    const tlsArgs = ['csms', '--tls-cert', 's.pem', '--tls-key', 's.key', '--client-certificates'];
    expect(
      parseCommand([...tlsArgs, 'required', '--cso-name', 'Some CPO', '--station-id-in-cn']),
    ).toMatchObject({
      tls: { clientCertificates: 'required', csoName: 'Some CPO', stationIdInCommonName: true },
    });
    expect(parseCommand([...tlsArgs, 'none', '--cso-name', 'Some CPO'])).toMatchObject({
      kind: 'error',
      message: '--cso-name and --station-id-in-cn need --client-certificates optional or required',
    });
    expect(parseCommand(['csms', '--tariff', 'tariff.json', '--install-tariff'])).toMatchObject({
      tariff: 'tariff.json',
      installTariff: true,
    });
    expect(parseCommand(['csms', '--install-tariff'])).toMatchObject({
      kind: 'error',
      message: '--install-tariff needs --tariff',
    });
    expect(parseCommand(['csms', '--tariff', 'tariff.json'])).toMatchObject({
      tariff: 'tariff.json',
    });
    expect(parseCommand(['csms', '--delay', '50ms'])).toMatchObject({
      delay: { minMs: 50, maxMs: 50 },
    });
  });

  it('rejects bad csms options', () => {
    for (const args of [
      ['--delay', '100ms-20ms'],
      ['--delay', 'soon'],
      ['--heartbeat-interval', '1.5'],
      ['--status', 'often'],
      ['--client-certificates', 'maybe'],
      ['--tls-cert', 'server.pem'],
      ['--client-certificates', 'required'],
    ]) {
      expect(parseCommand(['csms', ...args]), args.join(' ')).toMatchObject({ kind: 'error' });
    }
    expect(parseCommand(['csms', 'extra'])).toEqual({
      kind: 'error',
      message: 'Unexpected argument: extra',
    });
  });

  it('parses import with its options, and run with --log-dir', () => {
    expect(
      parseCommand([
        'import',
        'a.csv',
        'b.csv',
        '--map',
        'm.yaml',
        '--salt',
        's',
        '-o',
        'out.jsonl',
      ]),
    ).toEqual({
      kind: 'import',
      files: ['a.csv', 'b.csv'],
      map: 'm.yaml',
      salt: 's',
      out: 'out.jsonl',
    });
    expect(parseCommand(['import', 'a.jsonl', '--mask', '--salt-file', 'salt.txt'])).toEqual({
      kind: 'import',
      files: ['a.jsonl'],
      mask: true,
      saltFile: 'salt.txt',
    });
    expect(parseCommand(['import', 'a.csv', '--map', 'm.yaml', '--no-mask'])).toMatchObject({
      mask: false,
    });
    expect(parseCommand(['import'])).toEqual({ kind: 'error', message: 'import needs a log file' });
    expect(parseCommand(['import', 'a', '--mask', '--no-mask'])).toMatchObject({ kind: 'error' });
    expect(parseCommand(['import', 'a', '--salt', 'x', '--salt-file', 'y'])).toMatchObject({
      kind: 'error',
    });
    expect(parseCommand(['run', 'a.yaml', '--log-dir', 'logs'])).toMatchObject({
      kind: 'run',
      logDir: 'logs',
    });
  });

  it('parses load with its options', () => {
    expect(parseCommand(['load', 'plan.yaml'])).toEqual({
      kind: 'load',
      plan: 'plan.yaml',
      personas: [],
      allowCsms: [],
    });
    expect(
      parseCommand([
        'load',
        'plan.yaml',
        '--csms',
        'builtin',
        '--duration',
        '2m',
        '--report-dir',
        'out',
        '--junit',
        'out/load.xml',
        '--port',
        '0',
        '--personas',
        'scenarios/personas',
      ]),
    ).toEqual({
      kind: 'load',
      plan: 'plan.yaml',
      csms: 'builtin',
      durationMs: 120_000,
      reportDir: 'out',
      junit: 'out/load.xml',
      port: 0,
      personas: ['scenarios/personas'],
      allowCsms: [],
    });
    expect(parseCommand(['load'])).toEqual({
      kind: 'error',
      message: 'load needs a load plan file',
    });
    expect(parseCommand(['load', 'p.yaml', '--duration', 'soon'])).toMatchObject({ kind: 'error' });
    expect(parseCommand(['load', 'p.yaml', '--bail'])).toEqual({
      kind: 'error',
      message: '--bail is an option of run',
    });
  });

  it('parses replay with its options', () => {
    expect(
      parseCommand([
        'replay',
        'log.jsonl',
        '--station',
        'CP1',
        '--csms',
        'ws://localhost:9000/ocpp',
        '--speed',
        '10',
        '--max-gap',
        '5s',
        '--compare',
        'strict',
        '--boot',
        'never',
        '--write',
        'r.yaml',
      ]),
    ).toEqual({
      kind: 'replay',
      log: 'log.jsonl',
      station: 'CP1',
      csms: 'ws://localhost:9000/ocpp',
      speed: 10,
      maxGapMs: 5000,
      compare: 'strict',
      boot: 'never',
      write: 'r.yaml',
      personas: [],
      allowCsms: [],
    });
    expect(parseCommand(['replay'])).toEqual({ kind: 'error', message: 'replay needs a log file' });
    for (const bad of [
      ['--speed', '0'],
      ['--max-gap', 'soon'],
      ['--compare', 'loose'],
      ['--boot', 'sometimes'],
    ]) {
      expect(parseCommand(['replay', 'l.jsonl', ...bad])).toMatchObject({ kind: 'error' });
    }
  });

  it('parses calibrate with its options', () => {
    expect(
      parseCommand([
        'calibrate',
        'a.jsonl',
        'b.jsonl',
        '--station',
        'CP1',
        '--station',
        'CP2',
        '--name',
        'vendor-x',
        '--extends',
        'generic-1.6',
        '-o',
        'p.yaml',
        '--report',
        'r.md',
      ]),
    ).toEqual({
      kind: 'calibrate',
      logs: ['a.jsonl', 'b.jsonl'],
      stations: ['CP1', 'CP2'],
      name: 'vendor-x',
      extends: 'generic-1.6',
      out: 'p.yaml',
      report: 'r.md',
    });
    expect(parseCommand(['calibrate'])).toEqual({
      kind: 'error',
      message: 'calibrate needs a log file',
    });
    expect(parseCommand(['replay', 'l.jsonl', '--station', 'a', '--station', 'b'])).toMatchObject({
      kind: 'error',
    });
  });

  it('prints help with no command, and the version with -v', () => {
    expect(parseCommand([])).toEqual({ kind: 'help' });
    expect(parseCommand(['-v'])).toEqual({ kind: 'version' });
  });
});

describe('precert', () => {
  it('reads the configuration and the options', () => {
    expect(parseCommand(['precert'])).toEqual({
      kind: 'precert',
      interactive: false,
      cases: [],
      allowCsms: [],
    });
    expect(
      parseCommand([
        'precert',
        'mine.yaml',
        '--interactive',
        '--case',
        'TC_B_01',
        '--report-dir',
        'out',
        '--junit',
        'out/precert.xml',
        '--log-dir',
        'logs',
      ]),
    ).toEqual({
      kind: 'precert',
      config: 'mine.yaml',
      interactive: true,
      cases: ['TC_B_01'],
      reportDir: 'out',
      junit: 'out/precert.xml',
      logDir: 'logs',
      allowCsms: [],
    });
    expect(parseCommand(['precert', '--case', 'B01'])).toMatchObject({
      kind: 'error',
      message: '--case takes a test case id such as TC_B_01, got B01',
    });
    expect(parseCommand(['precert', 'a.yaml', 'b.yaml'])).toMatchObject({ kind: 'error' });
  });
});
