import assert from 'node:assert/strict';
import {test} from 'node:test';

import type {ApprovalPolicy} from '@n8n-werk/protocol';

import {fullAccessGate, skipsCards} from '../src/full-access-gate.ts';

type Ctx = Parameters<typeof fullAccessGate>[0];

const bot = {id: 'b1', threadId: 'bot-thread', projectId: 'bot-place'};

const threads: Record<
  string,
  {
    projectId?: string;
    startedBy?: string;
    privateTo?: string;
    fromBot?: boolean;
  }
> = {
  mine: {},
  child: {startedBy: 'mine'},
  'bot-thread': {projectId: 'bot-place'},
  'bot-private': {privateTo: 'b1'},
  'bot-visible': {startedBy: 'bot-thread'},
  'bot-nested': {fromBot: true},
};

let turns: (string | undefined)[] = [];

const ctx = {
  store: {thread: (id: string) => ({projectId: 'p1', ...threads[id]})},
  threads: {
    cachedEvents: () =>
      turns.map(kind => ({
        type: 'turn.started',
        ...(kind && {intent: {kind}}),
      })),
  },
  bots: {
    all: () => [bot],
    ofProject: (id: string) => (id === bot.projectId ? bot : undefined),
    ofThread: (id: string) => (id === bot.threadId ? bot : undefined),
  },
} as unknown as Ctx;

const decide = async (
  threadId: string,
  policy: ApprovalPolicy,
  gate: object = {},
) => {
  const result = await fullAccessGate(ctx, threadId).gate!(
    {policy} as never,
    {decision: 'ask', action: {kind: 'app'}, ...gate} as never,
  );

  return result?.decision;
};

test('only Full access skips the card for app changes', async () => {
  for (const id of ['mine', 'child']) {
    assert.equal(await decide(id, 'yolo'), 'allow');
    for (const policy of ['read-only', 'ask', 'auto'] as const)
      assert.equal(await decide(id, policy), 'ask');
  }
});

test("only the user's own Full access threads skip the card for MCP skills", () => {
  assert.equal(skipsCards(ctx, 'mine', 'yolo'), true);
  assert.equal(skipsCards(ctx, 'bot-thread', 'yolo'), false);
  for (const policy of ['read-only', 'ask', 'auto', undefined] as const)
    assert.equal(skipsCards(ctx, 'mine', policy), false);
});

test('Full access keeps cards the user has to fill in, other kinds of cards, and refusals', async () => {
  assert.equal(await decide('mine', 'yolo', {needsUser: true}), 'ask');
  assert.equal(await decide('mine', 'yolo', {decision: 'deny'}), 'deny');
  assert.equal(
    await decide('mine', 'yolo', {action: {kind: 'question'}}),
    'ask',
  );
});

test('bots and the threads they start keep asking with Full access', async () => {
  for (const id of ['bot-thread', 'bot-private', 'bot-visible', 'bot-nested']) {
    assert.equal(await decide(id, 'yolo'), 'ask', id);
    // What already ran without a card still does.
    assert.equal(await decide(id, 'yolo', {decision: 'allow'}), 'allow', id);
  }
});

test("a task a bot sends to the user's own thread asks, until the user takes over", async t => {
  t.after(() => (turns = []));

  for (const [kinds, decision] of [
    [[undefined, 'task'], 'ask'],
    [['task', 'resume'], 'ask'],
    [['task', undefined, 'routine'], 'ask'],
    [[undefined, 'board'], 'ask'],
    [['task', undefined], 'allow'],
    [['task', undefined, 'resume'], 'allow'],
    [[undefined, 'routine'], 'allow'],
  ] as const) {
    turns = [...kinds];
    assert.equal(await decide('mine', 'yolo'), decision, kinds.join());
  }
});
