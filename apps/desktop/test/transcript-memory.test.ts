import assert from 'node:assert/strict';
import {test} from 'node:test';

import type {CoreEvent, MemoryLearned} from '@n8n-werk/protocol';

import {groupItems} from '../src/renderer/src/features/transcript/group-items.ts';
import {
  memoryLabel,
  resumeReason,
} from '../src/renderer/src/features/transcript/memory-summary.ts';
import {learnedByTurn} from '../src/renderer/src/features/transcript/memory-turns.ts';
import {
  emptyTranscript,
  reduce,
} from '../src/renderer/src/features/transcript/transcript-reducer.ts';

let seq = 0;
const ev = (e: object) => ({sessionId: 't1', seq: seq++, ...e}) as CoreEvent;
const usage = {inputTokens: 1, outputTokens: 1};
const staged = {id: 'm1', text: 'Only commit staged changes', where: 'yours'};
const hooks = {id: 'm2', text: 'Hooks run oxlint', where: 'project'};

test('what a turn was given from memory shows with that turn once it ends, each entry once', () => {
  const events = [
    ev({type: 'turn.started', text: 'commit this', at: 1000}),
    ev({type: 'memory.recalled', moment: 'turn', entries: [staged]}),
    ev({type: 'assistant.delta', text: 'On it.'}),
    ev({type: 'memory.recalled', moment: 'step', entries: [hooks, staged]}),
    ev({type: 'turn.finished', status: 'completed', usage, durationMs: 500}),
    ev({type: 'turn.started', text: 'thanks', at: 3000}),
    ev({type: 'assistant.delta', text: 'Any time.'}),
    ev({type: 'turn.finished', status: 'completed', usage, durationMs: 100}),
  ];

  const t = reduce(emptyTranscript, {type: 'load', events});
  // Not a row of its own: it says what the agent was given, not what it did.
  assert.deepEqual(
    t.items.map(i => i.kind),
    ['user', 'assistant', 'turn-end', 'user', 'assistant', 'turn-end'],
  );

  const forks = groupItems(t.items).filter(g => g.kind === 'fork-point');
  assert.deepEqual(
    forks.map(f => f.recalled),
    [[staged, hooks], undefined],
  );
});

test('a turn taken back takes what it was given with it', () => {
  const t = reduce(emptyTranscript, {
    type: 'load',
    events: [
      ev({type: 'turn.started', text: 'commit this', at: 1000}),
      ev({type: 'memory.recalled', moment: 'turn', entries: [staged]}),
      ev({
        type: 'turn.finished',
        status: 'cancelled',
        withdrawn: true,
        usage,
        durationMs: 5,
      }),
      ev({type: 'turn.started', text: 'hello', at: 2000}),
      ev({type: 'turn.finished', status: 'completed', usage, durationMs: 5}),
    ],
  });

  assert.equal(t.items.find(i => i.kind === 'turn-end')?.recalled, undefined);
});

const learned = (at: number, background: boolean): MemoryLearned => ({
  entryId: `e${at}`,
  version: 1,
  kind: 'added',
  text: 'x',
  scope: {kind: 'user'},
  at,
  background,
  inferred: false,
  current: true,
});

test('what was learned sits with the turn it came from', () => {
  const turns = [
    {key: 'a', at: 1000},
    {key: 'b', at: 5000},
    // Still running.
    {key: 'c'},
  ];

  const by = learnedByTurn(
    [
      // Saved by the agent while the second turn ran.
      learned(3000, false),
      // Noticed in the background after the first turn ended, while the second ran.
      learned(3500, true),
      // Noticed after the second ended.
      learned(9000, true),
      // Saved by the agent in the turn still running: shown with the last finished one until it ends.
      learned(9500, false),
    ],
    turns,
  );

  assert.deepEqual(
    [...by].map(([key, list]) => [key, list.map(l => l.at)]),
    [
      ['b', [3000, 9000, 9500]],
      ['a', [3500]],
    ],
  );

  assert.equal(learnedByTurn([learned(1, true)], [{key: 'c'}]).size, 0);
});

