import assert from 'node:assert/strict';
import {mkdtempSync, readFileSync, rmSync, writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {test} from 'node:test';

import {deployCloudRun} from './release-cloud-run.mjs';

const source = 'a'.repeat(40);
const digest = 'sha256:' + 'c'.repeat(64);
const previous = 'sha256:' + 'b'.repeat(64);
const image = 'test.pkg.dev/project/repo/server';
const revision = `service-gh-${source}`;

function fixture(t) {
  const cwd = mkdtempSync(join(tmpdir(), 'werk-cloud-test-'));
  t.after(() => rmSync(cwd, {recursive: true, force: true}));
  const commands = [];
  const state = {
    serving: 'service-old',
    revisions: new Map([['service-old', `${image}@${previous}`]]),
    ready: true,
    build: digest,
  };

  const config = {
    source,
    image,
    project: 'test',
    region: 'europe',
    service: 'service',
    health: 'https://service.invalid/api/health',
    summary: join(cwd, 'summary'),
    output: join(cwd, 'output'),
    capture(cmd, args) {
      if (cmd === 'git') return source;
      assert.equal(cmd, 'gcloud');

      if (args[0] === 'artifacts') {
        assert.deepEqual(args.slice(1, 5), [
          'docker',
          'images',
          'describe',
          `${image}:${source}`,
        ]);

        assert(args.includes('--format=value(image_summary.digest)'));

        return state.build;
      }

      if (args[1] === 'services')
        return JSON.stringify({
          status: {traffic: [{percent: 100, revisionName: state.serving}]},
        });
      assert.equal(args[1], 'revisions');

      if (args[2] === 'list') {
        assert(args.includes('--service=service'));
        assert(args.includes(`--filter=metadata.name=${revision}`));

        return state.revisions.has(revision) ? revision : '';
      }

      assert.equal(args[2], 'describe');
      assert(state.revisions.has(args[3]));
      assert(
        args.includes('--format=json(status.imageDigest,status.conditions)'),
      );

      return JSON.stringify({
        status: {
          imageDigest: state.revisions.get(args[3]),
          conditions: [{type: 'Ready', status: state.ready ? 'True' : 'False'}],
        },
      });
    },
    run(cmd, args) {
      commands.push([cmd, ...args]);

      if (cmd === 'docker') {
        assert(args.includes(`${image}:${source}`));
        writeFileSync(
          args[args.indexOf('--metadata-file') + 1],
          JSON.stringify({'containerimage.digest': digest}),
        );
      }

      if (args[1] === 'deploy') {
        assert(
          !state.revisions.has(revision),
          'Cannot redeploy a named revision',
        );

        assert(args.includes(`--image=${image}@${digest}`));
        assert(args.includes(`--revision-suffix=gh-${source}`));
        assert(args.includes('--no-traffic'));
        state.revisions.set(revision, `${image}@${digest}`);
      }

      if (args[2] === 'update-traffic') {
        assert.equal(args[3], 'service');
        assert(args.includes(`--to-revisions=${revision}=100`));
        assert(state.revisions.has(revision));
        state.serving = revision;
      }
    },
    waitForHealth: async url =>
      assert.equal(url, 'https://service.invalid/api/health'),
    request: async (url, options) => {
      assert.equal(options.redirect, 'error');

      if (url.pathname === '/api/events') {
        assert(options.headers['x-n8n-loop-api']);

        return new Response('', {status: 401});
      }

      return Response.json({client_id: url.href});
    },
  };

  return {config, state, commands};
}

test('pin the build digest, record both revisions and reuse an already served deployment', async t => {
  const {config, commands} = fixture(t);
  await deployCloudRun(config);
  assert.equal(commands.length, 4);
  assert.match(readFileSync(config.summary, 'utf8'), /service-old/);
  assert.equal(
    readFileSync(config.output, 'utf8'),
    `revision=service-gh-${source}\ndigest=${digest}\n`,
  );

  await deployCloudRun(config);
  assert.equal(commands.length, 4);
});

test('a retry after health failure and rollback reuses the verified revision', async t => {
  const {config, commands, state} = fixture(t);
  await assert.rejects(
    deployCloudRun({
      ...config,
      waitForHealth: async () => {
        throw new Error('offline');
      },
    }),
    /offline/,
  );

  assert.equal(state.serving, revision);
  assert.throws(() => readFileSync(config.output), /ENOENT/);
  state.serving = 'service-old';
  commands.length = 0;

  await deployCloudRun(config);
  assert.equal(commands.length, 1);
  assert.equal(commands[0][3], 'update-traffic');
  assert.equal(state.serving, revision);
  assert.equal(
    readFileSync(config.output, 'utf8'),
    `revision=${revision}\ndigest=${digest}\n`,
  );
});

test('a retry cannot route traffic on a failed lookup or an unverified revision', async t => {
  for (const failure of ['lookup', 'tag', 'digest', 'image', 'readiness']) {
    const {config, commands, state} = fixture(t);
    state.revisions.set(revision, `${image}@${digest}`);

    if (failure === 'lookup') {
      const capture = config.capture;

      config.capture = (cmd, args) => {
        if (args[2] === 'list') throw new Error('permission denied');

        return capture(cmd, args);
      };
    }

    if (failure === 'tag') state.build = '';
    if (failure === 'digest') state.build = previous;
    if (failure === 'image')
      state.revisions.set(revision, `wrong/image@${digest}`);
    if (failure === 'readiness') state.ready = false;
    await assert.rejects(deployCloudRun(config));
    assert.deepEqual(commands, []);
    assert.equal(state.serving, 'service-old');
    assert.throws(() => readFileSync(config.output), /ENOENT/);
  }
});

test('a failed serving, health, OAuth or client check cannot produce promotion outputs', async t => {
  for (const failure of ['revision', 'health', 'oauth', 'client']) {
    const {config, state} = fixture(t);
    const run = config.run;
    const request = config.request;

    config.run = (cmd, args) => {
      run(cmd, args);
      if (failure === 'revision') state.serving = 'service-old';
    };

    if (failure === 'health')
      config.waitForHealth = async () => {
        throw new Error('offline');
      };

    config.request = (url, options) => {
      if (failure === 'oauth') return Response.json({client_id: 'wrong'});
      if (failure === 'client' && url.pathname === '/api/events')
        return new Response('', {status: 426});

      return request(url, options);
    };

    await assert.rejects(deployCloudRun(config));
    assert.throws(() => readFileSync(config.output), /ENOENT/);
  }
});
