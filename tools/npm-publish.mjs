#!/usr/bin/env node
// Publishes a release tarball to npm from the release workflow, and decides how:
//  - with NPM_TOKEN when the owner has set it, which the first version needs;
//  - else by trusted publishing (npm exchanges the workflow's OIDC identity for
//    a short-lived token) once the package is on npm, since a trusted publisher
//    can only be set up for a package that exists;
//  - else not at all, with a notice: the GitHub Release carries the package.
// A version already on npm is skipped, so a release can be re-run. A prerelease
// goes to the `next` dist-tag and a version older than `latest` to `previous`,
// so neither moves `latest`.
// Usage: node tools/npm-publish.mjs <release/ocpp-mimic-<version>.tgz> [--dry-run]
// --dry-run prints the plan and runs `npm publish --dry-run` instead.
import { spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, isAbsolute, join } from 'node:path';
import { pathToFileURL } from 'node:url';

export const PACKAGE = 'ocpp-mimic';
export const REGISTRY = 'https://registry.npmjs.org/';
/** The first npm CLI with trusted publishing. */
export const TRUSTED_NPM = '11.5.1';

/**
 * Compares two semantic versions by precedence (build metadata is ignored):
 * negative when a comes first, 0 when equal, positive when b comes first.
 */
export function compareVersions(a, b) {
  const split = (v) => {
    const [main, ...pre] = v.replace(/\+.*$/, '').split('-');
    return { core: main.split('.').map(Number), pre: pre.length ? pre.join('-').split('.') : [] };
  };
  const x = split(a);
  const y = split(b);
  for (let i = 0; i < 3; i++) {
    const d = (x.core[i] ?? 0) - (y.core[i] ?? 0);
    if (d !== 0) return d;
  }
  // A version without a prerelease comes after one with it.
  if (x.pre.length === 0 || y.pre.length === 0) return y.pre.length - x.pre.length;
  for (let i = 0; i < Math.max(x.pre.length, y.pre.length); i++) {
    const p = x.pre[i];
    const q = y.pre[i];
    if (p === undefined) return -1;
    if (q === undefined) return 1;
    const pn = /^\d+$/.test(p);
    const qn = /^\d+$/.test(q);
    if (pn && qn) {
      const d = Number(p) - Number(q);
      if (d !== 0) return d;
    } else if (pn !== qn) {
      return pn ? -1 : 1; // numeric identifiers come first
    } else if (p !== q) {
      return p < q ? -1 : 1;
    }
  }
  return 0;
}

/** The version in a release tarball's name, `ocpp-mimic-<version>.tgz`. */
export function versionOf(tarball) {
  return new RegExp(`^${PACKAGE}-(\\d+\\.\\d+\\.\\d+(?:[-+][0-9A-Za-z.+-]+)?)\\.tgz$`).exec(
    basename(tarball),
  )?.[1];
}

/**
 * Decides what to do with a version.
 * @param {object} state
 * @param {string} state.version the version to publish
 * @param {string[] | null} state.published the versions on npm, null when the package is not there
 * @param {string | undefined} state.latest the `latest` dist-tag
 * @param {boolean} state.hasToken whether NPM_TOKEN is set
 * @param {string} state.npmVersion the npm CLI's version
 * @returns {{ action: 'skip' | 'fail', reason: string } | { action: 'publish', auth: 'token' | 'trusted', tag: string }}
 */
export function planPublish({ version, published, latest, hasToken, npmVersion }) {
  if (published?.includes(version)) {
    return { action: 'skip', reason: `${PACKAGE} ${version} is already on npm.` };
  }
  const tag = version.includes('-')
    ? 'next'
    : latest !== undefined && compareVersions(version, latest) < 0
      ? 'previous'
      : 'latest';
  if (hasToken) return { action: 'publish', auth: 'token', tag };
  if (published === null) {
    return {
      action: 'skip',
      reason:
        `${PACKAGE} is not on npm yet, and trusted publishing can only be set up for a package ` +
        'that exists: the first version needs an NPM_TOKEN secret (see CONTRIBUTING.md). ' +
        'The package is attached to the GitHub Release only.',
    };
  }
  if (compareVersions(npmVersion, TRUSTED_NPM) < 0) {
    return {
      action: 'fail',
      reason: `Trusted publishing needs npm ${TRUSTED_NPM} or later; this runner has npm ${npmVersion}.`,
    };
  }
  return { action: 'publish', auth: 'trusted', tag };
}

