import assert from 'node:assert/strict';
import {execFileSync} from 'node:child_process';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  writeFileSync,
} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {test} from 'node:test';
import {setTimeout as sleep} from 'node:timers/promises';

import {listProviders} from '@n8n-werk/core';
import {
  type CloudProvider,
  CloudSandbox,
  localBoxes,
  localMachines,
} from '@n8n-werk/sandbox';

import {memoryStorage} from '../src/data/memory-storage.ts';
import {ArchivePurger, createHost, type Host} from '../src/index.ts';
import {testEnv} from './host-env.ts';
import {runBy} from './run-helper.ts';

const git = (cwd: string, ...args: string[]) =>
  execFileSync('git', args, {cwd, encoding: 'utf8'}).trim();

/** A laptop checkout whose `origin` is a bare repository, as if on GitHub. */
function checkout(dir: string) {
  const origin = join(dir, 'origin.git');
  const work = join(dir, 'app');
  mkdirSync(work);
  git(dir, 'init', '--bare', '-b', 'main', origin);
  git(work, 'init', '-b', 'main');
  git(work, 'config', 'user.email', 't@t');
  git(work, 'config', 'user.name', 't');
  git(work, 'commit', '--allow-empty', '-m', 'init');
  git(work, 'remote', 'add', 'origin', origin);
  git(work, 'push', '-u', 'origin', 'main');

  return {origin, work};
}

test('a cloud thread works, commits and pushes in its box, never in the laptop checkout', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'loop-cloud-'));
  const {origin, work} = checkout(dir);
  const boxes = localBoxes(join(dir, 'boxes'));
  const host = await createHost({
    env: {
      ...testEnv(join(dir, 'data')),
      cloudProvider: boxes,
      featureFlags: {cloud: true},
    },
    loadCatalog: false,
  });

  host.context.settings.update({gitToken: 'ghp_test'});

  const {handlers, context: ctx} = host;
  await handlers.createWorkspace({
    name: 'App',
    sources: [{kind: 'folder', path: work}],
  });

  const workspaceId = ctx.store.activeWorkspaceId!;
  assert.deepEqual(ctx.appState().placements, ['local', 'cloud']);

  handlers.newThread(workspaceId, null, 'cloud');
  assert.equal(ctx.appState().activePlacement, 'cloud');
  const threadId = ctx.store.createThread(
    workspaceId,
    'Add a readme',
    undefined,
    undefined,
    ctx.store.draftPlacement,
  ).id;

  assert.equal(ctx.store.thread(threadId)?.placement, 'cloud');
  ctx.activate(workspaceId, threadId);

  const box = ctx.cloud.sandbox(workspaceId, threadId);
  assert.ok(box instanceof CloudSandbox);
  await box.writeFile('README.md', 'hello\n');

  // The project's machine was saved with the project, so every Cloud thread finds it again after a restart.
  assert.ok(ctx.store.workspace(workspaceId)?.cloud?.boxId);
  assert.equal(ctx.store.thread(threadId)?.cloudBoxId, undefined);
  assert.equal(existsSync(join(work, 'README.md')), false);

  const file = await handlers.findFile('README.md');
  assert.deepEqual(file, {folder: 'app', relative: 'README.md'});
  const read = await handlers.readFile('README.md');
  assert.equal(read.type === 'text' && read.text, 'hello\n');

  const state = await handlers.getGitState(threadId, ['README.md']);
  assert.deepEqual(state.uncommittedPaths, ['README.md']);
  const diff = await handlers.getFileDiff(threadId, 'README.md');
  assert.equal(diff.additions, 1);

  const committed = await handlers.commitChanges(
    threadId,
    ['README.md'],
    'Add readme',
  );

  assert.equal(committed.uncommitted, 0);
  assert.equal(committed.unpushed, 1);
  const pushed = await handlers.pushChanges(threadId, ['README.md']);
  assert.equal(pushed.unpushed, 0);

  // Cloud is on the remote's branch, as Local would be, and pushes there; the laptop's checkout is untouched.
  assert.match(git(origin, 'log', '--oneline', 'main'), /Add readme/);
  assert.equal(git(work, 'status', '--porcelain'), '');

  // Snapshots run against the box too.
  const repos = await ctx.threadRepos(threadId);
  assert.equal(repos.length, 1);
  assert.equal(repos[0]!.dir, box.mounts[0]!.path);
  assert.equal(
    await repos[0]!.host.readFile(`${repos[0]!.dir}/README.md`),
    'hello\n',
  );

  // Deleting a thread keeps the project's machine; resetting Cloud removes it.
  handlers.deleteThread(threadId);
  await new Promise(r => setTimeout(r, 50));
  assert.equal(boxes.boxes.size, 1);
  await ctx.cloud.destroyMachine(workspaceId);
  assert.equal(boxes.boxes.size, 0);
  assert.equal(
    readFileSync(join(work, '.git', 'HEAD'), 'utf8').trim(),
    'ref: refs/heads/main',
  );

  host.dispose();
});

