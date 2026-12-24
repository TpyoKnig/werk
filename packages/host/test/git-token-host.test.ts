import assert from 'node:assert/strict';
import {execFileSync} from 'node:child_process';
import {existsSync, mkdtempSync, readFileSync} from 'node:fs';
import {createServer} from 'node:http';
import type {AddressInfo} from 'node:net';
import {tmpdir} from 'node:os';
import {join, posix} from 'node:path';
import {type TestContext, test} from 'node:test';

import {localBoxes} from '@n8n-werk/sandbox';

import {recordDocumentDiff} from '../src/data/doc-sync-meta.ts';
import {fileStorage} from '../src/data/file-storage.ts';
import {
  importSyncMeta,
  mergeAuthJson,
  transformAuthJson,
} from '../src/data/sync.ts';
import {createHost} from '../src/index.ts';
import {SettingsStore} from '../src/stores/settings-store.ts';
import {testEnv} from './host-env.ts';

const TOKEN = 'token_for_one_host_123';
/** Hosts that aren't text, as a file that wasn't saved from Settings can have them. */
const UNREADABLE_HOSTS = [{}, ['git.example.test'], 7, true, 0, false];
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
  await handlers.createWorkspace({
    name: 'App',
    sources: [
      {kind: 'repo', url: own.url},
      {kind: 'repo', url: other.url},
    ],
  });
  const workspaceId = ctx.store.activeWorkspaceId!;

  const machine = ctx.cloud.place(workspaceId, null);
  await machine.ready();
  const fetchAll = async () => {
    const {g} = ctx.cloud.git(workspaceId);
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
  await handlers.createWorkspace({
    name: 'App',
    sources: [{kind: 'repo', url: 'https://github.com/team/app'}],
  });
  const workspaceId = ctx.store.activeWorkspaceId!;
  ctx.store.addWorktree(workspaceId, {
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
    await handlers.getWorktreePrs(workspaceId, 'cloud');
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
  const hostAlone = () => settings.update({gitTokenHost: 'git.example.test'});

  // A host is only saved with a token. Kept alone, whichever token came next would take it over.
  assert.throws(hostAlone, /Add the token first/);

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

  // Nor is a host left behind for it, by a token that was removed or is being removed.
  assert.throws(
    () => settings.update({gitToken: null, gitTokenHost: 'git.example.test'}),
    /Add the token first/,
  );
  assert.equal(settings.gitTokenFor('github.com'), 'gh_token');
  settings.update({gitToken: null});
  assert.throws(hostAlone, /Add the token first/);
  settings.update({gitToken: 'next_token'});
  assert.equal(settings.gitTokenFor('github.com'), 'next_token');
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

  // A host that isn't text can't be read, so its token isn't taken, not even one that would replace the one here.
  for (const gitTokenHost of UNREADABLE_HOSTS) {
    const unreadable = JSON.stringify({daytona: {gitToken: 't', gitTokenHost}});

    assert.equal(mergeAuthJson('{"daytona":{"apiKey":"k"}}', unreadable), null);

    // Nor where what's here can't be merged into, so the incoming file is taken whole.
    for (const here of ['not json', '[]'])
      assert.deepEqual(JSON.parse(mergeAuthJson(here, unreadable) ?? 'null'), {
        daytona: {},
      });
    assert.equal(
      mergeAuthJson(
        JSON.stringify({
          daytona: {gitToken: 'kept', gitTokenHost: 'git.example.test'},
        }),
        unreadable,
        true,
      ),
      null,
    );
  }

  // Null or empty is no host, as when one is saved: GitHub's.
  for (const gitTokenHost of [null, ''])
    assert.deepEqual(merged({}, {gitToken: 't', gitTokenHost}), {
      gitToken: 't',
    });
});

test('a host saved alone for the same token is copied too, and goes when the token is removed', () => {
  const here = JSON.stringify({daytona: {gitToken: 't'}});
  const moved = JSON.stringify({
    daytona: {gitToken: 't', gitTokenHost: 'git.example.test'},
  });

  // Saving the host alone counts as a change to the token, so the copy made later wins.
  const edited = recordDocumentDiff('auth.json', here, moved, undefined, 2000);
  assert.deepEqual(Object.keys(edited?.updatedAt ?? {}), ['daytona.gitToken']);

  // A token that reads like another token and its host isn't the two: saving them instead is a change too.
  for (const lookalike of ['t\ngit.example.test', '["t","git.example.test"]'])
    assert.deepEqual(
      Object.keys(
        recordDocumentDiff(
          'auth.json',
          JSON.stringify({daytona: {gitToken: lookalike}}),
          moved,
          undefined,
          2000,
        )?.updatedAt ?? {},
      ),
      ['daytona.gitToken'],
    );

  const sync = {
    existing: {updatedAt: {'daytona.gitToken': 1000}},
    incoming: edited ?? undefined,
  };

  assert.deepEqual(
    JSON.parse(mergeAuthJson(here, moved, false, undefined, sync) ?? 'null'),
    JSON.parse(moved),
  );
  // The older copy doesn't put GitHub back.
  assert.equal(
    mergeAuthJson(moved, here, false, undefined, {
      existing: sync.incoming,
      incoming: sync.existing,
    }),
    null,
  );

  // Rewritten for another host's cipher, the host is kept as it is.
  assert.deepEqual(JSON.parse(transformAuthJson(moved, v => `enc:${v}`)), {
    daytona: {gitToken: 'enc:t', gitTokenHost: 'git.example.test'},
  });

  // Removed on the other side: its host isn't left for the next token.
  assert.deepEqual(
    JSON.parse(
      mergeAuthJson(moved, '{}', false, undefined, {
        existing: sync.incoming,
        incoming: {deletedAt: {'daytona.gitToken': 3000}},
      }) ?? 'null',
    ),
    {daytona: {}},
  );

  // A host found here with no token goes too: the next token isn't given it.
  assert.deepEqual(
    JSON.parse(
      mergeAuthJson(
        JSON.stringify({daytona: {gitTokenHost: 'git.example.test'}}),
        '{}',
        false,
        undefined,
        {incoming: {deletedAt: {'daytona.gitToken': 3000}}},
      ) ?? 'null',
    ),
    {daytona: {}},
  );
});

test('a computer with nothing saved yet doesn’t take a token whose host isn’t text', async () => {
  /** What a computer with no `auth.json` has after its first copy of an account's, and the settings it opens on it. */
  const firstCopy = async (
    gitTokenHost: unknown,
    mode: 'merge' | 'replace' = 'merge',
  ) => {
    const env = testEnv(mkdtempSync(join(tmpdir(), 'loop-token-copy-')));
    const storage = fileStorage(env.dataDir);
    const account = {daytona: {apiKey: 'key', gitToken: TOKEN, gitTokenHost}};

    await importSyncMeta(
      storage,
      {
        version: 1,
        collections: {},
        documents: {'auth.json': JSON.stringify(account)},
        logs: {},
      },
      mode,
      env.cipher,
    );

    const saved = JSON.parse(
      (await storage.documents.read('auth.json')) ?? 'null',
    );

    return {saved, settings: await SettingsStore.open(env, storage.documents)};
  };

  // A token whose host is text comes with it, and is for that host alone.
  const own = await firstCopy('git.example.test');
  assert.equal(own.settings.gitTokenFor('git.example.test'), TOKEN);
  assert.equal(own.settings.gitTokenFor('github.com'), undefined);
  assert.equal(
    (await firstCopy(null)).settings.gitTokenFor('github.com'),
    TOKEN,
  );

  for (const mode of ['merge', 'replace'] as const)
    for (const gitTokenHost of UNREADABLE_HOSTS) {
      const {saved, settings} = await firstCopy(gitTokenHost, mode);

      // Neither the token nor its host is kept. What came with them is.
      assert.deepEqual(Object.keys(saved.daytona), ['apiKey']);
      assert.equal(settings.hasGitToken, false);

      for (const host of [
        'github.com',
        'git.example.test',
        String(gitTokenHost),
      ])
        assert.equal(settings.gitTokenFor(host), undefined);

      // So there's none left to become GitHub's once its host is cleared.
      settings.update({gitTokenHost: null});
      assert.equal(settings.gitTokenFor('github.com'), undefined);
      await settings.flush();
    }
});

test('a saved token whose host isn’t text is not used, and not made GitHub’s', async () => {
  /** Settings opened on an `auth.json` that has the token with `gitTokenHost`, however it came to be there. */
  const open = async (gitTokenHost: unknown) => {
    const env = testEnv(mkdtempSync(join(tmpdir(), 'loop-token-saved-')));
    const {documents} = fileStorage(env.dataDir);
    const daytona = {gitToken: env.cipher.encrypt(TOKEN), gitTokenHost};
    await documents.write('auth.json', JSON.stringify({daytona}));

    return SettingsStore.open(env, documents);
  };

  for (const gitTokenHost of UNREADABLE_HOSTS) {
    const settings = await open(gitTokenHost);
    assert.equal(settings.hasGitToken, false);
    assert.equal(settings.gitTokenHost, 'github.com');

    for (const host of ['github.com', 'git.example.test', String(gitTokenHost)])
      assert.equal(settings.gitTokenFor(host), undefined);

    // It can't be given a host, and clearing the one it has doesn't make it GitHub's.
    assert.throws(
      () => settings.update({gitTokenHost: 'git.example.test'}),
      /Add the token first/,
    );

    for (const cleared of [null, '']) {
      settings.update({gitTokenHost: cleared});
      assert.equal(settings.gitTokenFor('github.com'), undefined);
    }

    // A token saved in its place is used as any other.
    settings.update({gitToken: 'next_token'});
    assert.equal(settings.gitTokenFor('github.com'), 'next_token');
    await settings.flush();
  }

  // No host, null or empty is GitHub's, as it is where a token is copied or saved.
  for (const none of [undefined, null, '']) {
    const settings = await open(none);
    assert.equal(settings.gitTokenHost, 'github.com');
    assert.equal(settings.gitTokenFor('github.com'), TOKEN);
  }
});
