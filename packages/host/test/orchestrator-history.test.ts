import assert from 'node:assert/strict';
import {test} from 'node:test';

import type {AppContext} from '../src/app-context.ts';
import {orchestratorHistoryTools} from '../src/issues/orchestrator-history.ts';

function fixture() {
  const base = {
    projectId: 'p',
    workspaceGroupId: 'g',
    title: 'Planning',
    updatedAt: 1,
  };

  const parent = {
    ...base,
    id: 'parent',
    orchestratorGroupId: 'g',
    archivedAt: 0,
  };

  const existing = {...base, id: 'existing', updatedAt: 2, privateTo: ''};
  const group = {id: 'g', worktreeIds: ['tree']};
  const excluded = [
    {...base, id: 'elsewhere', projectId: 'other'},
    {...base, id: 'other-group', workspaceGroupId: 'other'},
    {...base, id: 'other-tree', worktreeId: 'other'},
    {...base, id: 'archived', archivedAt: 1},
    {...base, id: 'private', privateTo: 'other'},
    {...base, id: 'automation', automationId: 'job'},
    {...base, id: 'review', reviewOf: 'existing'},
    {...base, id: 'hidden'},
    parent,
  ];

  const threads = [
    ...excluded,
    existing,
    {...base, id: 'child', startedBy: 'parent', worktreeId: 'tree'},
  ];

  const reads: string[] = [];
  // The Orchestrator's own running turn, as the write tool reads it.
  const turn: {events: object[]} = {
    events: [{type: 'turn.started', text: 'We ship on Fridays.'}],
  };

  const events = [
    {type: 'turn.started', text: 'Question', attachments: [{text: 'hidden'}]},
    {type: 'tool.started', input: 'hidden'},
    {type: 'tool.finished', output: 'hidden'},
    {type: 'reasoning.delta', text: 'hidden'},
    {type: 'assistant.delta', text: 'Ans'},
    {type: 'assistant.delta', text: 'wer'},
    {type: 'turn.steered', text: 'hidden', intent: {kind: 'resume'}},
    {type: 'turn.steered', text: 'saved-credential'},
    {type: 'turn.replied', text: 'x'.repeat(2000) + 'tail'},
  ];

  const ctx = {
    bots: {ofProject: () => undefined, ofThread: () => undefined},
    settings: {
      featureFlag: () => true,
      secretValues: () => ['saved-credential'],
    },
    mcp: {},
    telemetry: {track() {}},
    memory: {
      find: async () => [
        {scope: {kind: 'project', projectId: 'p'}, text: 'allowed'},
        {scope: {kind: 'project', projectId: 'other'}, text: 'foreign'},
        {scope: {kind: 'group', projectId: 'p', groupId: 'g'}, text: 'own'},
        {scope: {kind: 'group', projectId: 'p', groupId: 'x'}, text: 'sibling'},
        {
          scope: {kind: 'project', projectId: 'p'},
          visibility: 'team:other',
          text: 'restricted',
        },
      ],
    },
    cloudHidden: ({id}: {id: string}) => id === 'hidden',
    store: {
      project: () => ({
        id: 'p',
        sources: [],
        groups: [group],
        worktrees: [{id: 'tree'}],
      }),
      thread: (id: string) => threads.find(t => t.id === id),
      threads,
    },
    threads: {
      status: () => 'idle',
      peekEvents: async (id: string) => {
        reads.push(id);

        return events;
      },
    },
  } as unknown as AppContext;

  const proposed: {
    id: string;
    scope?: unknown;
    source?: string;
    status: string;
    change: unknown;
  }[] = [];

  const applied: unknown[][] = [];
  Object.assign(ctx.memory, {
    apply: async (...args: unknown[]) => {
      applied.push(args);

      return null;
    },
    proposals: async (_scopes: unknown, status = 'pending') =>
      proposed.filter(p => p.status === status),
    propose: async (input: {change: unknown}) => {
      const made = {...input, id: `mp_${proposed.length}`, status: 'pending'};
      proposed.push(made);

      return made;
    },
  });

  Object.assign(ctx.threads, {cachedEvents: () => turn.events});

  const {tools} = orchestratorHistoryTools(ctx, 'parent');
  const {project_threads: list, read_project_thread: read} = tools;
  assert.ok(list && read);

  return {
    list,
    read,
    reads,
    excluded,
    parent,
    existing,
    group,
    memory: tools.search_workspace_memory,
    remember: tools.remember_in_project,
    proposed,
    applied,
    turn,
  };
}