test('workspaces on one disk keep their own checkouts, and deleting one leaves the others', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'loop-cloud-'));
  const {work} = checkout(dir);

  const start = async () => {
    const host = await createHost({
      env: {
        ...testEnv(join(dir, 'data')),
        cloudProvider: localMachines(join(dir, 'machines')),
        featureFlags: {cloud: true},
      },
      loadCatalog: false,
    });

    host.context.settings.update({gitToken: 'ghp_test'});

    return host;
  };

  const first = await start();
  const {store, cloud} = first.context;

  // The same repository in each, so its folder has the same name.
  const [kept, deleted, later] = ['Kept', 'Deleted', 'Later'].map(
    name =>
      store.createWorkspace({name, sources: [{kind: 'folder', path: work}]}).id,
  );

  assert.ok(kept && deleted && later);

  for (const id of [kept, deleted, later])
    await cloud.place(id, null).writeFile('note.txt', id);

  const note = (id: string) =>
    join(dir, 'machines', id, 'workspace', 'app', 'note.txt');

  for (const id of [kept, deleted, later])
    assert.equal(readFileSync(note(id), 'utf8'), id);

  const boxId = store.workspace(later)?.cloud?.boxId;
  await cloud.destroyMachine(deleted);
  assert.equal(existsSync(join(dir, 'machines', deleted)), false);
  assert.equal(readFileSync(note(kept), 'utf8'), kept);
  await first.dispose();

  // After a restart: work is found again, and a workspace not opened since can still be deleted.
  const second = await start();
  await second.context.cloud.destroyMachine(later, boxId);
  assert.equal(existsSync(join(dir, 'machines', later)), false);
  assert.equal(
    await second.context.cloud.place(kept, null).readFile('note.txt'),
    kept,
  );

  await second.dispose();
});

test('deleting a workspace while its machine is being made leaves none behind', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'loop-cloud-'));
  const {work} = checkout(dir);
  const machines = localMachines(join(dir, 'machines'));
  let release = () => {};
  const held = new Promise<void>(r => (release = r));
  let asked = () => {};
  const creating = new Promise<void>(r => (asked = r));
  const host = await createHost({
    env: {
      ...testEnv(join(dir, 'data')),
      cloudProvider: {
        ...machines,
        forWorkspace(workspaceId) {
          const own = machines.forWorkspace!(workspaceId);

          return {
            ...own,
            async create(opts) {
              asked();
              await held;

              return own.create(opts);
            },
          };
        },
      },
      featureFlags: {cloud: true},
    },
    loadCatalog: false,
  });

  host.context.settings.update({gitToken: 'ghp_test'});
  const {store, cloud} = host.context;
  const workspaceId = store.createWorkspace({
    name: 'App',
    sources: [{kind: 'folder', path: work}],
  }).id;

  const ready = cloud
    .place(workspaceId, null)
    .ready()
    .catch(() => {});

  await creating;
  host.handlers.deleteWorkspace(workspaceId);
  release();
  await ready;

  const folder = join(dir, 'machines', workspaceId);
  for (let tries = 0; tries < 200 && existsSync(folder); tries++)
    await sleep(10);
  assert.equal(existsSync(folder), false);

  await host.dispose();
});

/** A host on `dir`'s data, using `cloudProvider`: started again on the same `dir`, it is the app restarted. */
async function cloudHost(dir: string, cloudProvider: CloudProvider) {
  const host = await createHost({
    env: {
      ...testEnv(join(dir, 'data')),
      cloudProvider,
      featureFlags: {cloud: true},
    },
    loadCatalog: false,
  });

  host.context.settings.update({gitToken: 'ghp_test'});

  return host;
}

async function until(done: () => boolean) {
  for (let tries = 0; tries < 200 && !done(); tries++) await sleep(10);
  assert.ok(done());
}

