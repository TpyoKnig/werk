import assert from 'node:assert/strict';
import {appendFileSync, mkdtempSync, readFileSync, rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';

import {MCP_CLIENT_METADATA_PATH} from '../packages/protocol/src/constants/mcp-oauth.ts';
import {
  API_VERSION_HEADER,
  HOST_API_VERSION,
  MIN_CLIENT_API_VERSION,
} from '../packages/protocol/src/host-api/wire.ts';

const digestPattern = /^sha256:[a-f0-9]{64}$/;

export async function verifyCloud(url, request = fetch) {
  const get = (path, headers) =>
    request(new URL(path, url), {
      headers,
      redirect: 'error',
      signal: AbortSignal.timeout(15_000),
    });

  const metadata = await get(MCP_CLIENT_METADATA_PATH);
  assert.equal(metadata.status, 200);
  assert.match(
    metadata.headers.get('content-type') ?? '',
    /^application\/json/,
  );

  assert.equal(
    (await metadata.json()).client_id,
    new URL(MCP_CLIENT_METADATA_PATH, url).href,
  );

  // The API checks the client contract before requesting a session. A 426
  // means the running server would lock out a supported desktop version.
  for (const version of new Set([MIN_CLIENT_API_VERSION, HOST_API_VERSION])) {
    const events = await get('/api/events', {
      [API_VERSION_HEADER]: String(version),
    });

    await events.body?.cancel();
    assert.equal(
      events.status,
      401,
      `Expected a sign-in challenge for client API ${version}.`,
    );
  }
}

export async function deployCloudRun({
  project,
  region,
  service,
  image,
  source,
  health,
  run,
  capture,
  waitForHealth,
  request,
  summary,
  output,
}) {
  assert.match(source, /^[a-f0-9]{40}$/);
  assert.equal(
    capture('git', ['rev-parse', 'HEAD']),
    source,
    'The cloud checkout must match the tested commit.',
  );

  const location = [`--project=${project}`, `--region=${region}`];
  const suffix = `gh-${source}`;
  const revision = `${service}-${suffix}`;

  const record = message => {
    console.log(message);
    if (summary) appendFileSync(summary, message + '\n\n');
  };

  function revisionDigest(name) {
    const {status} = JSON.parse(
      capture('gcloud', [
        'run',
        'revisions',
        'describe',
        name,
        ...location,
        '--format=json(status.imageDigest,status.conditions)',
      ]),
    );

    const digest = status.imageDigest.split('@').at(-1);
    assert.match(digest, digestPattern);

    if (name === revision) {
      assert.equal(
        status.imageDigest,
        `${image}@${digest}`,
        'Unexpected Cloud Run image.',
      );

      assert(
        status.conditions.some(c => c.type === 'Ready' && c.status === 'True'),
        'The candidate Cloud Run revision is not ready.',
      );
    }

    return digest;
  }

  function serving() {
    const status = JSON.parse(
      capture('gcloud', [
        'run',
        'services',
        'describe',
        service,
        ...location,
        '--format=json(status.traffic)',
      ]),
    ).status;

    const active = status.traffic.filter(t => Number(t.percent) > 0);
    assert(
      active.length === 1 && Number(active[0].percent) === 100,
      'Expected one serving Cloud Run revision.',
    );

    const name = active[0].revisionName;
    assert.match(name, /^[a-z0-9-]+$/);

    return {name, digest: revisionDigest(name)};
  }

  const previous = serving();
  record(`Before deploy: ${previous.name} at ${previous.digest}`);
  let existing = previous.name === revision;

  if (!existing) {
    const liveSource = previous.name.match(/-gh-([0-9a-f]{40})$/)?.[1];
    if (liveSource)
      run('git', ['merge-base', '--is-ancestor', liveSource, source]);

    // A rollback moves traffic away from a revision but keeps its name.
    // Only a successful empty lookup permits creating a new one.
    const found = capture('gcloud', [
      'run',
      'revisions',
      'list',
      ...location,
      `--service=${service}`,
      `--filter=metadata.name=${revision}`,
      '--format=value(metadata.name)',
    ]);

    assert(
      found === '' || found === revision,
      'Unexpected Cloud Run revision lookup.',
    );

    existing = found === revision;
  }

  let digest;

  if (existing) {
    digest = capture('gcloud', [
      'artifacts',
      'docker',
      'images',
      'describe',
      `${image}:${source}`,
      `--project=${project}`,
      '--format=value(image_summary.digest)',
    ]);

    assert.match(digest, digestPattern);
  } else {
    run('gcloud', [
      'auth',
      'configure-docker',
      `${region}-docker.pkg.dev`,
      '--quiet',
    ]);

    const work = mkdtempSync(join(tmpdir(), 'werk-cloud-'));

    try {
      const meta = join(work, 'image.json');
      run('docker', [
        'buildx',
        'build',
        '--platform',
        'linux/amd64',
        '-f',
        'apps/server/Dockerfile',
        '-t',
        `${image}:${source}`,
        '--metadata-file',
        meta,
        '--push',
        '.',
      ]);

      digest = JSON.parse(readFileSync(meta, 'utf8'))['containerimage.digest'];
      assert.match(digest, digestPattern);
    } finally {
      rmSync(work, {recursive: true, force: true});
    }

    run('gcloud', [
      'run',
      'deploy',
      service,
      ...location,
      `--image=${image}@${digest}`,
      `--revision-suffix=${suffix}`,
      '--no-traffic',
      '--quiet',
    ]);
  }

  if (previous.name !== revision) {
    assert.equal(
      revisionDigest(revision),
      digest,
      'Cloud Run revision does not match the build digest.',
    );

    run('gcloud', [
      'run',
      'services',
      'update-traffic',
      service,
      ...location,
      `--to-revisions=${revision}=100`,
      '--quiet',
    ]);
  }

  // After a successful rollout, a retry verifies the running revision without
  // rebuilding, redeploying or advancing the desktop version.
  assert.deepEqual(
    serving(),
    {name: revision, digest},
    'Cloud Run is not serving the candidate digest.',
  );

  await waitForHealth(health);
  await verifyCloud(health, request);
  record(`Serving ${revision} at ${digest}. Health and OAuth metadata passed.`);
  if (output)
    appendFileSync(output, `revision=${revision}\ndigest=${digest}\n`);
}
