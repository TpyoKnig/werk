import assert from 'node:assert/strict';
import {execFileSync} from 'node:child_process';
import {existsSync, mkdtempSync, readFileSync} from 'node:fs';
import {createServer} from 'node:http';
import type {AddressInfo} from 'node:net';
import {tmpdir} from 'node:os';
import {join, posix} from 'node:path';
import {type TestContext, test} from 'node:test';

import {localBoxes} from '@n8n-werk/sandbox';

import {mergeAuthJson} from '../src/data/sync.ts';
import {createHost} from '../src/index.ts';
import {testEnv} from './host-env.ts';

const TOKEN = 'token_for_one_host_123';
const SIGNED_IN = `Basic ${Buffer.from(`x-access-token:${TOKEN}`).toString('base64')}`;

const git = (cwd: string, ...args: string[]) =>
  execFileSync('git', args, {cwd, encoding: 'utf8'}).trim();

/** A public git server over plain HTTP with one repository, noting the `Authorization` of every request. */
async function gitServer(t: TestContext, name: string) {
  const dir = mkdtempSync(join(tmpdir(), 'loop-git-host-'));
  const bare = join(dir, `${name}.git`);
  git(dir, 'init', '-q', '--bare', '-b', 'main', bare);
  git(dir, 'clone', '-q', bare, 'work');
  const work = join(dir, 'work');
  git(work, 'config', 'user.email', 't@t');
  git(work, 'config', 'user.name', 't');
  git(work, 'commit', '-q', '--allow-empty', '-m', 'init');
  git(work, 'push', '-q', 'origin', 'HEAD:main');
  // Served as plain files, so git is told what's there by this.
  git(bare, 'update-server-info');

  const seen: (string | undefined)[] = [];
  const server = createServer((req, res) => {
    seen.push(req.headers.authorization);

    try {
      res.end(
        readFileSync(join(dir, posix.normalize(req.url!.split('?')[0]!))),
      );
    } catch {
      res.writeHead(404).end();
    }
  });

  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => {
    server.closeAllConnections();
    server.close();
  });
  const host = `127.0.0.1:${(server.address() as AddressInfo).port}`;

  return {host, url: `http://${host}/${name}.git`, seen};
}

async function cloudHost(t: TestContext) {
  const dir = mkdtempSync(join(tmpdir(), 'loop-token-host-'));
  const host = await createHost({
    env: {
      ...testEnv(join(dir, 'data')),
      cloudProvider: localBoxes(join(dir, 'boxes')),
      cloudOnly: true,
      featureFlags: {cloud: true},
    },
    loadCatalog: false,
  });

  t.after(() => host.dispose());

  return host;
}

test('a machine sends the git token to the host it was saved for, and clones the others without it', async t => {
  const own = await gitServer(t, 'app');
  const other = await gitServer(t, 'lib');
  const {context: ctx, handlers} = await cloudHost(t);
  ctx.settings.update({gitToken: TOKEN, gitTokenHost: own.host});
  await handlers.createProject({
    name: 'App',
    sources: [
      {kind: 'repo', url: own.url},
      {kind: 'repo', url: other.url},
    ],
  });
  const projectId = ctx.store.activeProjectId!;

  const machine = ctx.cloud.place(projectId, null);
  await machine.ready();
  const fetchAll = async () => {
    const {g} = ctx.cloud.git(projectId);
    for (const {path} of machine.mounts) await g.git(path, ['fetch']);
  };
  await fetchAll();

  for (const {path} of machine.mounts)
    assert.ok(existsSync(join(path, '.git')), `${path} was cloned`);
  assert.ok(own.seen.length);
  assert.deepEqual([...new Set(own.seen)], [SIGNED_IN]);
  assert.ok(other.seen.length);
  assert.deepEqual([...new Set(other.seen)], [undefined]);

  // Saved again with no host, as `gh auth token` is: GitHub's now, and nobody's here.
  ctx.settings.update({gitToken: TOKEN});
  own.seen.length = 0;
  await fetchAll();
  assert.ok(own.seen.length);
  assert.deepEqual([...new Set(own.seen)], [undefined]);
});