/** A workspace with a box saved for it, and a thread from before workspace machines with one of its own. */
async function workspaceWithBoxes(
  host: Host,
  work: string,
  boxes: CloudProvider,
) {
  const {store} = host.context;
  const workspaceId = store.createWorkspace({
    name: 'App',
    sources: [{kind: 'folder', path: work}],
  }).id;

  const threadId = store.createThread(
    workspaceId,
    'Old thread',
    undefined,
    undefined,
    'cloud',
  ).id;

  const machine = await boxes.create({labels: {}});
  const own = await boxes.create({labels: {}});
  store.updateCloud(workspaceId, {boxId: machine, state: 'ready'});
  store.updateThread(threadId, {cloudBoxId: own});

  return {workspaceId, threadId, machine, own};
}

for (const [how, remove] of [
  [
    'resetting Cloud',
    async (host, {workspaceId, machine}) => {
      await assert.rejects(
        async () => host.handlers.resetCloud(workspaceId),
        /offline/,
      );

      return [machine];
    },
  ],
  [
    'deleting the workspace',
    async (host, {workspaceId, machine, own}) => {
      host.handlers.deleteWorkspace(workspaceId);

      return [machine, own];
    },
  ],
  [
    'deleting a thread with a box of its own',
    async (host, {threadId, own}) => {
      host.handlers.deleteThread(threadId);

      return [own];
    },
  ],
] as [
  string,
  (
    host: Host,
    made: Awaited<ReturnType<typeof workspaceWithBoxes>>,
  ) => Promise<string[]>,
][]) {
  test(`a box whose delete fails while ${how} is deleted later, after a restart`, async () => {
    const dir = mkdtempSync(join(tmpdir(), 'loop-cloud-'));
    const {work} = checkout(dir);
    const boxes = localBoxes(join(dir, 'boxes'));
    let offline = true;
    const asked: string[] = [];
    const provider: CloudProvider = {
      ...boxes,
      async delete(id) {
        asked.push(id);
        if (offline) throw new Error('The provider is offline.');

        return boxes.delete(id);
      },
    };

    const first = await cloudHost(dir, provider);
    const gone = await remove(
      first,
      await workspaceWithBoxes(first, work, boxes),
    );
    await until(() => gone.every(id => asked.includes(id)));
    await first.dispose();

    // Still offline: the boxes stay recorded.
    const second = await cloudHost(dir, provider);
    await new ArchivePurger(second.context).runOnce();
    for (const id of gone) assert.ok(boxes.boxes.has(id));

    offline = false;
    await new ArchivePurger(second.context).runOnce();
    for (const id of gone) assert.equal(boxes.boxes.has(id), false);

    // Done with: they aren't asked for again.
    const count = asked.length;
    await second.context.cloud.retryDeletes();
    assert.equal(asked.length, count);
    await second.dispose();
  });
}

for (const unavailable of ['disabled', 'unconfigured'] as const) {
  test(`pending deletes wait quietly while Cloud is ${unavailable}`, async t => {
    const dir = mkdtempSync(join(tmpdir(), 'loop-cloud-'));
    const boxes = localBoxes(join(dir, 'boxes'));
    let offline = true;
    const provider: CloudProvider = {
      ...boxes,
      async delete(id) {
        if (offline) throw new Error('The provider is offline.');

        return boxes.delete(id);
      },
    };
    const host = await cloudHost(dir, provider);
    const {cloud, settings, env} = host.context;

    try {
      const id = await boxes.create({labels: {}});
      await assert.rejects(cloud.provider().delete(id), /offline/);
      offline = false;

      if (unavailable === 'disabled')
        settings.update({featureFlags: {cloud: false}});
      else env.cloudProvider = undefined;

      const warnings = t.mock.method(console, 'warn', () => {});
      await cloud.retryDeletes();
      assert.equal(warnings.mock.callCount(), 0);
      assert.ok(boxes.boxes.has(id));

      settings.update({featureFlags: {cloud: true}, gitToken: null});
      env.cloudProvider = provider;
      // Deleting an existing box needs the provider, not a token for cloning.
      await cloud.retryDeletes();
      assert.equal(boxes.boxes.has(id), false);
      assert.equal(warnings.mock.callCount(), 0);
    } finally {
      await host.dispose();
    }
  });
}

