import assert from 'node:assert/strict';
import {existsSync, mkdtempSync, rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {test} from 'node:test';

import {runScriptTool} from '@n8n-werk/core';
import {localMachines, LocalSandbox} from '@n8n-werk/sandbox';

import {sessionTools} from '../src/composition/tools.ts';
import {createHost} from '../src/create-host.ts';
import {testEnv} from './host-env.ts';

/** A host whose commands run in `machines` folders, as they do on a sandbox box. */
const sandboxOnlyHost = (
  dir: string,
  cloudProvider = localMachines(join(dir, 'machines')),
  storage?: Parameters<typeof createHost>[0]['storage'],
) =>
  createHost({
    env: {
      ...testEnv(dir),
      cloudOnly: true,
      sandboxOnly: true,
      cloudProvider,
      featureFlags: {cloud: true},
    },
    loadCatalog: false,
    storage,
  });

test('a thread with a box from before workspace machines gets a folder of its own, which deleting it removes alone', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'loop-sandbox-only-'));
  const host = await sandboxOnlyHost(dir);

  try {
    const ctx = host.context;
    ctx.settings.update({gitToken: 'unused'});
    const workspace = ctx.store.createWorkspace({
      name: 'App',
      sources: [{kind: 'folder', path: dir}],
    });

    const legacy = () => {
      const id = ctx.store.createThread(workspace.id, 'Old').id;
      ctx.store.updateThread(id, {cloudBoxId: 'gone', placement: 'cloud'});

      return id;
    };

    const [kept, deleted, unopened] = [legacy(), legacy(), legacy()];
    const box = ctx.cloud.sandbox(workspace.id, kept);
    await box.writeFile('note.txt', 'mine');
    await ctx.cloud
      .sandbox(workspace.id, deleted)
      .writeFile('note.txt', 'theirs');

    await ctx.cloud.destroy(deleted, ctx.store.thread(deleted)!.cloudBoxId);
    await ctx.cloud.destroy(unopened, 'gone');

    assert.equal(await box.readFile('note.txt'), 'mine');
  } finally {
    await host.dispose();
    rmSync(dir, {recursive: true, force: true});
  }
});

test('a thread’s box whose delete fails is retried in the thread’s own folder', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'loop-sandbox-only-'));
  const machines = localMachines(join(dir, 'machines'));
  let offline = true;
  let shared = 0;
  const host = await sandboxOnlyHost(dir, {
    ...machines,
    // The folder boxes would share: a thread's box is never deleted there.
    async delete() {
      shared++;
    },
    forWorkspace(id) {
      const own = machines.forWorkspace!(id);

      return {
        ...own,
        async delete(box: string) {
          if (offline) throw new Error('The sandbox is offline.');

          return own.delete(box);
        },
      };
    },
  });

  try {
    const ctx = host.context;
    ctx.settings.update({gitToken: 'unused'});
    const workspace = ctx.store.createWorkspace({
      name: 'App',
      sources: [{kind: 'folder', path: dir}],
    });

    const thread = ctx.store.createThread(workspace.id, 'Old').id;
    ctx.store.updateThread(thread, {cloudBoxId: 'gone', placement: 'cloud'});
    await ctx.cloud.sandbox(workspace.id, thread).writeFile('note.txt', 'mine');
    const box = ctx.store.thread(thread)!.cloudBoxId;
    await assert.rejects(ctx.cloud.destroy(thread, box), /offline/);

    offline = false;
    await ctx.cloud.retryDeletes();
    assert.equal(existsSync(join(dir, 'machines', thread)), false);
    assert.equal(shared, 0);
    assert.equal(
      await ctx.storage.documents.read('cloud/pending-deletes.json'),
      '[]',
    );
  } finally {
    await host.dispose();
    rmSync(dir, {recursive: true, force: true});
  }
});