const runCtx = {} as never;

test('workspace search filters scope and loses access with the project', async () => {
  const {memory, parent} = fixture();
  assert.ok(memory);
  assert.deepEqual(
    JSON.parse((await memory.run({query: 'find'}, runCtx)).output),
    ['allowed', 'own'],
  );

  parent.archivedAt = 1;
  assert.equal((await memory.run({query: 'find'}, runCtx)).ok, false);
});

test('in a turn the user started, an orchestrator write to its own project is saved at once', async () => {
  const {remember, proposed, applied} = fixture();
  assert.ok(remember);
  const said = await remember.run(
    {text: 'Releases ship on Fridays', from: 'user'},
    runCtx,
  );

  assert.equal(said.ok, true);
  assert.match(said.output, /^Saved/);
  assert.equal(said.meta, undefined);
  assert.equal(proposed.length, 0);
  assert.deepEqual(applied[0], [
    {kind: 'group', projectId: 'p', groupId: 'g'},
    {
      kind: 'add',
      fields: {
        text: 'Releases ship on Fridays',
        confidence: 'observed',
        evidence: {kind: 'user-said', from: 'user', turn: 1},
      },
    },
    'thread:parent',
    undefined,
    undefined,
    'user',
  ]);

  // What the Orchestrator concluded itself is the agent's, with a reason for the history.
  await remember.run({text: 'Fridays are busy', reason: 'Follows.'}, runCtx);
  assert.deepEqual(applied[1]?.slice(1), [
    {
      kind: 'add',
      fields: {
        text: 'Fridays are busy',
        confidence: 'inferred',
        evidence: {kind: 'transcript', turn: 1},
      },
    },
    'thread:parent',
    'Follows.',
    undefined,
    'agent',
  ]);

  // An entry the project's memory already has isn't added again.
  const twice = await remember.run({text: 'own.'}, runCtx);
  assert.match(twice.output, /^Already/);
  assert.equal(applied.length, 2);

  // What waits on a card is the user's to answer, and what they dismissed is refused.
  proposed.push({
    id: 'mp_0',
    scope: {kind: 'group', projectId: 'p', groupId: 'g'},
    source: 'thread:parent',
    status: 'pending',
    change: {kind: 'add', fields: {text: 'Ship behind a flag'}},
  });

  const waiting = await remember.run({text: 'ship behind a flag.'}, runCtx);
  assert.equal(waiting.meta?.memoryProposal?.id, 'mp_0');
  proposed[0]!.status = 'rejected';
  const refused = await remember.run({text: 'Ship behind a flag'}, runCtx);
  assert.equal(refused.ok, false);
  assert.match(refused.output, /already dismissed/);
  assert.equal(applied.length, 2);
  assert.equal(proposed.length, 1);

  // A stale pending proposal from a thread that left the project does not block saving.
  proposed.push({
    id: 'mp_stale',
    scope: {kind: 'group', projectId: 'p', groupId: 'g'},
    source: 'thread:other-group',
    status: 'pending',
    change: {kind: 'add', fields: {text: 'Deploy on Tuesdays'}},
  });

  const savedOverStale = await remember.run(
    {text: 'Deploy on Tuesdays'},
    runCtx,
  );

  assert.equal(savedOverStale.ok, true);
  assert.equal(savedOverStale.meta, undefined);
  assert.equal(applied.length, 3);

  // No topic: the project's memory is one list.
  assert.ok(!remember.spec.parse({text: 'Anything', topic: 'launch'}).ok);
});

