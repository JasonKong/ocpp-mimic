/**
 * `ocpp-mimic adversarial`: runs the adversarial pack against a CSMS (or, by
 * default, a built-in CSMS on loopback), prints a line per case, and writes
 * the Markdown, JSON and JUnit reports. Exit 1 when a case fails, 2 when the
 * CSMS may not be tested.
 */
import { mkdir, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { VERSION } from '@ocpp-mimic/core';
import {
  adversarialJson,
  adversarialJunit,
  adversarialLine,
  adversarialMarkdown,
  adversarialSummary,
  DEFAULT_ALLOWED_CSMS,
  runAdversarial,
  startBuiltinCsms,
  type AdversarialRun,
  type BuiltinCsms,
} from '@ocpp-mimic/engine';
import type { AdversarialCommand } from './command.js';

export interface AdversarialIo {
  out: (line: string) => void;
  err: (line: string) => void;
}

const console_: AdversarialIo = { out: (l) => console.log(l), err: (l) => console.error(l) };

export async function runAdversarialCommand(
  command: AdversarialCommand,
  io: AdversarialIo = console_,
): Promise<number> {
  let csms: BuiltinCsms | undefined;
  try {
    let url = command.csms;
    if (url === undefined) {
      // What the pack does to it is the point: its warnings would only repeat the report.
      csms = await startBuiltinCsms({ keepFrames: false, onWarning: () => {} });
      url = csms.url;
      io.out(`Testing a built-in CSMS on ${url}`);
    } else {
      io.out(`Testing ${url}: only a CSMS you run or may test`);
    }
    const startedAt = new Date().toISOString();
    let results;
    try {
      results = await runAdversarial({
        csmsUrl: url,
        version: command.ocpp,
        stations: command.stations,
        ...(command.password !== undefined && { password: command.password }),
        ...(command.idToken !== undefined && { idToken: command.idToken }),
        ...(command.timeoutMs !== undefined && { timeoutMs: command.timeoutMs }),
        ...(command.cases.length > 0 && { only: command.cases }),
        allowedCsms: [...DEFAULT_ALLOWED_CSMS, ...command.allowCsms],
        onResult: (result) => io.out(adversarialLine(result)),
      });
    } catch (error) {
      io.err(error instanceof Error ? error.message : String(error));
      return 2;
    }
    if (command.cases.length > 0 && results.length === 0) {
      io.err(`No case is called ${command.cases.join(', ')}`);
      return 2;
    }
    const run: AdversarialRun = {
      csmsUrl: url,
      version: command.ocpp,
      tool: VERSION,
      startedAt,
      results,
    };
    io.out('');
    io.out(adversarialSummary(run));
    if (command.reportDir !== undefined) {
      await mkdir(command.reportDir, { recursive: true });
      await writeFile(join(command.reportDir, 'adversarial.md'), adversarialMarkdown(run));
      await writeFile(join(command.reportDir, 'adversarial.json'), adversarialJson(run));
      io.out(
        `Reports written to ${join(command.reportDir, 'adversarial.md')} and adversarial.json`,
      );
    }
    if (command.junit !== undefined) {
      await mkdir(dirname(command.junit), { recursive: true });
      await writeFile(command.junit, adversarialJunit(run));
      io.out(`JUnit report written to ${command.junit}`);
    }
    return results.some((r) => r.verdict === 'fail') ? 1 : 0;
  } finally {
    await csms?.stop();
  }
}
