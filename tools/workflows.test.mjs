// Checks the GitHub workflows for setups that fail on the runner: node --test tools/workflows.test.mjs
import assert from 'node:assert/strict';
import { readdirSync, readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';

const dir = join(dirname(fileURLToPath(import.meta.url)), '..', '.github', 'workflows');

/** Each job of a workflow file, as its name and its lines (two-space job keys under `jobs:`). */
export function jobsOf(text) {
  const lines = text.split('\n');
  const start = lines.findIndex((l) => /^jobs:\s*$/.test(l));
  if (start < 0) return [];
  const jobs = [];
  for (const line of lines.slice(start + 1)) {
    if (/^\S/.test(line)) break;
    const key = /^ {2}([A-Za-z0-9_-]+):\s*$/.exec(line);
    if (key) jobs.push({ name: key[1], text: '' });
    else if (jobs.length > 0) jobs[jobs.length - 1].text += `${line}\n`;
  }
  return jobs;
}

/**
 * A job that checks out the repository and sets up Node.js without pnpm must
 * turn off setup-node's package manager cache: setup-node reads
 * `packageManager` (pnpm) from package.json and fails to find pnpm.
 */
export function cacheProblem(job) {
  const checksOut = job.text.includes('actions/checkout@');
  const setsUpNode = job.text.includes('actions/setup-node@');
  const hasPnpm = job.text.includes('pnpm/action-setup@');
  return checksOut && setsUpNode && !hasPnpm && !/package-manager-cache:\s*false/.test(job.text)
    ? `${job.name}: sets up Node.js without pnpm, so it needs "package-manager-cache: false"`
    : undefined;
}

describe('the workflows', () => {
  it('turn off the pnpm cache in jobs that set up Node.js without pnpm', () => {
    const problems = readdirSync(dir)
      .filter((f) => /\.ya?ml$/.test(f))
      .flatMap((f) =>
        jobsOf(readFileSync(join(dir, f), 'utf8'))
          .map(cacheProblem)
          .filter((p) => p !== undefined)
          .map((p) => `${f} ${p}`),
      );
    assert.deepEqual(problems, []);
  });

  it('find such a job', () => {
    const [npm] = jobsOf(
      [
        'jobs:',
        '  npm:',
        '    steps:',
        '      - uses: actions/checkout@v5',
        '      - uses: actions/setup-node@v5',
        '        with:',
        '          node-version: 24',
        '',
      ].join('\n'),
    );
    assert.match(cacheProblem(npm) ?? '', /npm: .*package-manager-cache: false/);
    assert.equal(
      cacheProblem({ name: 'npm', text: `${npm.text}          package-manager-cache: false\n` }),
      undefined,
    );
    assert.equal(
      cacheProblem({ name: 'ci', text: `${npm.text}      - uses: pnpm/action-setup@v4\n` }),
      undefined,
    );
  });
});