test('deleting a bot removes the box one of its threads kept from before workspace machines', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'loop-sandbox-only-'));
  const host = await sandboxOnlyHost(dir);

  try {
    const ctx = host.context;
    const bot = await host.handlers.saveBot(null, {
      name: 'Mira',
      job: 'Keep notes.',
      mcpServers: [],
      policy: 'yolo',
      routines: [],
    });

    const thread = ctx.store.createThread(bot.workspaceId, 'Old').id;
    ctx.store.updateThread(thread, {cloudBoxId: 'gone', placement: 'cloud'});
    // A bot's place needs no git token, in a thread's own box either.
    await ctx.cloud
      .sandbox(bot.workspaceId, thread)
      .writeFile('note.txt', 'mine');

    const own = join(dir, 'machines', thread);
    assert.equal(existsSync(own), true);

    // Deleted behind the call, like the bot's machine: waited for here.
    const deleting: Promise<void>[] = [];
    const destroy = ctx.cloud.destroy.bind(ctx.cloud);
    t.mock.method(ctx.cloud, 'destroy', (id: string, boxId?: string) => {
      deleting.push(destroy(id, boxId));

      return deleting.at(-1)!;
    });

    await host.handlers.deleteBot(bot.id);
    await Promise.all(deleting);
    assert.equal(existsSync(own), false);
  } finally {
    await host.dispose();
    rmSync(dir, {recursive: true, force: true});
  }
});

test('where only the sandbox may run code, a script is refused, not run in this process', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'loop-sandbox-only-'));
  const host = await sandboxOnlyHost(dir);
  // A sandbox with nowhere else to start a script's worker: whatever tool is handed one must not fall back to here.
  const sandbox = new LocalSandbox({root: dir, isolation: 'none'});
  const run = () =>
    runScriptTool().run(
      {title: 'Count', code: 'return 40 + 2;'},
      {sandbox, signal: new AbortController().signal, onOutput: () => {}},
    );

  try {
    const refused = await run();
    assert.equal(refused.ok, false);
    assert.match(refused.output, /sandbox box only/);
    assert.doesNotMatch(refused.output, /42/);
  } finally {
    await host.dispose();
  }

  // The refusal is the host's: once it's gone, scripts start here again.
  const ran = await run();
  assert.equal(ran.ok, true);
  assert.match(ran.output, /42/);

  // Gone too when its storage failed to close: the refusal isn't left on a process whose next host runs scripts here.
  const failing = await sandboxOnlyHost(dir, undefined, {
    close: () => Promise.reject(new Error('The disk is gone.')),
  });

  await assert.rejects(failing.dispose(), /disk is gone/);
  const after = await run();
  rmSync(dir, {recursive: true, force: true});
  assert.equal(after.ok, true);
  assert.match(after.output, /42/);
});

test('where only the sandbox may run code, an agent is offered no browser script', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'loop-sandbox-only-'));
  const host = await sandboxOnlyHost(dir);

  try {
    const ctx = host.context;
    ctx.settings.update({gitToken: 'unused'});
    // A turn's tools are built with its model, which only has to be listed.
    await host.handlers.settings({
      type: 'settings.addCredential',
      credential: {
        name: 'Fake',
        providerId: 'custom',
        adapter: 'openai-compatible',
        baseURL: 'http://127.0.0.1:9/v1',
        apiKey: 'none',
      },
    });
    await host.handlers.settings({
      type: 'settings.addModels',
      models: [
        {
          kind: 'custom',
          name: 'Fake',
          modelId: 'fake',
          credentialId: ctx.settings.credentials[0]!.id,
          contextWindow: 100_000,
          reasoning: [],
        },
      ],
    });
    const workspace = ctx.store.createWorkspace({
      name: 'App',
      sources: [{kind: 'folder', path: dir}],
    });

    const threadId = ctx.store.createThread(workspace.id, 'Browse').id;
    const {sandbox} = ctx.runtime(workspace.id, threadId);
    const offered = await sessionTools(ctx)(workspace.id, threadId, sandbox);
    const browser = offered.deferred?.find(n => n.tools.browser_open);

    assert.ok(browser);
    assert.deepEqual(Object.keys(browser.tools), [
      'browser_open',
      'browser_read',
      'browser_screenshot',
    ]);

    // Nor is it told about one.
    assert.doesNotMatch(
      JSON.stringify([
        browser.summary,
        browser.instructions,
        browser.tools.browser_read!.spec.description,
        offered.sections,
      ]),
      /browser_run/,
    );
  } finally {
    await host.dispose();
    rmSync(dir, {recursive: true, force: true});
  }
});