test('a box still being set up when the app quits after a reset is deleted on the next start', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'loop-cloud-'));
  const {work} = checkout(dir);
  const boxes = localBoxes(join(dir, 'boxes'));
  let asked = () => {};
  const waking = new Promise<void>(r => (asked = r));
  const first = await cloudHost(dir, {
    ...boxes,
    // Waking never ends, so the reset's delete, which waits for it, never starts.
    start: () => {
      asked();

      return new Promise<void>(() => {});
    },
  });

  const {workspaceId, machine} = await workspaceWithBoxes(first, work, boxes);
  void first.context.cloud.place(workspaceId, null).ready();
  await waking;
  // Never returns: it waits for the delete.
  void first.handlers.resetCloud(workspaceId);
  // A retry meanwhile leaves the box to that delete, which is waiting for the set-up.
  await first.context.cloud.retryDeletes();
  assert.ok(boxes.boxes.has(machine));
  await first.context.store.flush();
  await sleep(50);
  await first.dispose(0);

  const second = await cloudHost(dir, boxes);
  await second.context.cloud.retryDeletes();
  assert.equal(boxes.boxes.has(machine), false);
  await second.dispose();
});

test('a failed delete on a shared disk is left until the workspace has no newer box there', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'loop-cloud-'));
  const {work} = checkout(dir);
  const machines = localMachines(join(dir, 'machines'));
  let offline = true;
  const host = await cloudHost(dir, {
    ...machines,
    forWorkspace(workspaceId) {
      const own = machines.forWorkspace!(workspaceId);

      return {
        ...own,
        async delete(id) {
          if (offline) throw new Error('The provider is offline.');

          return own.delete(id);
        },
      };
    },
  });

  const {handlers, context: ctx} = host;
  const workspaceId = ctx.store.createWorkspace({
    name: 'App',
    sources: [{kind: 'folder', path: work}],
  }).id;

  await ctx.cloud.place(workspaceId, null).ready();
  await assert.rejects(async () => handlers.resetCloud(workspaceId), /offline/);
  offline = false;

  await ctx.cloud.place(workspaceId, null).ready();
  const file = join(dir, 'machines', workspaceId, 'workspace', 'new-work');
  writeFileSync(file, '');
  await ctx.cloud.retryDeletes();
  assert.ok(existsSync(file));

  // Reset again: nothing newer to lose, and the old one goes too.
  await handlers.resetCloud(workspaceId);
  await ctx.cloud.retryDeletes();
  assert.equal(existsSync(join(dir, 'machines', workspaceId)), false);
  await host.dispose();
});

test('resetting Cloud gives an open thread a new session', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'loop-cloud-'));
  const {work} = checkout(dir);
  const host = await createHost({
    env: {
      ...testEnv(join(dir, 'data')),
      cloudProvider: localBoxes(join(dir, 'boxes')),
      featureFlags: {cloud: true},
    },
    loadCatalog: false,
  });

  const {handlers, context: ctx} = host;
  ctx.settings.update({gitToken: 'ghp_test'});
  // A session only needs a model to be configured; nothing is sent to it.
  const credentialId = ctx.settings.addCredential(
    {
      name: 'Local',
      providerId: 'custom',
      adapter: 'openai-compatible',
      apiKey: 'key',
      baseURL: 'http://127.0.0.1:9/v1',
    },
    listProviders(ctx.catalog),
  );
  ctx.settings.addModels(
    [
      {
        kind: 'custom',
        name: 'Model',
        modelId: 'model',
        credentialId,
        contextWindow: 8000,
        reasoning: [],
      },
    ],
    ctx.catalog,
  );

  const workspaceId = ctx.store.createWorkspace({
    name: 'App',
    sources: [{kind: 'folder', path: work}],
  }).id;

  const threadId = ctx.store.createThread(
    workspaceId,
    'Thread',
    undefined,
    undefined,
    'cloud',
  ).id;

  const before = await ctx.threads.session(threadId);
  await ctx.cloud.sandbox(workspaceId, threadId).ready();
  await handlers.resetCloud(workspaceId);
  // The old session holds the deleted machine.
  assert.notEqual(await ctx.threads.session(threadId), before);

  await host.dispose();
});