test('retrying a failed memory save replaces the failed item in place and preserves retrying state', () => {
  const events = [
    ev({type: 'turn.started', text: 'hello', at: 1000}),
    ev({type: 'assistant.delta', text: 'Hi.'}),
    ev({type: 'turn.finished', status: 'completed', usage, durationMs: 100}),
    ev({type: 'memory.updated', phase: 'observing', messages: 2}),
    ev({
      type: 'memory.updated',
      phase: 'failed',
      error: 'overloaded',
      retrying: true,
    }),
  ];

  let t = reduce(emptyTranscript, {type: 'load', events});
  const failedItem = t.items.at(-1);
  assert.equal(failedItem?.kind, 'memory');
  assert.equal(failedItem.phase, 'failed');
  assert.equal(failedItem.retrying, true);
  assert.equal(failedItem.error, 'overloaded');

  // Retrying replaces the failed item in place with `observing` (same id, no duplicate).
  t = reduce(t, {
    type: 'event',
    event: ev({type: 'memory.updated', phase: 'observing', messages: 2}),
  });

  assert.equal(t.items.filter(i => i.kind === 'memory').length, 1);
  const retrying = t.items.at(-1);
  assert.equal(retrying?.kind, 'memory');
  assert.equal(retrying.id, failedItem.id);
  assert.equal(retrying.phase, 'observing');

  // Failing without `retrying` clears it.
  t = reduce(t, {
    type: 'event',
    event: ev({type: 'memory.updated', phase: 'failed', error: 'still down'}),
  });

  const exhausted = t.items.at(-1);
  assert.equal(exhausted?.kind, 'memory');
  assert.equal(exhausted.phase, 'failed');
  assert.equal(exhausted.retrying, undefined);
  assert.equal(exhausted.error, 'still down');
});

test('a withdrawn context-full resume turn removes the synthetic prompt and re-opens the banner offer', () => {
  const events = [
    ev({type: 'turn.started', text: 'hello', at: 1000}),
    ev({type: 'assistant.delta', text: 'Hi.'}),
    ev({
      type: 'turn.finished',
      status: 'context-full',
      error: 'Too big (10k over).',
      usage,
      durationMs: 100,
    }),
  ];

  let t = reduce(emptyTranscript, {type: 'load', events});

  // User clicks "Condense and continue" -> turn.started closes the existing offer.
  t = reduce(t, {
    type: 'event',
    event: ev({
      type: 'turn.started',
      text: 'Continue where you stopped',
      intent: {kind: 'resume', after: 'context-full'},
      at: 2000,
    }),
  });

  const closedNotice = t.items.find(i => i.kind === 'notice');
  assert.equal(closedNotice?.kind, 'notice');
  assert.equal(closedNotice.contextFull?.offer, false);

  // Condensing still fails to fit -> turn finishes withdrawn with context-full.
  t = reduce(t, {
    type: 'event',
    event: ev({
      type: 'turn.finished',
      status: 'context-full',
      error: 'Still too big (10k over).',
      withdrawn: true,
      usage: {inputTokens: 0, outputTokens: 0},
      durationMs: 50,
    }),
  });

  // No duplicate "Continue where you stopped" user item, and the banner offer is open again.
  assert.equal(t.items.filter(i => i.kind === 'user').length, 1);
  const reopened = t.items.find(i => i.kind === 'notice');
  assert.equal(reopened?.kind, 'notice');
  assert.equal(reopened.contextFull?.offer, true);
  assert.equal(reopened.text, 'Still too big (10k over).');
});

test('a refresh after a refusal says so, not that the context was full or the cache expired', () => {
  const reasons = [{refused: true}, {reason: 'limit'}, {}].map(why => {
    const {items} = reduce(emptyTranscript, {
      type: 'load',
      events: [ev({type: 'memory.updated', phase: 'resumed', ...why})],
    });

    const item = items.find(i => i.kind === 'memory');
    assert.equal(item?.kind, 'memory');

    return [resumeReason(item), memoryLabel(item).text];
  });

  assert.deepEqual(reasons, [
    ['provider refused it', 'Context refreshed (provider refused it)'],
    ['context full', 'Context refreshed (context full)'],
    ['cache expired', 'Context refreshed'],
  ]);
});
