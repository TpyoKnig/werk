import assert from 'node:assert/strict';
import {test} from 'node:test';

import type {AppContext} from '../src/app-context.ts';
import {draftModThread} from '../src/composition/mods.ts';

function setup(cloudOnly = false) {
  const pushed: unknown[] = [];
  const projects = [
    {id: 'app', worktrees: [{id: 'wt', placement: 'local'}]},
    {id: 'site', worktrees: []},
    {id: 'bot-place', worktrees: []},
  ];

  const threads = [
    {id: 't', projectId: 'app', worktreeId: 'wt', placement: 'local'},
  ];

  const ctx = {
    env: {cloudOnly},
    events: {push: (_name: string, payload: unknown) => pushed.push(payload)},
    bots: {ofProject: (id: string) => (id === 'bot-place' ? {} : undefined)},
    store: {
      thread: (id: string) => threads.find(t => t.id === id),
      project: (id: string) => projects.find(p => p.id === id),
    },
  } as unknown as AppContext;

  return {ctx, pushed};
}

const at = (
  projectId: string,
  worktreeId: string | null,
  placement: string,
) => ({
  modName: 'M',
  projectId,
  worktreeId,
  placement,
  prompt: 'p',
});

test('a draft opens where the named thread works, else in the main checkout', () => {
  const {ctx, pushed} = setup();
  draftModThread(ctx, {prompt: 'p', threadId: 't'}, 'M');
  draftModThread(ctx, {prompt: 'p', projectId: 'app'}, 'M');
  draftModThread(ctx, {prompt: 'p', projectId: 'site', threadId: 't'}, 'M');

  assert.deepEqual(pushed, [
    at('app', 'wt', 'local'),
    at('app', null, 'local'),
    at('site', null, 'local'),
  ]);
});

test('a cloud-only host opens it in the cloud checkout', () => {
  const {ctx, pushed} = setup(true);
  draftModThread(ctx, {prompt: 'p', threadId: 't'}, 'M');

  assert.deepEqual(pushed, [at('app', null, 'cloud')]);
});

test('a draft is refused without a workspace a thread can start in', () => {
  const {ctx, pushed} = setup();

  for (const input of [
    {},
    {threadId: 'gone'},
    {projectId: 'gone'},
    {projectId: 'bot-place'},
  ])
    assert.throws(() => draftModThread(ctx, {prompt: 'p', ...input}, 'M'));

  assert.equal(pushed.length, 0);
});
