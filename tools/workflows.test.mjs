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

/** Actions referred to by anything but a full commit SHA (local actions and workflows aside). */
export function unpinnedActions(text) {
  return [...text.matchAll(/^\s*-?\s*uses:\s*([^\s#]+)/gm)]
    .map((match) => match[1])
    .filter((uses) => !uses.startsWith('./') && !uses.startsWith('docker://'))
    .filter((uses) => !/@[0-9a-f]{40}$/.test(uses));
}

/** Whether a workflow sets its default permissions at the top. */
export const setsPermissions = (text) => /^permissions:/m.test(text);

/**
 * Lines of `run:` scripts that paste workflow inputs or event text into the
 * script, where a crafted value becomes shell code; they belong in `env`.
 */
export function pastedIntoScripts(text) {
  const found = [];
  let block = undefined;
  for (const line of text.split('\n')) {
    const indent = line.length - line.trimStart().length;
    if (block !== undefined && line.trim() !== '' && indent <= block) block = undefined;
    const run = /^(\s*)(?:-\s*)?run:\s*(.*)$/.exec(line);
    if (run) {
      if (/^[|>]/.test(run[2])) block = run[1].length;
      else if (/\$\{\{\s*(inputs\.|github\.event\.|github\.head_ref)/.test(run[2]))
        found.push(line.trim());
      continue;
    }
    if (block !== undefined && /\$\{\{\s*(inputs\.|github\.event\.|github\.head_ref)/.test(line)) {
      found.push(line.trim());
    }
  }
  return found;
}

const workflows = () =>
  readdirSync(dir)
    .filter((f) => /\.ya?ml$/.test(f))
    .map((f) => ({ file: f, text: readFileSync(join(dir, f), 'utf8') }));

describe('the workflows', () => {
  it('pin every action to a commit SHA', () => {
    const found = workflows().flatMap(({ file, text }) =>
      unpinnedActions(text).map((uses) => `${file}: ${uses}`),
    );
    assert.deepEqual(found, []);
  });

  it('start read-only, with permissions set at the top', () => {
    const found = workflows()
      .filter(({ text }) => !setsPermissions(text))
      .map(({ file }) => file);
    assert.deepEqual(found, []);
  });

  it('pass inputs and event text to scripts through env', () => {
    const found = workflows().flatMap(({ file, text }) =>
      pastedIntoScripts(text).map((line) => `${file}: ${line}`),
    );
    assert.deepEqual(found, []);
  });

  it('find unpinned actions, missing permissions and pasted inputs', () => {
    const steps = [
      '    steps:',
      '      - uses: actions/checkout@v5',
      '      - uses: actions/setup-node@a0853c24544627f65ddf259abe73b1d18a591444 # v5.0.0',
      '      - uses: ./.github/actions/local',
      '  ci:',
      '    uses: ./.github/workflows/ci.yml',
    ].join('\n');
    assert.deepEqual(unpinnedActions(steps), ['actions/checkout@v5']);
    const jobOnly = 'on: push\njobs:\n  a:\n    permissions:\n      contents: read\n';
    assert.equal(setsPermissions(jobOnly), false);
    assert.equal(setsPermissions('on: push\npermissions:\n  contents: read\n'), true);
    const scripts = [
      '      - run: echo "${{ inputs.version }}"',
      '      - env:',
      '          VERSION: ${{ inputs.version }}',
      '        run: |',
      '          echo "$VERSION"',
      '          echo "${{ github.event.issue.title }}"',
      '      - with:',
      '          ref: v${{ inputs.version }}',
    ].join('\n');
    assert.deepEqual(pastedIntoScripts(scripts), [
      '- run: echo "${{ inputs.version }}"',
      'echo "${{ github.event.issue.title }}"',
    ]);
  });

  it('attest the release package and attach its sigstore bundle to the GitHub Release', () => {
    const release = readFileSync(join(dir, 'release.yml'), 'utf8');
    const job = jobsOf(release).find((j) => j.name === 'github-release');
    assert.ok(job, 'release.yml has a github-release job');
    assert.match(job.text, /id-token: write/);
    assert.match(job.text, /attestations: write/);
    assert.match(
      job.text,
      /attest-build-provenance@[0-9a-f]{40}[\s\S]*subject-path: release\/ocpp-mimic-\*\.tgz/,
    );
    assert.match(job.text, /BUNDLE: \$\{\{ steps\.attest\.outputs\.bundle-path \}\}/);
    assert.match(job.text, /gh release create[\s\S]*\.tgz\.sigstore\.json/);
  });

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
