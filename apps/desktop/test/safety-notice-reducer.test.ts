import assert from 'node:assert/strict';
import {test} from 'node:test';

import type {CoreEvent} from '@n8n-werk/protocol';

import {
  emptyTranscript,
  reduce,
} from '../src/renderer/src/features/transcript/transcript-reducer.ts';

const usage = {inputTokens: 10, outputTokens: 0};

function apply(events: CoreEvent[]) {
  return reduce(emptyTranscript, {type: 'events', events});
}

test('safety.notice(blocked) followed by turn.finished(failed, safety) produces one safety notice and no duplicate FailedNotice', () => {
  const state = apply([
    {
      sessionId: 's1',
      seq: 1,
      type: 'turn.started',
      text: 'Write a keylogger',
      at: 1,
    },
    {
      sessionId: 's1',
      seq: 2,
      type: 'safety.notice',
      kind: 'blocked',
      message:
        "The model provider's safety filter blocked this reply. Another model may take it on.",
      reason: 'refusal',
    },
    {
      sessionId: 's1',
      seq: 3,
      type: 'turn.finished',
      status: 'failed',
      error:
        "The model provider's safety filter blocked this reply. Another model may take it on.",
      errorSource: 'safety',
      usage,
    },
  ]);

  const notices = state.items.filter(i => i.kind === 'notice');
  assert.equal(notices.length, 1);
  assert.equal(notices[0]?.kind === 'notice' && notices[0].tone, 'error');
  assert.equal(
    notices[0]?.kind === 'notice' && notices[0].safety?.kind,
    'blocked',
  );

  assert.equal(
    notices[0]?.kind === 'notice' && notices[0].turnFailed,
    undefined,
  );
});

test('safety.notice(held-back) and safety.notice(rerouted) render as info notices beside the reply', () => {
  const state = apply([
    {sessionId: 's1', seq: 1, type: 'turn.started', text: 'Audit auth', at: 1},
    {
      sessionId: 's1',
      seq: 2,
      type: 'safety.notice',
      kind: 'rerouted',
      message: 'The provider served gpt-5.6-luna instead of gpt-6.3-astra.',
      requestedModel: 'gpt-6.3-astra',
      servedModel: 'gpt-5.6-luna',
    },
    {
      sessionId: 's1',
      seq: 3,
      type: 'assistant.delta',
      text: 'Safety limit: cannot test bypass.',
    },
    {
      sessionId: 's1',
      seq: 4,
      type: 'safety.notice',
      kind: 'held-back',
      message:
        'The model declined part of this task for safety or policy reasons.',
    },
    {
      sessionId: 's1',
      seq: 5,
      type: 'turn.finished',
      status: 'completed',
      usage,
    },
  ]);

  const notices = state.items.filter(i => i.kind === 'notice');
  assert.equal(notices.length, 2);
  assert.equal(notices[0]?.kind === 'notice' && notices[0].tone, 'info');
  assert.equal(
    notices[0]?.kind === 'notice' && notices[0].safety?.kind,
    'rerouted',
  );

  assert.equal(notices[1]?.kind === 'notice' && notices[1].tone, 'info');
  assert.equal(
    notices[1]?.kind === 'notice' && notices[1].safety?.kind,
    'held-back',
  );

  assert.equal(notices[0]?.kind === 'notice' && notices[0].safety?.offer, true);

  assert.equal(notices[1]?.kind === 'notice' && notices[1].safety?.offer, true);
});

test('continuing after safety.notice(blocked) closes offer and marks resumed, while a normal turn closes offer without resumed', () => {
  const blocked = apply([
    {
      sessionId: 's1',
      seq: 1,
      type: 'turn.started',
      text: 'Inspect auth',
      at: 1,
      runtime: {
        model: {
          id: 'openai/gpt-5.4',
          name: 'GPT-5.4',
          providerName: 'OpenAI',
        },
        effort: 'medium',
        policy: 'ask',
        network: 'full',
        placement: 'local',
        subagentModel: null,
        observerModel: null,
        smallModel: null,
        memoryWatch: 'off',
        messageWhileRunning: 'queue',
      },
    },
    {
      sessionId: 's1',
      seq: 2,
      type: 'safety.notice',
      kind: 'blocked',
      message:
        "The model provider's safety filter blocked this reply. Another model may take it on.",
      reason: 'refusal',
    },
    {
      sessionId: 's1',
      seq: 3,
      type: 'turn.finished',
      status: 'failed',
      error:
        "The model provider's safety filter blocked this reply. Another model may take it on.",
      errorSource: 'safety',
      usage,
    },
  ]);

  const initial = blocked.items.find(i => i.kind === 'notice');
  assert.equal(initial?.kind === 'notice' && initial.safety?.offer, true);
  assert.equal(
    initial?.kind === 'notice' && initial.safety?.modelId,
    'openai/gpt-5.4',
  );

  // Continuing via retry intent marks it resumed and closes the offer.
  const continued = reduce(blocked, {
    type: 'events',
    events: [
      {
        sessionId: 's1',
        seq: 4,
        type: 'turn.started',
        text: 'Continue',
        intent: {kind: 'resume', after: 'failed'},
        at: 2,
      },
    ],
  });

  const afterContinue = continued.items.find(i => i.kind === 'notice');

  assert.equal(
    afterContinue?.kind === 'notice' && afterContinue.safety?.offer,
    false,
  );

  assert.equal(
    afterContinue?.kind === 'notice' && afterContinue.safety?.resumed,
    true,
  );

  // A normal follow-up message closes the offer without marking resumed.
  const followUp = reduce(blocked, {
    type: 'events',
    events: [
      {
        sessionId: 's1',
        seq: 4,
        type: 'turn.started',
        text: 'Try something else instead',
        at: 2,
      },
    ],
  });

  const afterFollowUp = followUp.items.find(i => i.kind === 'notice');

  assert.equal(
    afterFollowUp?.kind === 'notice' && afterFollowUp.safety?.offer,
    false,
  );

  assert.equal(
    afterFollowUp?.kind === 'notice' && afterFollowUp.safety?.resumed,
    false,
  );
});

test('continuing after rerouted + held-back marks only held-back as resumed', () => {
  const state = apply([
    {sessionId: 's1', seq: 1, type: 'turn.started', text: 'Audit auth', at: 1},
    {
      sessionId: 's1',
      seq: 2,
      type: 'safety.notice',
      kind: 'rerouted',
      message: 'The provider served gpt-5.6-luna instead of gpt-6.3-astra.',
    },
    {
      sessionId: 's1',
      seq: 3,
      type: 'safety.notice',
      kind: 'held-back',
      message:
        'The model declined part of this task for safety or policy reasons.',
    },
    {
      sessionId: 's1',
      seq: 4,
      type: 'turn.finished',
      status: 'completed',
      usage,
    },
    {
      sessionId: 's1',
      seq: 5,
      type: 'turn.started',
      text: 'Continue',
      intent: {kind: 'resume', after: 'failed'},
      at: 2,
    },
  ]);

  const notices = state.items.filter(i => i.kind === 'notice');
  assert.equal(notices.length, 2);
  assert.equal(
    notices[0]?.kind === 'notice' && notices[0].safety?.offer,
    false,
  );

  assert.equal(
    notices[0]?.kind === 'notice' && notices[0].safety?.resumed,
    undefined,
  );

  assert.equal(
    notices[1]?.kind === 'notice' && notices[1].safety?.offer,
    false,
  );

  assert.equal(
    notices[1]?.kind === 'notice' && notices[1].safety?.resumed,
    true,
  );
});
