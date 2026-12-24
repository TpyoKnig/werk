import assert from 'node:assert/strict';
import {mkdirSync, mkdtempSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {test} from 'node:test';

import {createHost} from '../src/index.ts';
import {testEnv} from './host-env.ts';

test('a named project follows a blank thread through first send and sub-thread creation', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'loop-groupdraft-'));
  const env = testEnv(join(dir, 'data'));
  const {handlers, context: ctx} = await createHost({
    env: {...env, featureFlags: {projects: true}},
    loadCatalog: false,
  });

  t.mock.method(ctx, 'runtime', () => ({}));
  t.mock.method(ctx, 'startTurn', async () => {});
  await handlers.createProject({
    name: 'App',
    sources: [{kind: 'folder', path: dir}],
  });

  const id = ctx.store.activeProjectId;
  assert.ok(id);
  await handlers.saveWorkspaceGroup(
    id,
    {
      id: 'g',
      name: 'Launch',
      description: '',
      notes: '',
      issueIds: [],
      linearProjectIds: [],
      worktreeIds: [],
    },
    'create',
  );

  assert.throws(
    () => handlers.newThread(id, null, undefined, null, 'missing'),
    /not found/,
  );

  handlers.newThread(id, null, undefined, null, 'g');
  // A cloud-only host moves a local draft to Cloud; a disconnected desktop moves it back.
  ctx.env.cloudOnly = true;
  assert.equal(ctx.cloudChanged(), true);
  assert.equal(ctx.store.draftPlacement, 'cloud');
  assert.equal(ctx.workspace().activeDraftGroupId, 'g');
  ctx.env.cloudOnly = false;
  assert.equal(ctx.cloudChanged(), true);
  assert.equal(ctx.store.draftPlacement, 'local');
  assert.equal(ctx.workspace().activeDraftGroupId, 'g');
  await handlers.sendMessage({text: 'Parent', attachments: []});
  const parent = ctx.store.activeThreadId;
  assert.ok(parent);
  assert.equal(ctx.store.thread(parent)?.workspaceGroupId, 'g');
  handlers.newThread(id, null, undefined, parent);
  await handlers.sendMessage({text: 'Child', attachments: []});
  const child = ctx.store.activeThreadId;
  assert.ok(child);
  assert.equal(ctx.store.thread(child)?.workspaceGroupId, 'g');
  assert.equal(ctx.store.thread(child)?.startedBy, parent);
  const membership = () =>
    ctx.workspace().threads.find(thread => thread.id === parent)
      ?.workspaceGroupId;

  assert.equal(membership(), 'g');
  await handlers.moveThreadToGroup(id, 'default', parent);
  assert.equal(membership(), undefined);
  handlers.newThread(id);
  assert.equal(ctx.store.draftGroupId, undefined);

  // Deleting the project a blank thread is in moves it out, and devices showing it are told.
  const inGroup = await handlers.newThread(id, null, undefined, null, 'g');
  const push = t.mock.method(ctx, 'broadcastSession');
  const {revision} = await handlers.workspaceGroupImpact(id, 'g');
  await handlers.deleteWorkspaceGroup(id, 'g', revision);
  assert.notEqual(ctx.store.draftRevision, inGroup);
  assert.equal(push.mock.callCount(), 1);
});

test('a sub-thread is drafted where its parent works, and only while its page is open', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'loop-subdraft-'));
  const work = join(dir, 'app');
  mkdirSync(work);
  const host = await createHost({
    env: testEnv(join(dir, 'data')),
    loadCatalog: false,
  });

  const {handlers, context: ctx} = host;
  await handlers.createProject({
    name: 'App',
    sources: [{kind: 'folder', path: work}],
  });

  const projectId = ctx.store.activeProjectId!;
  const parent = ctx.store.createThread(projectId, 'Parent').id;

  handlers.newThread(projectId, null, undefined, parent);
  assert.equal(ctx.workspace().activeThreadId, null);
  assert.equal(ctx.workspace().activeDraftParentId, parent);

  // Opening a thread lets go of the draft's parent; a plain new thread has none.
  handlers.openThread(parent);
  assert.equal(ctx.workspace().activeDraftParentId, null);
  handlers.newThread(projectId);
  assert.equal(ctx.workspace().activeDraftParentId, null);

  assert.throws(() => handlers.newThread(projectId, null, undefined, 'nope'));

  // Sub-threads go one level deep: a sub-thread can't take one of its own.
  const child = ctx.store.createThread(
    projectId,
    'Child',
    undefined,
    undefined,
    'local',
    {
      startedBy: parent,
    },
  ).id;

  assert.throws(
    () => handlers.newThread(projectId, null, undefined, child),
    /one level deep/,
  );
});
