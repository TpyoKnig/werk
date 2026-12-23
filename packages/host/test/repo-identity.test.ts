import assert from 'node:assert/strict';
import {execFileSync} from 'node:child_process';
import {mkdtempSync, readFileSync, realpathSync} from 'node:fs';
import {tmpdir} from 'node:os';
import path from 'node:path';
import {test} from 'node:test';

import {
  canonicalRemote,
  refreshRepoIdentities,
  serverRemote,
} from '../src/git/repo-identity.ts';
import {fromPortable, toPortable} from '../src/stores/portable-paths.ts';
import {WorkspaceStore} from '../src/stores/workspace-store.ts';

const temp = (prefix: string) =>
  realpathSync(mkdtempSync(path.join(tmpdir(), prefix)));

test('remotes get one name however they were cloned, without credentials', () => {
  for (const url of [
    'git@github.com:acme/api.git',
    'https://user:tok3n@GitHub.com/acme/api',
    'ssh://git@github.com/acme/api.git',
    'https://github.com/acme/api.git/',
  ]) {
    assert.equal(canonicalRemote(url), 'github.com/acme/api', url);
  }

  assert.equal(canonicalRemote('/srv/repos/api'), '/srv/repos/api');
  assert.equal(canonicalRemote('file:///srv/api'), 'file:///srv/api');
});

test('only a remote on a server names the same repository on another machine', () => {
  assert.equal(
    serverRemote('git@github.com:acme/api.git'),
    'github.com/acme/api',
  );

  assert.equal(
    serverRemote('https://user:tok3n@GitHub.com/acme/api'),
    'github.com/acme/api',
  );

  for (const url of [
    '/srv/repos/api',
    '../api',
    'file:///srv/api',
    'C:\\repos\\api',
    'gcrypt::https://bob:tok3n@github.com/acme/api',
    'gcrypt::git@github.com:acme/api',
    'hg::https://alice:tok3n@hg.example.com/api',
    'gcrypt::/home/alice/private.git',
    'codecommit::us-east-1://api',
    'ext::ssh -i /home/alice/key git@github.com %S acme/api',
    'git@github.com:acme/my api',
    'git@github.com:acme/api@v2',
    'git@github.com:acme/api:v2',
  ]) {
    assert.equal(serverRemote(url), null, url);
  }
});

test('paths in the data folder are saved relative to it; others stay as they are', () => {
  const data = '/data/rokura';
  const inside = '/data/rokura/worktrees/p/w/api';
  assert.equal(toPortable(inside, data), '$data/worktrees/p/w/api');
  assert.equal(
    fromPortable('$data/worktrees/p/w/api', '/elsewhere'),
    '/elsewhere/worktrees/p/w/api',
  );

  assert.equal(toPortable('/Users/me/code/api', data), '/Users/me/code/api');
  assert.equal(fromPortable('/Users/me/code/api', data), '/Users/me/code/api');
});

test("a project's folders record which repository they are, and worktree paths move with the data folder", async () => {
  const data = temp('loop-data-');
  const repo = temp('loop-repo-');
  const run = (...args: string[]) =>
    execFileSync('git', args, {cwd: repo, stdio: 'ignore'});

  run('init', '-q', '-b', 'main');
  run(
    '-c',
    'user.email=a@b',
    '-c',
    'user.name=a',
    'commit',
    '-q',
    '--allow-empty',
    '-m',
    'init',
  );

  run('remote', 'add', 'origin', 'git@github.com:acme/api.git');

  const store = await WorkspaceStore.open(null, data);
  const project = store.createProject({
    name: 'api',
    sources: [{kind: 'folder', path: repo}],
  });

  await refreshRepoIdentities(store, project.id);
  assert.deepEqual(store.project(project.id)?.sources[0]?.repo, {
    remote: 'github.com/acme/api',
    defaultBranch: 'main',
  });

  // A worktree Rokura keeps in the data folder is saved relative to it…
  const wtPath = path.join(data, 'worktrees', project.id, 'w1', 'api');
  store.project(project.id)!.worktrees = [
    {
      id: 'w1',
      createdAt: 0,
      repos: [{repoRoot: repo, path: wtPath, branch: 'b', baseBranch: 'main'}],
    },
  ];

  store.moveProject(project.id, 0); // any change saves
  await store.flush();
  const saved = readFileSync(path.join(data, 'workspace.json'), 'utf8');
  assert.match(saved, /"\$data\/worktrees\//);
  assert.ok(!saved.includes(wtPath));

  // …and read back as a real path.
  const again = await WorkspaceStore.open(null, data);
  assert.equal(
    again.project(project.id)?.worktrees?.[0]?.repos[0]?.path,
    wtPath,
  );
});
