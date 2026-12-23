import assert from 'node:assert/strict';
import {existsSync, mkdirSync, mkdtempSync, writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {test} from 'node:test';

import {LocalSandbox} from '@n8n-werk/sandbox';

import {connectInMemory, createHost} from '../src/index.ts';
import {
  keepForRestart,
  resumeAfterRestart,
  runningWork,
} from '../src/threads/restart-resume.ts';
import {testEnv} from './host-env.ts';

const usage = {
  inputTokens: {total: 10, noCache: 10, cacheRead: 0, cacheWrite: 0},
  outputTokens: {total: 5, text: 5, reasoning: 0},
};

/** A model whose reply holds until `release`, or until its turn is stopped, so the agent is working meanwhile. */
function heldModel() {
  let release!: () => void;
  const released = new Promise<void>(resolve => (release = resolve));

  const model = {
    specificationVersion: 'v4',
    provider: 'fake',
    modelId: 'fake',
    supportedUrls: {},
    async doGenerate() {
      throw new Error('unused');
    },
    async doStream({abortSignal}: {abortSignal?: AbortSignal}) {
      return {
        stream: new ReadableStream({
          async start(c) {
            await Promise.race([
              released,
              new Promise(resolve =>
                abortSignal?.addEventListener('abort', resolve),
              ),
            ]);

            if (abortSignal?.aborted) {
              c.error(abortSignal.reason);

              return;
            }

            c.enqueue({type: 'text-start', id: 't'});
            c.enqueue({type: 'text-delta', id: 't', delta: 'done'});
            c.enqueue({type: 'text-end', id: 't'});
            c.enqueue({
              type: 'finish',
              usage,
              finishReason: {unified: 'stop', raw: 'stop'},
            });

            c.close();
          },
        }),
      };
    },
  };

  return {model, release};
}

async function until(done: () => boolean): Promise<void> {
  for (let i = 0; i < 400 && !done(); i++)
    await new Promise(resolve => setTimeout(resolve, 5));
  assert.ok(done(), 'timed out');
}

/** A host on `dataDir`, as each launch of the app makes one. */
async function launch(dataDir: string) {
  const host = await createHost({env: testEnv(dataDir), loadCatalog: false});
  const {model, release} = heldModel();
  host.context.runtime = () =>
    ({
      model,
      sandbox: new LocalSandbox({
        root: join(dataDir, 'project'),
        isolation: 'none',
      }),
      inputs: {image: true, pdf: false},
      label: 'fake',
    }) as never;

  const client = connectInMemory(
    host.dispatcher(() => ({}) as never),
    host.events,
  );

  return {host, client, release};
}

/** A first launch with one turn going. */
async function working() {
  const dataDir = mkdtempSync(join(tmpdir(), 'loop-restart-resume-'));
  mkdirSync(join(dataDir, 'project'));
  const first = await launch(dataDir);
  await first.client.invoke('createProject', {
    name: 'demo',
    sources: [{kind: 'folder', path: join(dataDir, 'project')}],
  });

  await first.client.invoke('sendMessage', {text: 'hello', attachments: []});
  const {context} = first.host;
  await until(() =>
    context.store.threads.some(t => context.threads.status(t.id) === 'running'),
  );

  const [agent] = runningWork(context).agents;
  assert.ok(agent);

  return {dataDir, ...first, threadId: agent.threadId};
}

const file = (dataDir: string) => join(dataDir, 'resume-after-restart.json');

test('a turn an update cut off continues at the next launch, once', async () => {
  const {dataDir, host, threadId} = await working();
  assert.deepEqual(runningWork(host.context).commands, 0);
  keepForRestart(host.context);
  await host.dispose(1000);

  const next = await launch(dataDir);
  // The user looking at the thread first makes no difference.
  next.host.context.store.updateThread(threadId, {interrupted: false});
  await resumeAfterRestart(next.host.context);
  assert.equal(existsSync(file(dataDir)), false);
  await until(() => next.host.context.threads.status(threadId) === 'running');
  next.release();
  await until(() => next.host.context.threads.status(threadId) === 'idle');

  const turns = (await next.host.context.threads.events(threadId)).filter(
    e => e.type === 'turn.started',
  );

  assert.equal(turns.length, 2);
  assert.deepEqual(turns[1]?.intent, {kind: 'resume'});

  await resumeAfterRestart(next.host.context);
  assert.equal(next.host.context.threads.status(threadId), 'idle');
  await next.host.dispose(1000);
});

test('a turn cut off by an ordinary quit waits for the user', async () => {
  const {dataDir, host, threadId} = await working();
  await host.dispose(1000);

  const next = await launch(dataDir);
  await resumeAfterRestart(next.host.context);
  assert.equal(next.host.context.threads.status(threadId), 'idle');
  assert.equal(next.host.context.store.thread(threadId)?.interrupted, true);
  await next.host.dispose(1000);
});

test('a turn that finished before the app stopped, or was cut off long ago, stays as it is', async () => {
  const {dataDir, host, release, threadId} = await working();
  keepForRestart(host.context);
  release();
  await until(() => host.context.threads.status(threadId) === 'idle');
  await host.dispose(1000);

  const next = await launch(dataDir);
  await resumeAfterRestart(next.host.context);
  assert.equal(next.host.context.threads.status(threadId), 'idle');
  await next.client.invoke('sendMessage', {text: 'again', attachments: []});
  await until(() => runningWork(next.host.context).agents.length === 1);
  const threadIds = runningWork(next.host.context).agents.map(a => a.threadId);
  await next.host.dispose(1000);

  writeFileSync(
    file(dataDir),
    JSON.stringify({at: Date.now() - 3_600_000, threadIds}),
  );

  const last = await launch(dataDir);
  await resumeAfterRestart(last.host.context);
  assert.deepEqual(runningWork(last.host.context).agents, []);
  assert.equal(existsSync(file(dataDir)), false);
  await last.host.dispose(1000);
});
