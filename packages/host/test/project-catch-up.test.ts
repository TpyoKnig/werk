import assert from 'node:assert/strict';
import {mkdtemp, rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {it} from 'node:test';
import {setImmediate} from 'node:timers/promises';

import type {CoreEvent} from '@n8n-werk/protocol';
import type {ProjectActivity} from '@n8n-werk/protocol/host-api/types';

import type {AppContext} from '../src/app-context';
import {projectCatchUpHandlers} from '../src/issues/project-catch-up';
import {createThreadOutcomes} from '../src/issues/thread-outcomes';
import {WorkspaceStore} from '../src/stores/workspace-store';

const text = {type: 'text', prompt: 'Which branch?'};
const choice = {
  type: 'choice',
  prompt: 'Where?',
  details: 'Choose a target.',
  options: [{label: 'Test', description: 'Sandbox'}, {label: 'Live'}],
};

const ask = (...questions: unknown[]) => ({kind: 'question', questions});
const command = {kind: 'shell', command: 'command'};
const request = (threadId: string) => ({
  threadId,
  requestId: threadId + '-card',
});

function setup(cards: Record<string, unknown[]>) {
  const requested: string[] = [];
  // One time for all: threads list newest first, so a clock tick between them would reorder the rows.
  const updatedAt = Date.now();
  const members = Object.keys(cards).map(id => ({
    id,
    worktreeId: 'linked',
    projectId: 'p',
    privateTo: '',
    updatedAt,
    unread: true,
    catchUp: {turn: 0, outcome: undefined as ProjectActivity['outcome']},
  }));

  const sent: unknown[] = [];
  const events = (id: string) => [
    {type: 'turn.started'},
    ...(cards[id] ?? []).map((action, i) => ({
      type: 'approval.request',
      requestId: i ? 'another' : request(id).requestId,
      action,
    })),
  ];

  const ctx = {
    settings: {featureFlag: (id: string) => id === 'projects'},
    store: {
      project: () => ({
        groups: [{id: 'g', worktreeIds: ['linked']}],
        worktrees: [{id: 'linked'}],
      }),
      threads: members,
    },
    cloudHidden: () => false,
    requestThreadOutcome: (id: string) => requested.push(id),
    threads: {
      status: (id: string) => (cards[id] ? 'waiting' : 'idle'),
      peekEvents: async (id: string) => events(id),
      runningEvents: events,
      liveSession: (id: string) => ({
        handle: async (msg: unknown) => {
          if (id === 'failed') throw new Error('session lost');
          sent.push(msg);
        },
      }),
    },
  } as unknown as AppContext;

  return {...projectCatchUpHandlers(ctx), sent, members, requested};
}

it('returns cached outcomes and waiting cards immediately, bounding backfill even on refresh', async () => {
  const {projectCatchUp, members, requested} = setup({
    pick: [ask(choice)],
    permission: [command],
  });

  const base = members[0];
  assert.ok(base);
  members.unshift(
    ...Array.from({length: 25}, (_, i) => ({...base, id: String(i)})),
  );

  const outcome = {
    title: 'Fixed retries',
    detail: 'Tests passed.',
    kind: 'change',
  } as const;

  members.unshift({...base, id: 'cached', catchUp: {turn: 1, outcome}});
  members.push({...base, id: 'main', worktreeId: '', updatedAt: 0});
  members.push({...base, id: 'old', updatedAt: 0, unread: false});
  const rows = await projectCatchUp('p', 'g', 'old');
  assert.deepEqual(requested, ['0', '1', 'old']);
  assert.deepEqual(rows, [
    {threadId: 'cached', outcome},
    {
      threadId: 'pick',
      question: {
        requestId: 'pick-card',
        prompt: 'Where?',
        details: 'Choose a target.\n\n- Test: Sandbox\n- Live',
      },
    },
    {threadId: 'permission', approval: true},
  ]);

  requested.length = 0;
  assert.deepEqual(await projectCatchUp('p', 'default', 'old'), []);
  assert.deepEqual(requested, []);
});

it('rechecks live membership and requests, sending only eligible answers once even on partial failure', async () => {
  const cards = {
    moved: [ask(text)],
    stale: [ask(text)],
    permission: [command],
    confirm: [ask({type: 'confirm', prompt: 'OK?'})],
    many: [ask(text, choice)],
    mixed: [ask(text), command],
    failed: [ask(text)],
    valid: [ask(choice)],
  };

  const {projectCatchUp, replyProjectQuestions, members, sent} = setup(cards);
  const rows = await projectCatchUp('p', 'g');
  assert.ok(rows.slice(2, 6).every(r => r.approval && !r.question));
  const moved = members.find(t => t.id === 'moved');
  assert.ok(moved);
  moved.privateTo = 'bot';
  const requests = Object.keys(cards).map(id =>
    id === 'stale' ? {threadId: id, requestId: 'old'} : request(id),
  );

  const results = await replyProjectQuestions(
    'p',
    'g',
    [...requests, request('valid')],
    'Elsewhere',
  );

  assert.deepEqual(
    results.filter(r => !r.error),
    [{threadId: 'valid'}],
  );

  assert.equal(results.length, requests.length + 1);
  assert.deepEqual(sent, [
    {
      type: 'approval.respond',
      requestId: 'valid-card',
      decision: 'approve',
      revised: {
        kind: 'question',
        questions: [choice],
        answers: [{text: 'Elsewhere'}],
      },
    },
  ]);
});

it('discards superseded results and persists only the current sanitized outcome, including fallback', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'loop-outcomes-'));
  t.after(() => rm(dir, {recursive: true, force: true}));
  const store = await WorkspaceStore.open(dir, dir);
  const project = store.projects[0];
  assert.ok(project);
  const {id} = store.createThread(project.id, 'Fix retries');
  const turn = (seq: number) =>
    [
      {type: 'assistant.delta', text: 'previous turn'},
      {type: 'turn.started', seq, text: 'keep-secret'},
      {type: 'tool.finished', output: 'private log', ok: false},
      {
        type: 'assistant.delta',
        text: 'Retry tests failed. ' + 'x'.repeat(3000),
      },
      {type: 'turn.finished', status: 'failed'},
    ] as CoreEvent[];

  const pushes: unknown[] = [];
  const ctx = {
    store,
    env: {},
    mcp: {},
    cloudHidden: () => false,
    bots: {ofThread: () => false, ofProject: () => false},
    settings: {
      featureFlag: (id: string) => id === 'projects',
      secretValues: () => ['keep-secret'],
      promptSuggestions: true,
      smallModel: {},
    },
    events: {push: (...args: unknown[]) => pushes.push(args)},
    threads: {status: () => 'idle', peekEvents: async () => turn(1)},
  } as unknown as AppContext;

  const prompts: string[] = [];
  const outcome = {
    title: 'Retry tests failed',
    detail: 'A retry timed out.',
    next: 'Check the timer.',
    kind: 'test',
  } as const;

  const request = createThreadOutcomes(ctx, async (_, __, prompt) => {
    prompts.push(prompt);
    if (prompts.length === 1) await setImmediate();

    return prompts.length > 2 ? null : outcome;
  });

  request(id);
  request(id);
  await setImmediate();
  assert.equal(prompts.length, 1);
  assert.ok(prompts[0]);
  assert.match(prompts[0], /Retry tests failed/);
  assert.doesNotMatch(prompts[0], /previous turn|private log|keep-secret/);
  assert.ok(prompts[0].length < 2000);
  store.updateThread(id, {catchUp: {turn: 2}});
  await setImmediate();
  assert.deepEqual(pushes, []);
  assert.equal(store.thread(id)?.catchUp?.outcome, undefined);
  request(id, turn(2));
  await setImmediate();
  assert.deepEqual(pushes, [['projectCatchUpChanged', {threadId: id}]]);
  await store.flush();
  const reopened = await WorkspaceStore.open(null, dir);
  assert.deepEqual(reopened.thread(id)?.catchUp?.outcome, outcome);
  store.updateThread(id, {catchUp: {turn: 3}});
  request(id, turn(3));
  await setImmediate();
  assert.equal(
    store.thread(id)?.catchUp?.outcome?.detail,
    'Tool calls: 1. Failed: 1. Recorded edits: 0.',
  );

  await store.flush();
});

