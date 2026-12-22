// Actions passes presence flags so signing credentials stay in the Mac job.
import assert from 'node:assert/strict';

import {github, repository} from './release-github.mjs';
import {requireCurrentRelease} from './release-plan.mjs';

if (process.argv.length > 2) throw new Error('Unexpected release arguments.');

const mac = [
  'MAC_CERTIFICATE_P12_BASE64',
  'MAC_CERTIFICATE_PASSWORD',
  'APPLE_ID',
  'APPLE_APP_SPECIFIC_PASSWORD',
  'APPLE_TEAM_ID',
];

const cloud = ['GCP_WORKLOAD_IDENTITY_PROVIDER', 'GCP_RELEASE_SERVICE_ACCOUNT'];
const TARGET = process.env.TARGET === 'mac' ? 'desktop' : process.env.TARGET;

if (!['all', 'desktop', 'cloud'].includes(TARGET)) {
  throw new Error(
    'Expected a release target of all, desktop (alias: mac) or cloud.',
  );
}

const required = [
  ...(TARGET !== 'cloud' ? mac : []),
  ...(TARGET !== 'desktop' ? cloud : []),
];

const missing = required.filter(name => process.env[`HAS_${name}`] !== 'true');

if (missing.length) {
  console.error(
    `::error::Missing release configuration for ${TARGET} - ${missing.join(', ')}`,
  );

  process.exit(1);
}

// A retry of only the failed jobs can skip the plan job. Recheck after the
// environment approval and before signing or obtaining cloud credentials.
if (process.env.GITHUB_ACTIONS === 'true') {
  const env = process.env;
  assert.equal(env.GITHUB_RUN_ATTEMPT, '1', 'Use a new release dispatch.');
  assert.equal(env.GITHUB_REPOSITORY, repository);
  assert.equal(env.GITHUB_REF, 'refs/heads/main');
  const api = github(repository, env.GH_TOKEN);

  if (env.OPERATION === 'cloud' || env.OPERATION === 'rehearse') {
    const main = await api.get('/git/ref/heads/main');
    assert.equal(main.object.sha, env.GITHUB_SHA, 'Stale dispatch.');
  } else {
    await requireCurrentRelease(api, process.cwd());
  }
}