test('without a cloud sandbox set up, new threads stay on this computer', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'loop-cloud-'));
  const {work} = checkout(dir);
  const host = await createHost({
    env: {...testEnv(join(dir, 'data')), featureFlags: {cloud: true}},
    loadCatalog: false,
  });

  host.context.settings.update({gitToken: 'ghp_test'});

  await host.handlers.createWorkspace({
    name: 'App',
    sources: [{kind: 'folder', path: work}],
  });

  const workspaceId = host.context.store.activeWorkspaceId!;
  assert.deepEqual(host.context.appState().placements, ['local']);
  assert.throws(
    () => host.handlers.newThread(workspaceId, null, 'cloud'),
    /need a cloud sandbox provider\. Add one in Settings/,
  );

  host.dispose();
});

test('without a GitHub token, nothing touches a cloud machine: no placement, thread, setup, sandbox or project', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'loop-cloud-'));
  const {work} = checkout(dir);
  const boxes = localBoxes(join(dir, 'boxes'));
  const host = await createHost({
    env: {
      ...testEnv(join(dir, 'data')),
      cloudProvider: boxes,
      featureFlags: {cloud: true},
    },
    loadCatalog: false,
  });

  const {handlers, context: ctx} = host;
  await handlers.createWorkspace({
    name: 'App',
    sources: [{kind: 'folder', path: work}],
  });

  const workspaceId = ctx.store.activeWorkspaceId!;
  const noToken = /need a GitHub token.*Settings → Cloud/;

  assert.deepEqual(ctx.appState().placements, ['local']);
  assert.match(ctx.cloud.setupProblem()!, noToken);
  assert.throws(() => handlers.newThread(workspaceId, null, 'cloud'), noToken);
  assert.throws(() => handlers.setupCloud(workspaceId, []), noToken);
  assert.throws(() => ctx.cloud.machine(workspaceId), noToken);
  assert.throws(() => ctx.cloud.sandbox(workspaceId, 't-1'), noToken);
  assert.equal(boxes.boxes.size, 0);

  // The token alone makes it available; taking it away again closes it.
  ctx.settings.update({gitToken: 'ghp_test'});
  assert.deepEqual(ctx.appState().placements, ['local', 'cloud']);
  ctx.settings.update({gitToken: null});
  assert.deepEqual(ctx.appState().placements, ['local']);
  host.dispose();

  // A host that runs everything in the cloud won't even make the project.
  const cloudOnly = await createHost({
    env: {
      ...testEnv(join(dir, 'data-cloud')),
      cloudProvider: localBoxes(join(dir, 'boxes-cloud')),
      cloudOnly: true,
    },
    loadCatalog: false,
  });

  await assert.rejects(
    async () =>
      cloudOnly.handlers.createWorkspace({
        name: 'Remote',
        sources: [{kind: 'repo', url: 'https://example.com/acme/app.git'}],
      }),
    noToken,
  );

  assert.equal(cloudOnly.context.store.workspaces.length, 0);
  cloudOnly.dispose();
});

test('with the cloud flag off, cloud stays hidden even with a sandbox set up, until the flag is turned on', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'loop-cloud-'));
  const {work} = checkout(dir);
  const host = await createHost({
    env: {
      ...testEnv(join(dir, 'data')),
      cloudProvider: localBoxes(join(dir, 'boxes')),
    },
    loadCatalog: false,
  });

  host.context.settings.update({gitToken: 'ghp_test'});

  await host.handlers.createWorkspace({
    name: 'App',
    sources: [{kind: 'folder', path: work}],
  });

  const ctx = host.context;
  const workspaceId = ctx.store.activeWorkspaceId!;
  assert.equal(ctx.settings.featureFlags.cloud, false);
  assert.deepEqual(ctx.appState().placements, ['local']);
  assert.throws(
    () => host.handlers.newThread(workspaceId, null, 'cloud'),
    /Cloud is turned off/,
  );

  host.handlers.updateSettings({featureFlags: {cloud: true}});
  assert.equal(ctx.settings.featureFlags.cloud, true);
  assert.deepEqual(ctx.appState().placements, ['local', 'cloud']);

  host.handlers.updateSettings({featureFlags: {cloud: false}});
  assert.deepEqual(ctx.appState().placements, ['local']);

  host.dispose();
});

