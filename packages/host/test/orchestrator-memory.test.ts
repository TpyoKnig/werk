import assert from 'node:assert/strict';
import {test} from 'node:test';

import type {AppContext} from '../src/app-context.ts';
import {orchestratorMemoryTools} from '../src/issues/orchestrator-memory.ts';

function fixture() {
  const parent = {
    projectId: 'p',
    title: 'Planning',
    id: 'parent',
    orchestratorGroupId: 'g',
    archivedAt: 0,
  };

  // A thread of another project: what it proposed for this one is stale.
  const threads = [
    parent,
    {projectId: 'p', id: 'other-group', workspaceGroupId: 'other'},
  ];

  // The Orchestrator's own running turn, as the write tool reads it.
  const turn: {events: object[]} = {
    events: [{type: 'turn.started', text: 'We ship on Fridays.'}],
  };

  const proposed: {
    id: string;
    scope?: unknown;
    source?: string;
    status: string;
    change: unknown;
  }[] = [];

  const applied: unknown[][] = [];
  const ctx = {
    bots: {ofProject: () => undefined, ofThread: () => undefined},
    settings: {featureFlag: () => true},
    telemetry: {track() {}},
    memory: {
      find: async () => [
        {scope: {kind: 'group', projectId: 'p', groupId: 'g'}, text: 'own'},
      ],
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
    },
    store: {
      project: () => ({
        id: 'p',
        sources: [],
        groups: [{id: 'g', worktreeIds: []}],
      }),
      thread: (id: string) => threads.find(t => t.id === id),
      threads,
    },
    threads: {cachedEvents: () => turn.events},
  } as unknown as AppContext;

  const {tools} = orchestratorMemoryTools(ctx, 'parent');
  // The readers it had of its own are the normal tools' now.
  assert.deepEqual(Object.keys(tools), ['remember_in_project']);

  return {parent, remember: tools.remember_in_project, proposed, applied, turn};
}

const runCtx = {} as never;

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
