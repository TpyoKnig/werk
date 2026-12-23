import assert from 'node:assert/strict';
import {test} from 'node:test';

import type {BranchPr} from '@n8n-werk/protocol/host-api/types';

import type {AppContext} from '../src/app-context';
import {parsePr} from '../src/git/branch-pr';
import {createLinearTriggers} from '../src/issues/linear-triggers';
import type {ThreadMeta} from '../src/stores/workspace/types';

const pr: BranchPr = {
  number: 1,
  url: 'https://github.com/a/b/pull/1',
  title: 'Change',
  state: 'open',
  createdAt: 2000,
};

function setup(success = true, projectsOn = true) {
  const thread: ThreadMeta = {
    id: 't',
    projectId: 'p',
    title: 'Work',
    placement: 'local',
    worktreeId: 'w',
    createdAt: 100,
    updatedAt: 100,
    issue: {id: 'APP-1', source: 'start'},
  };

  const threads = [thread];
  const groups = [
    {id: 'default', worktreeIds: [] as string[], autoLinearStatus: false},
    {id: 'g', worktreeIds: ['w'], autoLinearStatus: true},
  ];

  const events = [{type: 'turn.started'}];
  const calls: string[] = [];
  const ctx = {
    env: {},
    settings: {featureFlag: (id: string) => id === 'projects' && projectsOn},
    threads: {cachedEvents: () => events},
    store: {
      threads,
      thread: () => thread,
      project: () => ({groups}),
      updateThread: (_: string, patch: Partial<ThreadMeta>) =>
        Object.assign(thread, patch),
    },
  } as unknown as AppContext;

  const start = () =>
    createLinearTriggers(
      ctx,
      (_, projectId) => {
        calls.push('refresh ' + projectId);
      },
      async (_, id, target) => {
        calls.push(target + ' ' + id);

        return success;
      },
      1000,
    );

  return {thread, threads, groups, events, calls, start, triggers: start()};
}

test('one live first turn, serialized with a new PR; neither event retries after restart', async () => {
  const {triggers, start, calls, threads, thread} = setup();
  threads.unshift({...thread, id: 'follow-up', createdAt: 3000});
  const first = triggers.turnStarted('t');
  await triggers.turnStarted('t');
  await triggers.worktreePr('p', 'w', pr);
  await first;
  await start().turnStarted('t');
  await start().threadPr('t', pr);
  assert.deepEqual(calls, [
    'started APP-1',
    'refresh p',
    'review APP-1',
    'refresh p',
  ]);
});

test('existing turns and previously open PRs do not backfill; a draft becoming ready counts', async () => {
  const {triggers, events, calls} = setup();
  events.push({type: 'turn.started'});
  await triggers.turnStarted('t');
  const old = {...pr, createdAt: 999};
  await triggers.threadPr('t', old);
  await triggers.threadPr('t', {...old, state: 'draft'});
  assert.deepEqual(calls, []);
  await triggers.threadPr('t', old);
  assert.deepEqual(calls, ['review APP-1', 'refresh p']);
});

test('explicit Linear only; respect disabled Default for an unassigned checkout', async () => {
  const {thread, triggers, calls, groups} = setup();

  for (const source of ['branch', 'message', 'pr'] as const) {
    thread.issue = {source, id: 'APP-1'};
    await triggers.turnStarted('t');
    await triggers.threadPr('t', pr);
  }

  thread.issue = {source: 'user', provider: 'github', id: 'APP-1'};
  await triggers.turnStarted('t');
  thread.issue = {source: 'user', provider: 'linear', id: 'APP-1'};
  thread.worktreeId = null;
  await triggers.turnStarted('t');
  await triggers.threadPr('t', pr);
  groups.length = 0;
  await triggers.threadPr('t', pr);
  assert.deepEqual(calls, []);
});

test('a rejected move never refreshes or retries; ambiguous worktree PRs are ignored', async () => {
  const {thread, threads, triggers, calls} = setup(false);
  thread.issue = {source: 'user', id: 'APP-1'};
  await triggers.turnStarted('t');
  await triggers.turnStarted('t');
  threads.push({...thread, id: 'other', issue: {source: 'start', id: 'APP-2'}});
  await triggers.worktreePr('p', 'w', pr);
  assert.deepEqual(calls, ['started APP-1']);
});

test('main-checkout threads sharing one PR are ambiguous; a lone one moves', async () => {
  const {thread, threads, groups, triggers, calls} = setup();
  for (const g of groups) g.autoLinearStatus = true;
  thread.worktreeId = null;
  // A worktree thread and another workspace's thread do not share this checkout.
  threads.push(
    {...thread, id: 'tree', worktreeId: 'w'},
    {...thread, id: 'elsewhere', projectId: 'q'},
    {...thread, id: 'other', issue: {source: 'start', id: 'APP-2'}},
  );

  await triggers.threadPr('t', pr);
  assert.deepEqual(calls, []);
  threads.pop();
  await triggers.threadPr('t', pr);
  assert.deepEqual(calls, ['review APP-1', 'refresh p']);
});

test('gh creation time distinguishes a new PR from an old poll result', () => {
  assert.equal(
    parsePr(JSON.stringify({...pr, createdAt: '1970-01-01T00:00:02Z'}))
      ?.createdAt,
    2000,
  );
});