test('turning the cloud flag off stops the machine and hides cloud threads everywhere, until it is on again', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'loop-cloud-'));
  const {work} = checkout(dir);
  const boxes = localBoxes(join(dir, 'boxes'));
  const host = await createHost({
    env: {
      ...testEnv(join(dir, 'data')),
      cloudProvider: boxes,
      featureFlags: {cloud: true},
    },
    loadCatalog: false,
  });

  host.context.settings.update({gitToken: 'ghp_test'});

  const {handlers, context: ctx} = host;
  await handlers.createWorkspace({
    name: 'App',
    sources: [{kind: 'folder', path: work}],
  });

  const workspaceId = ctx.store.activeWorkspaceId!;
  const local = ctx.store.createThread(workspaceId, 'On the laptop').id;
  handlers.newThread(workspaceId, null, 'cloud');
  const cloud = ctx.store.createThread(
    workspaceId,
    'In the cloud',
    undefined,
    undefined,
    'cloud',
  ).id;

  ctx.activate(workspaceId, cloud);
  await ctx.cloud.sandbox(workspaceId, cloud).writeFile('README.md', 'hi\n');
  assert.deepEqual([...boxes.boxes.values()], ['running']);

  handlers.updateSettings({featureFlags: {cloud: false}});
  await new Promise(r => setTimeout(r, 50));

  // The machine is stopped, not left running until it idles out.
  assert.deepEqual([...boxes.boxes.values()], ['stopped']);
  // The open cloud thread gives way to a blank one on this computer.
  assert.equal(ctx.store.activeThreadId, null);
  assert.equal(ctx.appState().activePlacement, 'local');
  // No list is sent the cloud thread, and opening it by id says why.
  const ids = ctx.appState().threads.map(t => t.id);
  assert.ok(ids.includes(local));
  assert.ok(!ids.includes(cloud));
  await assert.rejects(
    async () => handlers.openThread(cloud),
    /Cloud is turned off/,
  );

  // Archiving the local thread doesn't open the hidden one next.
  ctx.activate(workspaceId, local);
  await handlers.archiveThreads([local], true);
  assert.notEqual(ctx.store.activeThreadId, cloud);

  // Its data was kept: it's back with the flag.
  handlers.updateSettings({featureFlags: {cloud: true}});
  assert.ok(ctx.appState().threads.some(t => t.id === cloud));
  await handlers.openThread(cloud);
  assert.equal(ctx.store.activeThreadId, cloud);

  await host.dispose();
});

test('quitting stops the cloud machines', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'loop-cloud-'));
  const {work} = checkout(dir);
  const boxes = localBoxes(join(dir, 'boxes'));
  const host = await createHost({
    env: {
      ...testEnv(join(dir, 'data')),
      cloudProvider: boxes,
      featureFlags: {cloud: true},
    },
    loadCatalog: false,
  });

  host.context.settings.update({gitToken: 'ghp_test'});

  await host.handlers.createWorkspace({
    name: 'App',
    sources: [{kind: 'folder', path: work}],
  });

  const workspaceId = host.context.store.activeWorkspaceId!;
  await host.context.cloud.machine(workspaceId).ready();
  assert.deepEqual([...boxes.boxes.values()], ['running']);

  await host.dispose();
  assert.deepEqual([...boxes.boxes.values()], ['stopped']);
});

test('a repository known only by URL is a project for cloud threads', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'loop-cloud-'));
  const {origin} = checkout(dir);
  const host = await createHost({
    env: {
      ...testEnv(join(dir, 'data')),
      cloudProvider: localBoxes(join(dir, 'boxes')),
      cloudOnly: true,
    },
    loadCatalog: false,
  });

  host.context.settings.update({gitToken: 'ghp_test'});

  const ctx = host.context;
  await host.handlers.createWorkspace({
    name: 'Remote',
    sources: [{kind: 'repo', url: `https://example.com/acme/app.git`}],
  });

  const project = ctx.store.workspace(ctx.store.activeWorkspaceId)!;
  assert.equal(project.sources[0]!.name, 'app');
  assert.deepEqual(ctx.appState().placements, ['cloud']);
  assert.equal(ctx.appState().activePlacement, 'cloud');
  assert.throws(
    () => host.handlers.newThread(project.id, null, 'local'),
    /run in the cloud/,
  );

  // The URL is cloned in the box (a local path stands in for the remote here).
  const source = project.sources[0]!;
  assert.equal(source.kind, 'repo');
  if (source.kind === 'repo') source.url = origin;
  const box = ctx.cloud.sandbox(project.id, 't-1');
  const res = await box.exec('git rev-parse --abbrev-ref HEAD');
  assert.match(res.output, /main/);
  // Direct box creation outside setupCloud must mark project.cloud.state as 'ready', not stuck in 'setting-up'.
  assert.equal(ctx.store.workspace(project.id)?.cloud?.state, 'ready');
  host.dispose();
});