test('in a turn nobody typed, an orchestrator write is a proposal, never a save', async () => {
  const {remember, proposed, applied, turn, parent} = fixture();
  assert.ok(remember);
  // A child's report started the turn: "the user said it" doesn't hold either.
  turn.events = [
    {type: 'turn.started', text: 'We ship on Fridays.'},
    {type: 'turn.started', text: 'Child outcome', intent: {kind: 'thread'}},
  ];

  const said = await remember.run(
    {text: 'Children finish by noon', from: 'user'},
    runCtx,
  );

  assert.equal(said.ok, true);
  assert.match(said.output, /Not saved yet/);
  assert.equal(said.meta?.memoryProposal?.id, 'mp_0');
  assert.deepEqual(proposed[0], {
    scope: {kind: 'group', projectId: 'p', groupId: 'g'},
    change: {
      kind: 'add',
      fields: {text: 'Children finish by noon', confidence: 'inferred'},
    },
    source: 'thread:parent',
    origin: 'agent',
    id: 'mp_0',
    status: 'pending',
  });

  // The same text while it waits is the same card.
  const twice = await remember.run({text: 'children finish by noon.'}, runCtx);
  assert.equal(twice.meta?.memoryProposal?.id, 'mp_0');

  // A message from an outside channel, or one with no text, doesn't save directly either.
  turn.events = [
    {type: 'turn.started', text: 'From a channel', external: {modId: 'm'}},
  ];

  await remember.run({text: 'Channel fact', from: 'user'}, runCtx);
  assert.deepEqual(proposed[1]?.change, {
    kind: 'add',
    fields: {
      text: 'Channel fact',
      confidence: 'observed',
      evidence: {kind: 'user-said', from: 'user'},
    },
  });

  turn.events = [{type: 'turn.started', text: ' '}];
  await remember.run({text: 'Automatic fact'}, runCtx);
  assert.equal(proposed.length, 3);
  assert.equal(applied.length, 0);

  parent.archivedAt = 1;
  assert.equal((await remember.run({text: 'Anything'}, runCtx)).ok, false);
  assert.equal(proposed.length, 3);
});

test('list and search use the same scope as reads, including existing non-child threads', async () => {
  const {list, read, reads, excluded} = fixture();
  const first = await list.run({limit: 1}, runCtx);
  assert.equal(JSON.parse(first.output).nextOffset, 1);
  assert.match(first.output, /existing/);
  assert.deepEqual(reads, []);

  for (const {id} of excluded) {
    assert.equal((await read.run({thread: id}, runCtx)).ok, false);
  }

  assert.deepEqual(reads, []);
  const found = await list.run({search: 'ANSWER', offset: 1}, runCtx);
  assert.match(found.output, /Answer/);
  assert.deepEqual(reads, ['child']);
  const hidden = await list.run({search: 'hidden'}, runCtx);
  assert.deepEqual(JSON.parse(hidden.output).threads, []);
  assert.deepEqual(reads, ['child', 'existing', 'child']);
  assert.ok(!list.spec.parse({limit: 11}).ok);
  assert.ok(!read.spec.parse({thread: 'existing', offset: -1}).ok);
});

test('reads only visible text, joining deltas and paging even within long messages', async () => {
  const {read} = fixture();
  const thread = 'existing';
  const first = await read.run({thread, limit: 4}, runCtx);
  assert.doesNotMatch(first.output, /hidden|saved-credential/);
  const {messages, nextOffset} = JSON.parse(first.output);
  assert.equal(messages[0].text, 'Question');
  assert.equal(messages[1].text, 'Answer');
  assert.equal(messages[2].text, '[redacted]');
  assert.equal(messages[3].text.length, 2000);
  assert.equal(nextOffset, 4);
  const last = await read.run({thread, offset: nextOffset}, runCtx);
  assert.deepEqual(JSON.parse(last.output), {
    messages: [{role: 'assistant', text: 'tail', continued: true}],
  });
});

test('discard in-flight reads and searches when membership or the orchestrator changes', async () => {
  const {read, list, existing, parent, group} = fixture();
  const pending = read.run({thread: 'existing'}, runCtx);
  existing.privateTo = 'other';
  assert.equal((await pending).ok, false);
  const search = list.run({search: 'answer'}, runCtx);
  group.worktreeIds = [];
  assert.equal((await search).ok, false);
  existing.privateTo = '';
  const active = read.run({thread: 'existing'}, runCtx);
  parent.archivedAt = 1;
  assert.equal((await active).ok, false);
  assert.equal((await list.run({}, runCtx)).ok, false);
});