/**
 * The arguments for `npm publish`. A relative tarball path gets a leading `./`:
 * npm reads `release/ocpp-mimic-0.4.0.tgz` as the GitHub repository
 * `release/ocpp-mimic-0.4.0.tgz`, not as a file.
 */
export function publishArgs(tarball, plan, { dryRun = false, userconfig } = {}) {
  const file = isAbsolute(tarball) || /^\.\.?[/\\]/.test(tarball) ? tarball : `./${tarball}`;
  const args = ['publish', file, '--access', 'public', '--tag', plan.tag];
  args.push('--registry', REGISTRY);
  if (userconfig !== undefined) args.push('--userconfig', userconfig);
  // Provenance needs the workflow's OIDC identity, which a dry run may not have.
  args.push(dryRun ? '--dry-run' : '--provenance');
  return args;
}

/** What the registry has: the versions and the `latest` tag, or null when the package is not there. */
function registryState() {
  const r = spawnSync(
    'npm',
    ['view', PACKAGE, 'versions', 'dist-tags', '--json', '--registry', REGISTRY],
    { encoding: 'utf8' },
  );
  if (r.status !== 0) {
    if (`${r.stdout}${r.stderr}`.includes('E404')) return { published: null, latest: undefined };
    throw new Error(`npm view ${PACKAGE} failed:\n${r.stderr || r.stdout}`);
  }
  const data = JSON.parse(r.stdout);
  const versions = data.versions ?? [];
  return {
    published: Array.isArray(versions) ? versions : [versions],
    latest: data['dist-tags']?.latest,
  };
}

function npmVersion() {
  const r = spawnSync('npm', ['--version'], { encoding: 'utf8' });
  if (r.status !== 0) throw new Error(`npm --version failed:\n${r.stderr}`);
  return r.stdout.trim();
}

function main(argv) {
  const dryRun = argv.includes('--dry-run');
  const tarball = argv.find((a) => !a.startsWith('--'));
  const version = tarball === undefined ? undefined : versionOf(tarball);
  if (version === undefined) {
    console.error(
      'usage: node tools/npm-publish.mjs <release/ocpp-mimic-<version>.tgz> [--dry-run]',
    );
    return 1;
  }
  const hasToken = (process.env.NPM_TOKEN ?? '') !== '';
  const plan = planPublish({ version, ...registryState(), hasToken, npmVersion: npmVersion() });
  if (plan.action === 'skip') {
    console.log(`::notice::${plan.reason}`);
    return 0;
  }
  if (plan.action === 'fail') {
    console.log(`::error::${plan.reason}`);
    return 1;
  }

  // A token goes in a userconfig of our own that names the variable, so the
  // token itself is never written to disk; trusted publishing gets an empty
  // one, so no other configuration can lend it a token.
  const dir = mkdtempSync(join(tmpdir(), 'npm-publish-'));
  const userconfig = join(dir, '.npmrc');
  writeFileSync(
    userconfig,
    plan.auth === 'token' ? `//registry.npmjs.org/:_authToken=\${NPM_TOKEN}\n` : '',
  );
  try {
    const args = publishArgs(tarball, plan, { dryRun, userconfig });
    console.log(
      `${dryRun ? 'Dry run: would publish' : 'Publishing'} ${PACKAGE} ${version} to the ` +
        `"${plan.tag}" dist-tag with ${plan.auth === 'token' ? 'NPM_TOKEN' : 'trusted publishing'}`,
    );
    console.log(`npm ${args.join(' ')}`);
    const r = spawnSync('npm', args, { stdio: 'inherit' });
    if (r.status !== 0 && plan.auth === 'trusted' && !dryRun) {
      console.log(
        "::error::Trusted publishing failed. On npmjs.com, the package's Settings must name " +
          'GitHub Actions, JasonKong/ocpp-mimic and the workflow release.yml as its trusted ' +
          'publisher (see CONTRIBUTING.md); or set an NPM_TOKEN secret.',
      );
    }
    return r.status ?? 1;
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? '').href) {
  process.exitCode = main(process.argv.slice(2));
}
