/**
 * The adversarial pack's report: a line per case for the console, Markdown
 * for people (verdicts first, then each case's evidence), JSON for tools,
 * and JUnit for CI (a failed case is a failure, a skipped one is skipped, an
 * observed one passes with what the CSMS did in its output).
 */
import { escapeXml } from '../scenario/junit.js';
import type { CaseResult, Verdict } from './pack.js';

export interface AdversarialRun {
  csmsUrl: string;
  version: string;
  /** ocpp-mimic's version. */
  tool: string;
  startedAt: string;
  results: readonly CaseResult[];
}

const LABEL: Record<Verdict, string> = {
  pass: 'PASS',
  fail: 'FAIL',
  observed: 'OBSERVED',
  skipped: 'SKIPPED',
};
/** Evidence lines kept per case in the reports; the rest is counted. */
const EVIDENCE_LINES = 40;

export function verdictCounts(results: readonly CaseResult[]): Record<Verdict, number> {
  const counts: Record<Verdict, number> = { pass: 0, fail: 0, observed: 0, skipped: 0 };
  for (const result of results) counts[result.verdict] += 1;
  return counts;
}

/** One line per case, as the run goes. */
export const adversarialLine = (result: CaseResult) =>
  `${LABEL[result.verdict].padEnd(8)}  ${result.id}: ${result.summary}`;

export function adversarialSummary(run: AdversarialRun): string {
  const counts = verdictCounts(run.results);
  return `${counts.pass} passed, ${counts.fail} failed, ${counts.observed} observed, ${counts.skipped} skipped`;
}

/** Text a CSMS chose, made safe for a table cell: backslashes and pipes escaped, one line. */
const cell = (text: string) =>
  text.replace(/\\/g, '\\\\').replace(/\|/g, '\\|').replace(/\r?\n/g, ' ');
/** A code fence longer than any run of backticks in the lines, so they cannot close it. */
const fenceFor = (lines: readonly string[]) => {
  const longest = Math.max(
    0,
    ...lines.map((l) => Math.max(0, ...(l.match(/`+/g) ?? []).map((r) => r.length))),
  );
  return '`'.repeat(Math.max(3, longest + 1));
};
const shorten = (line: string) =>
  line.length > 400 ? `${line.slice(0, 400)}… (${line.length} characters)` : line;

export function adversarialMarkdown(run: AdversarialRun): string {
  const lines = [
    '# Adversarial pack report',
    '',
    `- CSMS: \`${run.csmsUrl}\`, OCPP ${run.version}`,
    `- ocpp-mimic ${run.tool}, ${run.startedAt}`,
    `- ${adversarialSummary(run)}`,
    '',
    'Pass: the CSMS did the safe thing. Fail: it did not. Observed: the specification leaves it open; read what the CSMS did and judge. Skipped: the case does not apply here.',
    '',
    '| Verdict | Severity | Case | Checks | What the CSMS did |',
    '| --- | --- | --- | --- | --- |',
    ...run.results.map(
      (r) =>
        `| ${LABEL[r.verdict]} | ${r.severity} | ${cell(r.title)} (\`${r.id}\`) | ${cell(r.checks)} | ${cell(r.summary)} |`,
    ),
    '',
    '## Evidence',
  ];
  for (const r of run.results) {
    lines.push('', `### ${r.title} (\`${r.id}\`): ${LABEL[r.verdict]}`, '', r.summary, '');
    if (r.evidence.length === 0) {
      lines.push('No frames.');
      continue;
    }
    const shown = r.evidence.slice(0, EVIDENCE_LINES).map(shorten);
    const fence = fenceFor(shown);
    lines.push(`${fence}text`, ...shown, fence);
    if (r.evidence.length > EVIDENCE_LINES)
      lines.push('', `${r.evidence.length - EVIDENCE_LINES} more lines in the JSON report.`);
  }
  return `${lines.join('\n')}\n`;
}

export function adversarialJson(run: AdversarialRun): string {
  return `${JSON.stringify({ ...run, counts: verdictCounts(run.results) }, null, 2)}\n`;
}

export function adversarialJunit(run: AdversarialRun): string {
  const counts = verdictCounts(run.results);
  const time = (ms: number) => (ms / 1000).toFixed(3);
  const total = run.results.reduce((sum, r) => sum + r.durationMs, 0);
  const lines = [
    '<?xml version="1.0" encoding="UTF-8"?>',
    `<testsuites name="ocpp-mimic adversarial" tests="${run.results.length}" failures="${counts.fail}" skipped="${counts.skipped}" time="${time(total)}">`,
    `  <testsuite name="adversarial OCPP ${escapeXml(run.version)}" tests="${run.results.length}" failures="${counts.fail}" skipped="${counts.skipped}" time="${time(total)}" timestamp="${escapeXml(run.startedAt)}">`,
  ];
  for (const r of run.results) {
    lines.push(
      `    <testcase name="${escapeXml(`${r.id}: ${r.title}`)}" classname="adversarial.${escapeXml(r.severity)}" time="${time(r.durationMs)}">`,
    );
    if (r.verdict === 'fail') lines.push(`      <failure message="${escapeXml(r.summary)}"/>`);
    if (r.verdict === 'skipped') lines.push(`      <skipped message="${escapeXml(r.summary)}"/>`);
    lines.push(
      `      <system-out>${escapeXml([`${LABEL[r.verdict]}: ${r.summary}`, ...r.evidence.slice(0, EVIDENCE_LINES).map(shorten)].join('\n'))}</system-out>`,
    );
    lines.push('    </testcase>');
  }
  lines.push('  </testsuite>', '</testsuites>');
  return `${lines.join('\n')}\n`;
}
