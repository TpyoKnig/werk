import assert from 'node:assert/strict';
import {spawnSync} from 'node:child_process';
import {test} from 'node:test';
import {fileURLToPath} from 'node:url';

const preflight = fileURLToPath(
  new URL('./release-preflight.mjs', import.meta.url),
);

const mac = {
  HAS_MAC_CERTIFICATE_P12_BASE64: 'true',
  HAS_MAC_CERTIFICATE_PASSWORD: 'true',
  HAS_APPLE_ID: 'true',
  HAS_APPLE_APP_SPECIFIC_PASSWORD: 'true',
  HAS_APPLE_TEAM_ID: 'true',
};

const cloud = {
  HAS_GCP_WORKLOAD_IDENTITY_PROVIDER: 'true',
  HAS_GCP_RELEASE_SERVICE_ACCOUNT: 'true',
};

const check = (target, flags) =>
  spawnSync(process.execPath, [preflight], {
    encoding: 'utf8',
    env: {TARGET: target, ...flags},
  });

test('each target requires only its own configuration', () => {
  assert.equal(check('cloud', cloud).status, 0);
  assert.equal(check('desktop', mac).status, 0);
  assert.equal(check('mac', mac).status, 0);
  assert.equal(check('mac', cloud).status, 1);
  assert.equal(check('all', {...cloud, ...mac}).status, 0);
  assert.equal(check('other', {...cloud, ...mac}).status, 1);
});

test('re-running failed jobs cannot reuse stale signing or deployment approval', () => {
  for (const target of ['cloud', 'desktop']) {
    const result = check(target, {
      ...mac,
      ...cloud,
      GITHUB_ACTIONS: 'true',
      GITHUB_RUN_ATTEMPT: '2',
    });

    assert.equal(result.status, 1);
    assert.match(result.stderr, /new release dispatch/);
  }
});

test('a combined release stops if any selected prerequisite is missing', () => {
  const flags = {...cloud, ...mac};

  for (const key of Object.keys(flags)) {
    const result = check('all', {...flags, [key]: 'false'});
    assert.equal(result.status, 1);
    assert.match(result.stderr, new RegExp(key.slice(4)));
  }
});

test('reports all missing names together and omits unselected targets', () => {
  const {status, stderr} = check('desktop', {});
  assert.equal(status, 1);
  assert.match(stderr, /APPLE_APP_SPECIFIC_PASSWORD/);
  assert.doesNotMatch(stderr, /RELEASES_REPO_TOKEN/);
  assert.doesNotMatch(stderr, /GCP/);
});
