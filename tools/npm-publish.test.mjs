// Tests for tools/npm-publish.mjs: node --test tools/npm-publish.test.mjs
import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { compareVersions, planPublish, publishArgs, versionOf } from './npm-publish.mjs';

const state = (over = {}) => ({
  version: '0.5.0',
  published: ['0.3.0', '0.4.0'],
  latest: '0.4.0',
  hasToken: false,
  npmVersion: '11.9.0',
  ...over,
});

describe('compareVersions', () => {
  it('orders versions by semver precedence', () => {
    const sorted = [
      '1.0.0',
      '0.10.0',
      '1.0.0-rc.1',
      '0.4.0',
      '1.0.0-alpha',
      '1.0.0-alpha.1',
      '1.0.0-alpha.beta',
      '1.0.0-beta.11',
      '1.0.0-beta.2',
      '0.9.1',
    ].sort(compareVersions);
    assert.deepEqual(sorted, [
      '0.4.0',
      '0.9.1',
      '0.10.0',
      '1.0.0-alpha',
      '1.0.0-alpha.1',
      '1.0.0-alpha.beta',
      '1.0.0-beta.2',
      '1.0.0-beta.11',
      '1.0.0-rc.1',
      '1.0.0',
    ]);
  });

  it('ignores build metadata', () => {
    assert.equal(compareVersions('1.2.3+abc', '1.2.3'), 0);
  });
});

describe('versionOf', () => {
  it('reads the version from a release tarball name', () => {
    assert.equal(versionOf('release/ocpp-mimic-0.4.0.tgz'), '0.4.0');
    assert.equal(versionOf('ocpp-mimic-1.0.0-rc.1.tgz'), '1.0.0-rc.1');
  });

  it('refuses other names', () => {
    assert.equal(versionOf('release/ocpp-mimic.tgz'), undefined);
    assert.equal(versionOf('release/other-0.4.0.tgz'), undefined);
    assert.equal(versionOf('release/ocpp-mimic-latest.tgz'), undefined);
  });
});

describe('planPublish', () => {
  it('publishes with trusted publishing once the package is on npm and no token is set', () => {
    assert.deepEqual(planPublish(state()), { action: 'publish', auth: 'trusted', tag: 'latest' });
  });

  it('uses NPM_TOKEN when it is set', () => {
    assert.deepEqual(planPublish(state({ hasToken: true })), {
      action: 'publish',
      auth: 'token',
      tag: 'latest',
    });
  });

  it('publishes the first version with a token', () => {
    const plan = planPublish(state({ published: null, latest: undefined, hasToken: true }));
    assert.deepEqual(plan, { action: 'publish', auth: 'token', tag: 'latest' });
  });

  it('leaves a notice when the package is not on npm and no token is set', () => {
    const plan = planPublish(state({ published: null, latest: undefined }));
    assert.equal(plan.action, 'skip');
    assert.match(plan.reason, /not on npm yet/);
    assert.match(plan.reason, /NPM_TOKEN/);
  });

  it('skips a version already on npm, with or without a token', () => {
    for (const hasToken of [false, true]) {
      const plan = planPublish(state({ version: '0.4.0', hasToken }));
      assert.equal(plan.action, 'skip');
      assert.match(plan.reason, /already on npm/);
    }
  });

  it('keeps `latest` on the newest version', () => {
    assert.equal(planPublish(state({ version: '0.3.1' })).tag, 'previous');
    assert.equal(planPublish(state({ version: '0.6.0-rc.1' })).tag, 'next');
    assert.equal(planPublish(state({ version: '0.4.1' })).tag, 'latest');
  });

  it('refuses trusted publishing with an npm that does not have it', () => {
    const plan = planPublish(state({ npmVersion: '10.9.2' }));
    assert.equal(plan.action, 'fail');
    assert.match(plan.reason, /npm 11\.5\.1 or later/);
    assert.equal(planPublish(state({ npmVersion: '10.9.2', hasToken: true })).auth, 'token');
  });
});

describe('publishArgs', () => {
  const plan = { action: 'publish', auth: 'trusted', tag: 'latest' };

  it('publishes publicly with provenance to the npm registry', () => {
    assert.deepEqual(
      publishArgs('release/ocpp-mimic-0.5.0.tgz', plan, { userconfig: '/x/.npmrc' }),
      [
        'publish',
        './release/ocpp-mimic-0.5.0.tgz',
        '--access',
        'public',
        '--tag',
        'latest',
        '--registry',
        'https://registry.npmjs.org/',
        '--userconfig',
        '/x/.npmrc',
        '--provenance',
      ],
    );
  });

  it('names the tarball as a file, which npm would otherwise read as a GitHub repository', () => {
    assert.equal(
      publishArgs('release/ocpp-mimic-0.5.0.tgz', plan)[1],
      './release/ocpp-mimic-0.5.0.tgz',
    );
    assert.equal(publishArgs('./ocpp-mimic-0.5.0.tgz', plan)[1], './ocpp-mimic-0.5.0.tgz');
    assert.equal(publishArgs('../ocpp-mimic-0.5.0.tgz', plan)[1], '../ocpp-mimic-0.5.0.tgz');
    assert.equal(publishArgs('/r/ocpp-mimic-0.5.0.tgz', plan)[1], '/r/ocpp-mimic-0.5.0.tgz');
  });

  it('drops provenance in a dry run', () => {
    const args = publishArgs('t.tgz', plan, { dryRun: true });
    assert.ok(args.includes('--dry-run'));
    assert.ok(!args.includes('--provenance'));
  });
});