test('project with legacy stuck setting-up box (no setupThreadId) self-heals to ready in public workspace', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'loop-cloud-heal-'));
  const {origin} = checkout(dir);
  const host = await createHost({
    env: {
      ...testEnv(join(dir, 'data')),
      cloudProvider: localBoxes(join(dir, 'boxes')),
      cloudOnly: true,
    },
    loadCatalog: false,
  });

  host.context.settings.update({gitToken: 'ghp_test'});
  await host.handlers.createWorkspace({
    name: 'Legacy',
    sources: [{kind: 'repo', url: origin}],
  });

  const ctx = host.context;
  const workspaceId = ctx.store.activeWorkspaceId!;
  // Simulate a previously persisted broken record: boxId set, state 'setting-up', no setupThreadId.
  ctx.store.updateCloud(workspaceId, {
    state: 'setting-up',
    boxId: 'box-legacy-1',
    setupThreadId: undefined,
  });

  const pub = ctx.appState().workspaces.find(p => p.id === workspaceId);
  assert.equal(pub?.cloud?.state, 'ready');
  host.dispose();
});

test('cloud sandbox progress does not leak to an active local thread on the same project', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'loop-cloud-progress-'));
  const {work} = checkout(dir);
  const host = await createHost({
    env: {
      ...testEnv(join(dir, 'data')),
      cloudProvider: localBoxes(join(dir, 'boxes')),
    },
    loadCatalog: false,
  });

  host.context.settings.update({
    gitToken: 'ghp_test',
    featureFlags: {cloud: true},
  });

  const ctx = host.context;
  const project = ctx.store.createWorkspace({
    name: 'LocalAndCloud',
    sources: [{kind: 'folder', path: work}],
  });

  const localThread = ctx.store.createThread(
    project.id,
    'local work',
    undefined,
    undefined,
    'local',
  );

  ctx.activate(project.id, localThread.id);

  const seen: {threadId: string; message: string | null}[] = [];
  ctx.events.subscribe((name, payload) => {
    if (name === 'cloudProgress') {
      seen.push(payload as {threadId: string; message: string | null});
    }
  });

  // Trigger cloud sandbox preparation for a background cloud call (e.g. git status) while localThread is active.
  await ctx.cloud
    .sandbox(project.id, 'bg-thread')
    .exec('git rev-parse --abbrev-ref HEAD');

  assert.equal(
    seen.some(e => e.threadId === localThread.id),
    false,
    'active local thread must not receive cloudProgress events',
  );

  host.dispose();
});

