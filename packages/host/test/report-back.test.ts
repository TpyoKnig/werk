import assert from 'node:assert/strict';
import {test} from 'node:test';

import type {CoreEvent, MessageIntent} from '@n8n-werk/protocol';

import type {OutgoingMessage} from '../src/threads/message-queue.ts';
import {reportBack, type WorkOutcome} from '../src/threads/report-back.ts';

const ASKED: MessageIntent = {kind: 'thread', threadId: 'parent', title: 'P'};

const turn = (status: string | null, answer = 'Done.', intent = ASKED) =>
  [
    {type: 'turn.started', ...(intent && {intent})},
    {type: 'assistant.delta', text: answer},
    ...(status ? [{type: 'turn.finished', status}] : []),
  ] as unknown as CoreEvent[];

function report(events: readonly CoreEvent[], from = 'parent') {
  const outcomes: WorkOutcome[] = [];
  const posted: OutgoingMessage[] = [];
  const message = reportBack(events, {
    asked: intent => intent?.kind === 'thread' && intent.threadId === from,
    report: outcome => {
      outcomes.push(outcome);

      return outcome.answer ? {text: outcome.answer, attachments: []} : null;
    },
    post: m => posted.push(m),
  });

  return {message, outcomes, posted};
}

test('finished work is read once, built by its parent, and posted to it', () => {
  const {message, outcomes, posted} = report(turn('completed'));
  assert.deepEqual(outcomes, [{failed: false, answer: 'Done.'}]);
  assert.deepEqual(posted, [{text: 'Done.', attachments: []}]);
  assert.equal(message, posted[0]);
});

test('any end but completing is a failure to report; a stopped or cut-off turn is not reported', () => {
  for (const status of ['failed', 'step-limit', 'context-full'])
    assert.equal(report(turn(status)).outcomes[0]?.failed, true, status);
  for (const status of ['cancelled', 'interrupted', null])
    assert.deepEqual(report(turn(status)).posted, [], String(status));
});

test("only the parent's own request reports back, through a resumed turn too", () => {
  // The user's follow-up in the child, and work another thread asked for.
  assert.equal(report(turn('completed', 'Mine', null as never)).message, null);
  assert.equal(report(turn('completed'), 'someone-else').message, null);
  const resumed = [
    ...turn('interrupted', 'Half'),
    {type: 'turn.started', intent: {kind: 'resume'}},
    {type: 'assistant.delta', text: 'Whole.'},
    {type: 'turn.finished', status: 'completed'},
  ] as unknown as CoreEvent[];

  assert.equal(report(resumed).posted.length, 1);
});

test('a parent that has nothing to say posts nothing', () => {
  const {message, outcomes, posted} = report(turn('completed', ''));
  assert.equal(outcomes.length, 1);
  assert.equal(message, null);
  assert.deepEqual(posted, []);
});
