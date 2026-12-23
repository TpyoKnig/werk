import assert from 'node:assert/strict';
import {mkdtempSync, realpathSync, rmSync, writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {test} from 'node:test';

import {
  configFromCatalog,
  DEFAULT_SMALL_MODELS,
  snapshotCatalog,
} from '@n8n-werk/core';

import {AppContext} from '../src/app-context.ts';
import {sessionTools} from '../src/composition/tools.ts';
import {projectOrchestratorContext} from '../src/issues/orchestrator-context.ts';
import {resolveRuntime} from '../src/runtime.ts';
import {orchestratorHost} from './orchestrator-host.ts';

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

test('an orchestrator whose project has no folder on this computer has no files or shell', async () => {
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

test("an orchestrator reads its project's folders and writes none of them", async t => {
  const {ctx, project, orchestrator} = await orchestratorHost(t);
  const [source] = ctx.store.project(project.id)!.sources;
  assert.ok(source?.kind === 'folder');
  const main = source.path;
  const inProject = mkdtempSync(join(tmpdir(), 'orchestrator-tree-'));
  const elsewhere = mkdtempSync(join(tmpdir(), 'orchestrator-tree-'));
  t.after(() => {
    rmSync(inProject, {recursive: true, force: true});
    rmSync(elsewhere, {recursive: true, force: true});
  });

  for (const [id, path] of [
    ['mine', inProject],
    ['theirs', elsewhere],
  ] as const)
    ctx.store.addWorktree(
      project.id,
      {
        id,
        createdAt: 1,
        repos: [
          {repoRoot: realpathSync(main), path, branch: `feat/${id}`},
        ] as never,
      },
      'agent',
    );

  ctx.store.moveWorktreesToGroup(project.id, 'release', ['mine']);
  writeFileSync(join(main, 'README.md'), 'hello');

  // The main checkout and its own project's worktree, not another project's.
  const {sandbox} = ctx.runtime(project.id, orchestrator.id);
  assert.deepEqual(
    sandbox.mounts.map(m => m.path),
    [main, inProject].map(dir => realpathSync(dir)),
  );

  assert.equal(
    await sandbox.readFile(`${sandbox.mounts[0]!.name}/README.md`),
    'hello',
  );

  await assert.rejects(
    sandbox.writeFile(`${sandbox.mounts[0]!.name}/README.md`, 'changed'),
    /read-only/,
  );

  // No way out of the sandbox, under any policy; and this test host has no OS isolation, so no commands either.
  assert.equal(sandbox.canEscalate, false);
  await assert.rejects(sandbox.exec('true'), /Commands are unavailable/);

  // The core tools that read and run, without the ones that edit.
  const session = await ctx.threads.session(orchestrator.id);
  const {opts} = session as unknown as {
    opts: {tools: object; sandbox: typeof sandbox};
  };

  const core = Object.keys(opts.tools);

  for (const name of ['read_file', 'search', 'run_command'])
    assert.ok(core.includes(name), name);
  for (const name of ['edit_file', 'multi_edit', 'write_file'])
    assert.ok(!core.includes(name), name);

  // Its folders follow project membership, from the turn after a worktree comes in: each under its own name.
  ctx.store.moveWorktreesToGroup(project.id, 'release', ['theirs']);
  await projectOrchestratorContext(ctx, orchestrator.id);
  assert.deepEqual(
    opts.sandbox.mounts.map(m => m.name),
    ['project', 'project@feat-mine', 'project@feat-theirs'],
  );
});

test('orchestrator keeps its coordination tools, and loses them with its project', async t => {
  const {ctx, project, orchestrator} = await orchestratorHost(t);
  const provider = await sessionTools(ctx)(project.id, orchestrator.id);
  const direct = Object.keys(provider.tools);

  for (const name of ['project_brief', 'remember_in_project', 'run_script'])
    assert.ok(direct.includes(name), name);

  // The readers it had of its own went when it got a thread's.
  for (const name of [
    'project_files',
    'project_threads',
    'read_project_thread',
    'search_workspace_memory',
  ])
    assert.ok(!direct.includes(name), name);

  const werk = provider.deferred?.filter(ns => ns.name === 'werk');
  assert.deepEqual(
    werk?.map(ns => Object.keys(ns.tools).sort()),
    [['werk_mcp', 'werk_threads', 'werk_worktree']],
  );

  const parse = werk?.[0]?.tools.werk_threads?.spec.parse;
  assert.ok(parse);
  const item = {title: 'Test', branch: 'test', prompt: 'Do it'};
  assert.ok(parse({action: 'plan', items: [item]}).ok);
  assert.ok(!parse({action: 'plan', items: Array(6).fill(item)}).ok);
  assert.ok(parse({action: 'list'}).ok);
  // A thread that isn't in the project, here one that doesn't exist, is not its to message.
  assert.ok(!parse({action: 'message', thread: 'other', message: 'Hi'}).ok);

  // Once the project is gone, nothing is.
  ctx.store.updateThread(orchestrator.id, {archivedAt: Date.now()});
  assert.match(
    (parse({action: 'check'}) as {error: string}).error,
    /no longer active/,
  );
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
