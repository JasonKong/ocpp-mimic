import { describe, expect, it } from 'vitest';
import type { CaseResult } from './pack.js';
import {
  adversarialJson,
  adversarialJunit,
  adversarialLine,
  adversarialMarkdown,
  adversarialSummary,
  verdictCounts,
  type AdversarialRun,
} from './report.js';

const result = (patch: Partial<CaseResult>): CaseResult => ({
  id: 'case',
  title: 'A case',
  checks: 'threat model 1.1',
  severity: 'high',
  verdict: 'pass',
  summary: 'The CSMS did the right thing.',
  evidence: ['→ [2,"a","Heartbeat",{}]', '← [3,"a",{}]'],
  durationMs: 12,
  ...patch,
});
const run: AdversarialRun = {
  csmsUrl: 'ws://127.0.0.1:9100/ocpp',
  version: '2.0.1',
  tool: '0.5.0',
  startedAt: '2026-11-29T00:00:00.000Z',
  results: [
    result({ id: 'good' }),
    result({ id: 'bad', verdict: 'fail', summary: 'Both stayed open | <b>' }),
    result({
      id: 'seen',
      verdict: 'observed',
      evidence: Array.from({ length: 45 }, (_, i) => `line ${i}`),
    }),
    result({ id: 'n-a', verdict: 'skipped', evidence: [] }),
  ],
};

describe('the adversarial report', () => {
  it('counts verdicts and writes one line per case', () => {
    expect(verdictCounts(run.results)).toEqual({ pass: 1, fail: 1, observed: 1, skipped: 1 });
    expect(adversarialSummary(run)).toBe('1 passed, 1 failed, 1 observed, 1 skipped');
    expect(adversarialLine(run.results[1]!)).toBe('FAIL      bad: Both stayed open | <b>');
  });

  it('writes Markdown with a table first and each case evidence after', () => {
    const md = adversarialMarkdown(run);
    expect(md).toContain('- CSMS: `ws://127.0.0.1:9100/ocpp`, OCPP 2.0.1');
    expect(md).toContain(
      '| FAIL | high | A case (`bad`) | threat model 1.1 | Both stayed open \\| <b> |',
    );
    expect(md).toContain('### A case (`seen`): OBSERVED');
    expect(md).toContain('line 39');
    expect(md).not.toContain('line 40');
    expect(md).toContain('5 more lines in the JSON report.');
    expect(md).toContain('No frames.');
  });

  it('keeps what a CSMS sends inside its cell and its code block', () => {
    const md = adversarialMarkdown({
      ...run,
      results: [
        result({
          id: 'hostile',
          summary: 'ends with a backslash \\| <i>',
          evidence: ['← [4,"a","GenericError","```\\n# Not a heading",{}]'],
        }),
      ],
    });
    // The backslash is escaped too, so it cannot unescape the pipe after it.
    expect(md).toContain('| ends with a backslash \\\\\\| <i> |');
    // Three backticks in a frame get a fence of four around them.
    expect(md).toContain('````text\n← [4,"a","GenericError","```');
    expect(md).toMatch(/# Not a heading",\{\}\]\n````\n/);
  });

  it('keeps everything in the JSON report', () => {
    const json = JSON.parse(adversarialJson(run)) as AdversarialRun & { counts: object };
    expect(json.counts).toEqual({ pass: 1, fail: 1, observed: 1, skipped: 1 });
    expect(json.results[2]?.evidence).toHaveLength(45);
  });

  it('writes JUnit: a failure, a skip, and what the CSMS did in the output', () => {
    const xml = adversarialJunit(run);
    expect(xml).toContain('tests="4" failures="1" skipped="1"');
    expect(xml).toContain('<failure message="Both stayed open | &lt;b&gt;"/>');
    expect(xml).toContain('<skipped message="The CSMS did the right thing."/>');
    expect(xml).toContain('<system-out>OBSERVED: The CSMS did the right thing.');
  });
});