test('GitHub’s API is only sent a token that is for github.com', async t => {
  const sent: string[] = [];
  t.mock.method(
    globalThis,
    'fetch',
    async (_url: string, init?: RequestInit) => {
      sent.push(new Headers(init?.headers).get('authorization') ?? '');

      return new Response('[]', {status: 404});
    },
  );
  const {context: ctx, handlers} = await cloudHost(t);
  ctx.settings.update({gitToken: TOKEN, gitTokenHost: 'git.example.test'});
  await handlers.createProject({
    name: 'App',
    sources: [{kind: 'repo', url: 'https://github.com/team/app'}],
  });
  const projectId = ctx.store.activeProjectId!;
  ctx.store.addWorktree(projectId, {
    id: 'wt-1',
    name: 'fix',
    createdAt: Date.now(),
    placement: 'cloud',
    repos: [
      {
        repoRoot: '/work/app',
        path: '/work/.worktrees/wt-1/app',
        branch: 'fix',
        baseBranch: 'main',
      },
    ],
  });
  const ask = async () => {
    await handlers.getWorktreePrs(projectId, 'cloud');
    await handlers.linkPreview(
      `https://github.com/team/app/pull/${sent.length}`,
    );
  };

  await ask();
  assert.ok(!sent.some(a => a.includes(TOKEN)), sent.join());

  // The same calls do carry it once it's GitHub's.
  ctx.settings.update({gitTokenHost: 'github.com'});
  await ask();
  assert.ok(sent.includes(`Bearer ${TOKEN}`));
});

test('the token’s host is saved with it, and is GitHub’s when none is given', async t => {
  const {context: ctx} = await cloudHost(t);
  const {settings} = ctx;

  settings.update({gitToken: TOKEN});
  assert.equal(settings.gitTokenHost, 'github.com');
  assert.equal(settings.gitTokenFor('git.example.test'), undefined);

  // A whole address will do: the host is what's kept.
  settings.update({gitTokenHost: ' https://Git.Example.Test:8443/team/app '});
  assert.equal(settings.gitTokenHost, 'git.example.test:8443');
  assert.equal(settings.gitTokenFor('git.example.test:8443'), TOKEN);
  assert.equal(settings.gitTokenFor('git.example.test'), undefined);
  assert.equal(settings.gitTokenFor('github.com'), undefined);

  assert.throws(
    () => settings.update({gitTokenHost: 'not a host', gitToken: 'other'}),
    /isn't a host name/,
  );
  assert.equal(settings.gitTokenFor('git.example.test:8443'), TOKEN);

  // A new token never takes over the old one's host.
  settings.update({gitToken: 'gh_token'});
  assert.equal(settings.gitTokenFor('git.example.test:8443'), undefined);
  assert.equal(settings.gitTokenFor('github.com'), 'gh_token');
});

test('a token copied between a computer and an account takes its host along', () => {
  const merged = (existing: object, incoming: object) =>
    JSON.parse(
      mergeAuthJson(
        JSON.stringify({daytona: existing}),
        JSON.stringify({daytona: incoming}),
      ) ?? 'null',
    )?.daytona;

  assert.deepEqual(
    merged({apiKey: 'k'}, {gitToken: 't', gitTokenHost: 'git.example.test'}),
    {apiKey: 'k', gitToken: 't', gitTokenHost: 'git.example.test'},
  );
  // One with no host is GitHub's, whatever was typed here before there was a token.
  assert.deepEqual(
    merged({gitTokenHost: 'git.example.test'}, {gitToken: 't'}),
    {gitToken: 't'},
  );
  // The token already here stays, and its host with it.
  assert.equal(
    merged(
      {gitToken: 'kept'},
      {gitToken: 't', gitTokenHost: 'git.example.test'},
    ),
    undefined,
  );
});