it('puts the previous outcome back when the turn that replaced it is withdrawn', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'loop-withdrawn-'));
  t.after(() => rm(dir, {recursive: true, force: true}));
  const {SettingsStore} = await import('../src/stores/settings-store');
  const {ThreadRegistry} = await import('../src/threads/thread-registry');
  const {testEnv} = await import('./host-env');
  const store = await WorkspaceStore.open(dir, dir);
  const project = store.projects[0];
  assert.ok(project);
  const {id} = store.createThread(project.id, 'Fix retries');
  const before = {
    turn: 1,
    outcome: {title: 'Retries fixed', detail: 'Tests pass.', kind: 'change'},
  } as const;

  store.updateThread(id, {catchUp: before});

  const registry = new ThreadRegistry({
    settings: await SettingsStore.open(testEnv(dir)),
    store,
    runtime: () => {
      throw new Error('unused');
    },
    extraTools: async () => ({tools: []}) as never,
    onEvent: () => {},
    onTurnFinished: () => {},
    onStatusChanged: () => {},
    onThreadChanged: () => {},
    onTurnWithdrawn: () => {},
  });

  await registry.events(id);
  const emit = (event: object) =>
    (
      registry as unknown as {
        onSessionEvent(id: string, event: CoreEvent): void;
      }
    ).onSessionEvent(id, {sessionId: id, ...event} as CoreEvent);

  emit({type: 'turn.started', seq: 7, text: 'Too long to fit'});
  assert.deepEqual(store.thread(id)?.catchUp, {turn: 7});
  emit({
    type: 'turn.finished',
    seq: 8,
    status: 'context-full',
    withdrawn: true,
  });

  assert.deepEqual(store.thread(id)?.catchUp, before);
  await registry.flush();
  await store.flush();
});

