/**
 * `ocpp-mimic precert [config]`: runs the pre-certification pack against a
 * CSMS (by default the built-in one), prints a line per scenario and a
 * summary per certification profile, and writes the Markdown, JSON and JUnit
 * reports. Exit 1 when a test case fails, 2 when the setup is wrong.
 */
import { mkdir, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import {
  formatScenarioResult,
  loadPrecertConfig,
  loadPrecertDriver,
  precertByTestCase,
  precertMarkdown,
  runPrecert,
  toJUnit,
  type CsmsOperator,
  type PrecertResult,
} from '@ocpp-mimic/engine';
import type { PrecertCommand } from './command.js';
import { samplesRoot } from './paths.js';

export interface PrecertIo {
  out: (line: string) => void;
  err: (line: string) => void;
  /** Interactive mode: tells the operator what to make the CSMS do. Default: print it. */
  operator?: CsmsOperator;
}

const console_: PrecertIo = { out: (l) => console.log(l), err: (l) => console.error(l) };

/** The pack: the package's samples/precert, or scenarios/precert in the repository. */
export function precertPackDir(): string {
  return join(samplesRoot(), 'precert');
}

export async function runPrecertCommand(
  command: PrecertCommand,
  io: PrecertIo = console_,
  packDir: string = precertPackDir(),
): Promise<number> {
  const configFile = command.config ?? join(packDir, 'builtin.yaml');
  const loaded = await loadPrecertConfig(configFile);
  if (!loaded.ok) {
    for (const problem of loaded.problems) io.err(problem);
    return 2;
  }
  const config = loaded.config;
  let driverName = 'the operator';
  let options: Parameters<typeof runPrecert>[0] = {
    config,
    packDir,
    only: command.cases,
    allowCsms: command.allowCsms,
    ...(command.logDir !== undefined && { logDir: command.logDir }),
  };
  if (command.interactive) {
    const operator: CsmsOperator =
      io.operator ?? ((instruction) => io.out(`\n>>> ${instruction}\n    (waiting for it)`));
    options = { ...options, operator };
  } else {
    if (config.driver === undefined) {
      io.err(`${configFile}: give a driver, or run with --interactive to act on the CSMS yourself`);
      return 2;
    }
    const driver = await loadPrecertDriver(config.driver, packDir, config.directory);
    if (!driver.ok) {
      for (const problem of driver.problems) io.err(problem);
      return 2;
    }
    driverName = `the ${driver.driver.name} driver`;
    options = { ...options, driver: driver.driver };
  }
  const target = config.csms === 'builtin' ? 'the built-in CSMS' : config.csms;
  io.out(
    `Rehearsing OCPP ${config.ocpp} CSMS test cases against ${target}, commands by ${driverName}`,
  );
  if (config.csms !== 'builtin') io.out('Only a CSMS you run or may test.');
  const startedAt = Date.now();
  let results: PrecertResult[];
  try {
    results = await runPrecert({
      ...options,
      onResult: (result) => {
        for (const line of formatScenarioResult(result)) io.out(line);
      },
    });
  } catch (error) {
    io.err(error instanceof Error ? error.message : String(error));
    return 2;
  }
  const rows = precertByTestCase(results);
  io.out('');
  for (const profile of [...new Set(rows.map((r) => r.profile))]) {
    const of = rows.filter((r) => r.profile === profile);
    const passed = of.filter((r) => r.status === 'passed').length;
    io.out(`${profile}: ${passed} of ${of.length} test cases passed`);
  }
  if (results.length === 0) io.out('No scenario matched.');
  if (command.reportDir !== undefined) {
    await mkdir(command.reportDir, { recursive: true });
    await writeFile(
      join(command.reportDir, 'precert.md'),
      precertMarkdown(results, config, driverName),
    );
    await writeFile(
      join(command.reportDir, 'precert.json'),
      `${JSON.stringify({ csms: config.csms, ocpp: config.ocpp, driver: driverName, testCases: rows, scenarios: results }, null, 2)}\n`,
    );
    io.out(`Reports in ${command.reportDir}`);
  }
  if (command.junit !== undefined) {
    const profiles = [...new Set(results.map((r) => r.profile))];
    const xml = toJUnit({
      files: profiles.map((profile) => ({
        file: profile,
        results: results.filter((r) => r.profile === profile),
      })),
      passed: results.filter((r) => r.status === 'passed').length,
      failed: results.filter((r) => r.status === 'failed').length,
      errors: results.filter((r) => r.status === 'error').length,
      durationMs: Date.now() - startedAt,
    });
    await mkdir(dirname(command.junit), { recursive: true });
    await writeFile(command.junit, xml);
  }
  return results.every((r) => r.status === 'passed') && results.length > 0 ? 0 : 1;
}
