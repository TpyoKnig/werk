import assert from 'node:assert/strict';
import {test} from 'node:test';

import {
  configFromCatalog,
  DEFAULT_SMALL_MODELS,
  snapshotCatalog,
} from '@n8n-werk/core';

import {AppContext} from '../src/app-context.ts';
import {sessionTools} from '../src/composition/tools.ts';
import {resolveRuntime} from '../src/runtime.ts';

function fixture() {
  const parent = {projectId: 'p', worktreeId: null, orchestratorGroupId: 'g'};
  const catalog = snapshotCatalog();
  assert.ok(DEFAULT_SMALL_MODELS.anthropic);
  const config = configFromCatalog(
    catalog,
    'anthropic',
    DEFAULT_SMALL_MODELS.anthropic,
  );

  assert.ok(config);
  const ctx = {
    bots: {ofProject: () => undefined},
    store: {
      project: () => ({id: 'p', sources: [], groups: [{id: 'g'}]}),
      placement: () => 'local',
      thread: (id: string) => {
        if (id === 'parent') return parent;
        if (id === 'child') return {startedBy: 'parent'};

        return undefined;
      },
    },
    settings: {
      featureFlag: (id: string) => id === 'projects',
      modelFor: () => config,
      models: [config],
      connection: () => ({config, keys: {model: 'test'}, env: {}}),
    },
  } as unknown as AppContext;

  return {ctx, catalog};
}

test('an orchestrator never opens a checkout, even with a null worktree id', async () => {
  const {ctx, catalog} = fixture();
  const {sandbox} = resolveRuntime(
    ctx.settings,
    ctx.store,
    catalog,
    () => assert.fail('opened a local sandbox'),
    'p',
    'parent',
  );

  assert.deepEqual(sandbox.mounts, []);
  assert.equal(sandbox.retarget, undefined);
  await assert.rejects(sandbox.exec('git status'), /no filesystem/);
  await assert.rejects(sandbox.readAbsolute('/README.md'), /no filesystem/);
  await assert.rejects(sandbox.writeFile('README.md', ''), /no filesystem/);
});

test('orchestrator offers scoped reads and coordination without general execution', async () => {
  const {ctx} = fixture();
  const provider = await sessionTools(ctx)('p', 'parent');
  assert.equal(provider.omitBuiltins, true);
  assert.deepEqual(Object.keys(provider.tools).sort(), [
    'ask_user',
    'project_brief',
    'project_files',
    'project_threads',
    'read_project_thread',
    'remember_in_project',
    'search_workspace_memory',
  ]);

  assert.deepEqual(
    provider.deferred?.map(ns => Object.keys(ns.tools)),
    [['werk_threads']],
  );

  const parse = provider.deferred?.[0]?.tools.werk_threads?.spec.parse;
  assert.ok(parse);
  const item = {title: 'Test', branch: 'test', prompt: 'Do it'};
  assert.ok(parse({action: 'plan', items: [item]}).ok);
  assert.ok(!parse({action: 'plan', items: Array(6).fill(item)}).ok);
  assert.ok(parse({action: 'message', thread: 'child', message: 'Status?'}).ok);
  assert.ok(parse({action: 'message', thread: 'other', message: 'Status?'}).ok);

  assert.ok(!parse({action: 'update', archived: true}).ok);
  assert.ok(!parse({action: 'schedule', prompt: 'Do it'}).ok);
});

test('only ordinary threads participate in checkout Git operations', async () => {
  const place = {projectId: 'p', worktreeId: null, placement: 'local' as const};
  const parent = {...place, id: 'parent', orchestratorGroupId: 'g'};
  const ctx = {
    store: {
      thread: () => parent,
      threads: [parent, {...place, id: 'child', startedBy: 'parent'}],
    },
  } as unknown as AppContext;

  assert.deepEqual(AppContext.prototype.threadsIn.call(ctx, place), ['child']);
  assert.deepEqual(
    await AppContext.prototype.threadRepos.call(ctx, 'parent'),
    [],
  );
});

test('deleting the group during session startup prevents unarchive and releases the lease', async () => {
  let deleted = false;
  let released = false;
  const ctx = {
    __proto__: AppContext.prototype,
    orchestratorTurns: new Map(),
    startingTurns: new Set<string>(),
    threads: {
      running: () => false,
      session: async () => {
        deleted = true;

        return {running: false};
      },
    },
    ensureCatalogForModel: async () => {},
    store: {
      thread: () => ({
        projectId: 'p',
        orchestratorGroupId: 'g',
        archivedAt: deleted ? 1 : undefined,
      }),
      project: () => ({groups: deleted ? [] : [{id: 'g'}]}),
      acquireThreadLease: async () => true,
      releaseThreadLease: async () => {
        released = true;
      },
      updateThread: () => assert.fail('unarchived an orphaned orchestrator'),
    },
  } as unknown as AppContext;

  await assert.rejects(
    AppContext.prototype.startTurn.call(ctx, 'parent', {
      text: 'resume',
      attachments: [],
    }),
    /no longer active/,
  );

  assert.ok(released);
});