it('skips orchestrator threads for outcome generation but allows orchestrator-delegated children', async () => {
  const ran: string[] = [];
  const threads = [
    {
      id: 'orch',
      projectId: 'p',
      orchestratorGroupId: 'g',
      title: 'Payments orchestrator',
      updatedAt: 1,
    },
    {
      id: 'child',
      projectId: 'p',
      worktreeId: 'w',
      startedBy: 'orch',
      title: 'Retry worker',
      updatedAt: 2,
    },
    {
      id: 'sub-child',
      projectId: 'p',
      worktreeId: 'w',
      startedBy: 'child',
      title: 'Sub-task',
      updatedAt: 3,
    },
  ];

  const ctx = {
    env: {ephemeral: false},
    cloudHidden: () => false,
    store: {
      hostId: 'h',
      threads,
      thread: (id: string) => threads.find(t => t.id === id),
      project: () => ({id: 'p'}),
      refresh: () => {},
      updateThread: () => {},
    },
    bots: {ofThread: () => undefined, ofProject: () => undefined},
    broadcastWorkspace: () => {},
    threads: {
      status: () => 'idle',
      peekEvents: async (id: string) => {
        ran.push(id);

        return [{type: 'turn.started'}, {type: 'turn.finished'}];
      },
      modelChoice: () => null,
    },
    settings: {
      featureFlag: (id: string) => id === 'projects',
      resolve: () => null,
    },
  } as unknown as AppContext;

  const recordOutcome = createThreadOutcomes(ctx);
  recordOutcome('orch');
  recordOutcome('child');
  recordOutcome('sub-child');
  await setImmediate();
  await setImmediate();
  assert.deepEqual(ran, ['child']);
});