test('cloud-only claim clears local-only worktreeId, blocks active remote lease, and desktop can reclaim ownership', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'loop-cloud-claim-'));
  const {work} = checkout(dir);
  const sharedStorage = memoryStorage();

  // 1. Desktop creates a project with a local worktree and a local thread in it.
  const desktop = await createHost({
    env: {
      ...testEnv(join(dir, 'desktop-data')),
      cloudProvider: localBoxes(join(dir, 'boxes')),
    },
    storage: sharedStorage,
    loadCatalog: false,
  });

  const project = desktop.context.store.createWorkspace({
    name: 'Shared',
    sources: [{kind: 'folder', path: work}],
  });

  const wtId = 'wt-local-1';
  desktop.context.store.workspaceRepo.addWorktree(project.id, {
    id: wtId,
    name: 'feat-local',
    repos: [{repoRoot: work, path: work, branch: 'main', baseBranch: 'main'}],
    createdAt: Date.now(),
  });

  const thread = desktop.context.store.createThread(
    project.id,
    'started locally',
    undefined,
    wtId,
    'local',
  );

  assert.equal(desktop.context.store.thread(thread.id)?.worktreeId, wtId);
  await desktop.context.store.flush();

  // 2. Cloud-only host shares the same storage (different hostId). While the desktop runs the thread, a message from the web waits for it.
  const cloud = await createHost({
    env: {
      ...testEnv(join(dir, 'cloud-data')),
      cloudProvider: localBoxes(join(dir, 'boxes')),
      cloudOnly: true,
    },
    storage: sharedStorage,
    loadCatalog: false,
  });

  assert.notEqual(cloud.context.store.hostId, desktop.context.store.hostId);
  cloud.context.activate(project.id, thread.id);

  const {store} = desktop.context;
  const run = await runBy(store, thread.id);
  await cloud.handlers.queueMessage({
    text: 'hello from web',
    attachments: [],
  });

  // With no model set up, a turn ends as soon as it starts.
  const idle = async () => {
    while (
      cloud.context.queue.list(thread.id).length > 0 ||
      desktop.context.queue.list(thread.id).length > 0 ||
      (await store.runs.inbox(thread.id)).length > 0 ||
      (await store.runs.run(thread.id))?.state !== 'idle'
    )
      await new Promise(resolve => setTimeout(resolve, 5));
  };

  let [waiting] = await store.runs.inbox(thread.id);

  while (!waiting) {
    await new Promise(resolve => setTimeout(resolve, 5));
    [waiting] = await store.runs.inbox(thread.id);
  }

  assert.match(JSON.stringify(waiting.body), /hello from web/);

  // Thread metadata must be untouched meanwhile.
  assert.equal(cloud.context.store.thread(thread.id)?.placement, 'local');
  assert.equal(cloud.context.store.thread(thread.id)?.worktreeId, wtId);

  // 3. Once the desktop is done, the cloud-only host claims it: placement -> cloud, local worktreeId -> null.
  await store.runs.withdraw(thread.id, waiting.messageId, run.owner);
  await run.finish();
  await cloud.handlers.queueMessage({text: 'hello from web', attachments: []});
  await cloud.context.store.flush();
  const promoted = cloud.context.store.thread(thread.id)!;
  assert.equal(promoted.placement, 'cloud');
  assert.equal(promoted.worktreeId, null);
  await idle();
  await cloud.context.store.saveThread(thread.id, {history: [], events: []});

  // 4. Desktop reloads from storage: without reclaiming, desktop cannot write; messaging reclaims ownership cleanly.
  await desktop.context.syncFromDisk();
  await assert.rejects(
    () =>
      desktop.context.store.saveThread(thread.id, {history: [], events: []}),
    /owned by another host|NotThreadOwner/i,
  );

  desktop.context.activate(project.id, thread.id);
  await desktop.handlers.queueMessage({
    text: 'hello back from desktop',
    attachments: [],
  });

  await idle();
  await desktop.context.store.saveThread(thread.id, {history: [], events: []});

  cloud.dispose();
  desktop.dispose();
});

test('a synced non-git folder project like Personal runs in a cloud scratch folder without git errors', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'loop-personal-cloud-'));
  const personalDir = join(dir, 'Personal');
  mkdirSync(personalDir);
  const sharedStorage = memoryStorage();

  const desktop = await createHost({
    env: testEnv(join(dir, 'desktop-data')),
    storage: sharedStorage,
    loadCatalog: false,
  });

  const project = desktop.context.store.createWorkspace({
    name: 'Personal',
    sources: [{kind: 'folder', path: personalDir}],
  });

  await desktop.context.store.flush();

  const cloud = await createHost({
    env: {
      ...testEnv(join(dir, 'cloud-data')),
      cloudProvider: localBoxes(join(dir, 'boxes')),
      cloudOnly: true,
    },
    storage: sharedStorage,
    loadCatalog: false,
  });

  cloud.context.settings.update({gitToken: 'ghp_test'});

  const threadId = cloud.context.store.createThread(
    project.id,
    'Initial connection test',
    undefined,
    undefined,
    'cloud',
  ).id;

  cloud.context.activate(project.id, threadId);

  // Before the cloud box exists, git status reports non-git.
  const statusBefore = await cloud.handlers.getWorktreeStatus(
    project.id,
    'cloud',
  );

  assert.equal(statusBefore.git, false);

  // Writing, reading and executing commands in the cloud sandbox works without an origin remote.
  const box = cloud.context.cloud.sandbox(project.id, threadId);
  await box.writeFile('note.txt', 'from phone\n');
  assert.equal(await box.readFile('note.txt'), 'from phone\n');
  const res = await box.exec('cat note.txt');
  assert.equal(res.exitCode, 0);
  assert.equal(res.output, 'from phone\n');
  assert.ok(cloud.context.store.workspace(project.id)?.cloud?.boxId);

  // Turn git snapshots and worktree status skip non-git scratch mounts cleanly.
  assert.deepEqual(await cloud.context.threadRepos(threadId), []);
  const statusAfter = await cloud.handlers.getWorktreeStatus(
    project.id,
    'cloud',
  );

  assert.equal(statusAfter.git, false);

  cloud.dispose();
  desktop.dispose();
});
