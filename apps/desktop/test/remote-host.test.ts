import assert from 'node:assert/strict';
import {test} from 'node:test';

import {invokes} from '@n8n-werk/protocol/host-api/ipc';

import {remoteHost} from '../src/renderer/src/lib/remote-host.ts';

test('the web client leaves off an absent trailing argument, which JSON would send as a null the host rejects', async () => {
  const sent: unknown[][] = [];

  globalThis.fetch = (async (url: string, init?: RequestInit) => {
    // The event stream stays pending; only calls answer.
    if (url.endsWith('/api/events')) return new Promise(() => {});
    sent.push((JSON.parse(String(init?.body)) as {args: unknown[]}).args);

    return Response.json({ok: true, value: null});
  }) as typeof fetch;

  const api = remoteHost({base: '', token: 't', onUnauthorized: () => {}});
  await api.getFileDiff('thread-1', 'a.txt', 'staged', undefined);

  assert.deepEqual(sent, [['thread-1', 'a.txt', 'staged']]);
  invokes.getFileDiff.args.parse(sent[0]);
  assert.throws(() =>
    invokes.getFileDiff.args.parse(['thread-1', 'a.txt', 'staged', null]),
  );
});

test('a message sent right after starting a thread says which one, before its session is pushed', async () => {
  const viewed: unknown[] = [];

  globalThis.fetch = (async (url: string, init?: RequestInit) => {
    if (url.endsWith('/api/events')) return new Promise(() => {});
    const {name, viewing} = JSON.parse(String(init?.body)) as {
      name: string;
      viewing?: unknown;
    };

    if (name === 'sendMessage') viewed.push(viewing);

    return Response.json({ok: true, value: name === 'newThread' ? 'b' : null});
  }) as typeof fetch;

  const api = remoteHost({base: '', token: 't', onUnauthorized: () => {}});
  await api.openThread('thread-1');
  await api.newThread('project-1', 'worktree-b');
  await api.sendMessage({text: 'Hi', attachments: []});

  assert.deepEqual(viewed, [
    {projectId: 'project-1', threadId: null, draftRevision: 'b'},
  ]);
});

test('an automatic branch log with a pull request target sends a null the host accepts', async () => {
  const sent: unknown[][] = [];

  globalThis.fetch = (async (url: string, init?: RequestInit) => {
    if (url.endsWith('/api/events')) return new Promise(() => {});
    sent.push((JSON.parse(String(init?.body)) as {args: unknown[]}).args);

    return Response.json({ok: true, value: null});
  }) as typeof fetch;

  const api = remoteHost({base: '', token: 't', onUnauthorized: () => {}});
  await api.getBranchLog('thread-1', undefined, 'release');

  assert.deepEqual(sent, [['thread-1', null, 'release']]);
  invokes.getBranchLog.args.parse(sent[0]);
});
