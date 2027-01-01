import assert from 'node:assert/strict';
import {execFileSync} from 'node:child_process';
import {
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {test, type TestContext} from 'node:test';

import {fileTreeScope} from '@n8n-werk/protocol/host-api/file-tree';
import type {InvokeName} from '@n8n-werk/protocol/host-api/ipc';
import {localBoxes} from '@n8n-werk/sandbox';

import {connectInMemory, createHost} from '../src/index.ts';
import {testEnv} from './host-env.ts';

const CHANGES: [InvokeName, ...string[]][] = [
  ['createEntry', 'app/new.md', 'file'],
  ['renamePath', 'app/notes.md', 'plan.md'],
  ['duplicatePath', 'app/notes.md'],
  ['deletePath', 'app/notes.md'],
];

const CHANGED = /Another thread or checkout was opened meanwhile/;

/** A host as another device reaches it, and what that device knows of the checkout its tree shows. */
async function setup(t: TestContext) {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), 'loop-tree-scope-')));
  const boxes = localBoxes(join(dir, 'boxes'));
  const host = await createHost({
    env: {
      ...testEnv(join(dir, 'data')),
      cloudProvider: boxes,
      featureFlags: {cloud: true},
    },
    loadCatalog: false,
  });

  const client = connectInMemory(
    host.dispatcher(() => ({}) as never),
    host.events,
    {remote: true},
  );

  t.after(async () => {
    client.close();
    await host.dispose(1000);
    rmSync(dir, {recursive: true, force: true});
  });

  return {
    dir,
    ctx: host.context,
    handlers: host.handlers,
    call: async (name: InvokeName, ...args: unknown[]) =>
      client.invoke(name, ...args),
    /** The scope the app works out from the state it's sent, as for its file tree. */
    shown() {
      const state = host.context.appState();
      const threadId = state.activeThreadId;
      const thread = state.threads.find(th => th.id === threadId);
      const wanted = threadId ? thread!.worktreeId : state.activeWorktreeId;
      const workspace = state.workspaces.find(
        w => w.id === state.activeWorkspaceId,
      )!;

      return fileTreeScope({
        placement: thread ? thread.placement : state.activePlacement,
        workspaceId: workspace.id,
        worktreeId: workspace.worktrees.find(w => w.id === wanted)?.id ?? null,
        threadId,
      });
    },
  };
}

/** A folder holding only `notes.md`, which says whose it is. */
function folder(path: string, whose: string) {
  mkdirSync(path, {recursive: true});
  writeFileSync(join(path, 'notes.md'), whose);

  return path;
}

const untouched = (path: string, whose: string) => {
  assert.deepEqual(readdirSync(path), ['notes.md'], whose);
  assert.equal(readFileSync(join(path, 'notes.md'), 'utf8'), whose);
};

test('a change asked for in one workspace or worktree is not made in another that was opened meanwhile', async t => {
  const {dir, ctx, call, shown} = await setup(t);
  const {store} = ctx;
  // Each is shown as "app", so a path in one is a path in all of them.
  const mine = folder(join(dir, 'mine', 'app'), 'mine');
  const theirs = folder(join(dir, 'theirs', 'app'), 'theirs');
  const worktree = folder(join(dir, 'worktree'), 'worktree');
  const [a, b] = [mine, theirs].map(path =>
    store.createWorkspace({name: 'app', sources: [{kind: 'folder', path}]}),
  );

  store.addWorktree(a!.id, {
    id: 'wt',
    createdAt: 1,
    repos: [{repoRoot: mine, path: worktree, branch: 'x', baseBranch: 'main'}],
  });

  const thread = store.createThread(a!.id, 'work', undefined, 'wt');
  const all = () => {
    untouched(mine, 'mine');
    untouched(theirs, 'theirs');
    untouched(worktree, 'worktree');
  };

  const refused = async (scope: string) => {
    for (const change of CHANGES)
      await assert.rejects(call(...change, scope), CHANGED, change[0]);
    all();
  };

  // Another device opens the other workspace while this one is being asked whether to delete.
  store.setActive(a!.id, null);
  const ofMain = shown();
  store.setActive(b!.id, null);
  await refused(ofMain);

  // A thread moves to the main checkout, or its worktree is removed: the same thread, other files.
  store.setActive(a!.id, thread.id);
  const ofWorktree = shown();
  assert.notEqual(ofWorktree, ofMain);
  store.setThreadsWorktree([thread.id], null);
  await refused(ofWorktree);
  store.setThreadsWorktree([thread.id], 'wt');
  assert.equal(shown(), ofWorktree);
  store.removeWorktree(a!.id, 'wt');
  await refused(ofWorktree);

  // The checkout that is open can be changed, by an app that doesn't say which it means too.
  store.setActive(b!.id, null);
  await call('renamePath', 'app/notes.md', 'plan.md', shown());
  await call('createEntry', 'app/old-app.md', 'file');
  await call('deletePath', 'app/plan.md', shown());
  assert.deepEqual(readdirSync(theirs), ['old-app.md']);
});

test('on a cloud machine too, where a thread that moved to another worktree is the same thread in other files', async t => {
  const {dir, ctx, handlers, call, shown} = await setup(t);
  const work = folder(join(dir, 'app'), 'notes');
  const git = (...args: string[]) =>
    execFileSync('git', ['-c', 'commit.gpgsign=false', ...args], {
      cwd: work,
      stdio: 'pipe',
    });

  git('init', '-q', '-b', 'main');
  git('config', 'user.email', 't@t');
  git('config', 'user.name', 't');
  git('add', '.');
  git('commit', '-qm', 'init');
  git('init', '-q', '--bare', '-b', 'main', join(dir, 'origin.git'));
  git('remote', 'add', 'origin', join(dir, 'origin.git'));
  git('push', '-q', '-u', 'origin', 'main');
  ctx.settings.update({gitToken: 'unused'});
  await handlers.createWorkspace({
    name: 'App',
    sources: [{kind: 'folder', path: work}],
  });

  const workspaceId = ctx.store.activeWorkspaceId!;
  const made = await handlers.createWorktree(workspaceId, {
    branch: 'other',
    placement: 'cloud',
  });

  const main = ctx.cloud.machine(workspaceId).checkouts[0]!.path;
  const worktree = ctx.store
    .workspace(workspaceId)!
    .worktrees!.find(w => w.id === made.worktreeId)!.repos[0]!.path;

  const entries = (path: string) =>
    readdirSync(path).filter(name => name !== '.git');

  const [thread, another] = ['work', 'more work'].map(text =>
    ctx.store.createThread(workspaceId, text, undefined, undefined, 'cloud'),
  );

  // Threads from before workspaces had machines each have one of their own, so a cloud thread is never another's.
  ctx.store.setActive(workspaceId, another!.id);
  const ofAnother = shown();
  ctx.store.setActive(workspaceId, thread!.id);
  const ofMain = shown();
  await assert.rejects(call('deletePath', 'app/notes.md', ofAnother), CHANGED);
  ctx.store.setThreadsWorktree([thread!.id], made.worktreeId!);

  for (const change of CHANGES) {
    await assert.rejects(call(...change, ofMain), CHANGED, change[0]);
    // An app that doesn't say which checkout it means never could change anything here, where a delete is for good.
    await assert.rejects(call(...change), /Update the app/, change[0]);
  }

  assert.deepEqual(entries(main), ['notes.md']);
  assert.deepEqual(entries(worktree), ['notes.md']);

  await call('deletePath', 'app/notes.md', shown());
  assert.deepEqual(entries(main), ['notes.md']);
  assert.deepEqual(entries(worktree), []);
});
