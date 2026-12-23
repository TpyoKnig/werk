import assert from 'node:assert/strict';
import {mkdirSync, mkdtempSync, rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {test} from 'node:test';

import {
  createTelemetryClient,
  type TelemetryAdapter,
} from '@n8n-werk/telemetry';

import {createHost} from '../src/index.ts';
import {testEnv} from './host-env.ts';

test('every new thread is reported once with what started it, and bots have no workspace of their own', async () => {
  const created: Record<string, unknown>[] = [];
  const adapter: TelemetryAdapter = {
    name: 'recorder',
    capture(event, properties) {
      if (event === 'thread_created') created.push(properties);
    },
    identify() {},
    reset() {},
    captureException() {},
    setSuperProperties() {},
    setEnabled() {},
    async flush() {},
    async shutdown() {},
  };

  const base = mkdtempSync(join(tmpdir(), 'loop-thread-created-'));
  const repo = join(base, 'repo');
  mkdirSync(repo);
  const host = await createHost({
    env: {
      ...testEnv(join(base, 'data')),
      telemetry: createTelemetryClient({adapter, enabled: true}),
    },
    loadCatalog: false,
  });

  const sources = () => created.splice(0).map(p => p.source);

  try {
    const {store} = host.context;
    const project = store.createProject({
      name: 'demo',
      sources: [{kind: 'folder', path: repo}],
    });

    const thread = store.createThread(project.id, 'Hello');
    assert.deepEqual(sources(), ['user']);

    const started = store.createThread(
      project.id,
      'Helper',
      undefined,
      undefined,
      'cloud',
      {startedBy: thread.id, source: 'agent'},
    );

    assert.equal(created[0]?.is_cloud_sandbox, true);
    assert.equal(created[0]?.has_worktree, false);
    assert.deepEqual(sources(), ['agent']);
    assert.ok(!('source' in started), 'the source is not saved');

    await store.forkThread(thread.id, 0, () => ({events: [], history: []}));
    assert.deepEqual(sources(), ['user']);

    await store.importThread(
      project.id,
      () =>
        ({
          title: 'Imported',
          imported: {turns: 0},
          data: {events: [], history: []},
        }) as never,
    );

    assert.deepEqual(sources(), ['import']);

    await assert.rejects(
      store.importThread(project.id, () => {
        throw new Error('damaged');
      }),
    );

    assert.deepEqual(sources(), [], 'a failed import made no thread');

    await host.handlers.updateSettings({featureFlags: {board: true}});
    await host.handlers.sendToBoard({projectId: project.id, title: 'Card'});
    assert.deepEqual(sources(), ['board']);
    await host.handlers.sendToBoard({threadId: thread.id});
    assert.deepEqual(sources(), [], 'an existing thread is not a new one');

    assert.equal(host.context.projectCount(), 1);
    await host.handlers.saveBot(null, {
      name: 'Helper',
      job: 'Assist with tasks',
      mcpServers: [],
      policy: 'ask',
      routines: [],
    });

    assert.deepEqual(sources(), ['bot']);
    assert.equal(store.projects.length, 2);
    assert.equal(host.context.projectCount(), 1);
  } finally {
    await host.dispose(100);
    rmSync(base, {recursive: true, force: true});
  }
});
