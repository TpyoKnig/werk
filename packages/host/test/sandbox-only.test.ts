import assert from 'node:assert/strict';
import {existsSync, mkdtempSync, rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {test} from 'node:test';

import {localMachines} from '@n8n-werk/sandbox';

import {sessionTools} from '../src/composition/tools.ts';
import {createHost} from '../src/create-host.ts';
import {testEnv} from './host-env.ts';

/** A host whose commands run in `machines` folders, as they do on a sandbox box. */
const sandboxOnlyHost = (
  dir: string,
  cloudProvider = localMachines(join(dir, 'machines')),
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
  });

test('a thread with a box from before project machines gets a folder of its own, which deleting it removes alone', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'loop-sandbox-only-'));
  const host = await sandboxOnlyHost(dir);

  try {
    const ctx = host.context;
    ctx.settings.update({gitToken: 'unused'});
    const project = ctx.store.createProject({
      name: 'App',
      sources: [{kind: 'folder', path: dir}],
    });

    const legacy = () => {
      const id = ctx.store.createThread(project.id, 'Old').id;
      ctx.store.updateThread(id, {cloudBoxId: 'gone', placement: 'cloud'});

      return id;
    };

    const [kept, deleted, unopened] = [legacy(), legacy(), legacy()];
    const box = ctx.cloud.sandbox(project.id, kept);
    await box.writeFile('note.txt', 'mine');
    await ctx.cloud
      .sandbox(project.id, deleted)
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
    forProject(id) {
      const own = machines.forProject!(id);

      return {
        ...own,
        async delete(box) {
          if (offline) throw new Error('The sandbox is offline.');

          return own.delete(box);
        },
      };
    },
  });

  try {
    const ctx = host.context;
    ctx.settings.update({gitToken: 'unused'});
    const project = ctx.store.createProject({
      name: 'App',
      sources: [{kind: 'folder', path: dir}],
    });

    const thread = ctx.store.createThread(project.id, 'Old').id;
    ctx.store.updateThread(thread, {cloudBoxId: 'gone', placement: 'cloud'});
    await ctx.cloud.sandbox(project.id, thread).writeFile('note.txt', 'mine');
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
    const project = ctx.store.createProject({
      name: 'App',
      sources: [{kind: 'folder', path: dir}],
    });

    const threadId = ctx.store.createThread(project.id, 'Browse').id;
    const {sandbox} = ctx.runtime(project.id, threadId);
    const offered = await sessionTools(ctx)(project.id, threadId, sandbox);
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
