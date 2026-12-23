import assert from 'node:assert/strict';
import {test} from 'node:test';

import type {CoreEvent} from '@n8n-werk/protocol';

import {lastMeasuredContextTokens} from '../src/threads/thread-registry';

const turnStarted = (seq: number, modelId?: string): CoreEvent => ({
  type: 'turn.started',
  sessionId: 't1',
  seq,
  text: 'hi',
  ...(modelId
    ? {
        runtime: {
          model: {id: modelId, name: modelId, providerName: 'Anthropic'},
          effort: 'medium',
          policy: 'ask',
          network: 'full',
          placement: 'local',
          subagentModel: null,
          observerModel: null,
          smallModel: null,
          memoryWatch: 'off',
          messageWhileRunning: 'steer',
        },
      }
    : {}),
});

const turnFinished = (
  seq: number,
  status: 'completed' | 'cancelled' | 'failed',
  measuredContext?: {tokens: number; messages: number},
): CoreEvent => ({
  type: 'turn.finished',
  sessionId: 't1',
  seq,
  status,
  usage: {inputTokens: 471_571, outputTokens: 1_779},
  durationMs: 1000,
  ...(measuredContext ? {measuredContext} : {}),
});

test('lastMeasuredContextTokens restores {tokens, messages} at the exact measured history position', () => {
  const events: CoreEvent[] = [
    turnStarted(0, 'anthropic/claude-opus-5-6'),
    turnFinished(1, 'completed', {tokens: 473_350, messages: 2}),
    {
      type: 'memory.updated',
      sessionId: 't1',
      seq: 2,
      phase: 'observed',
      reflected: false,
      tokensBefore: 0,
      tokensAfter: 2_292,
      messages: 2,
    },
  ];

  assert.deepEqual(
    lastMeasuredContextTokens(
      events,
      [{role: 'user'}, {role: 'assistant'}],
      'anthropic/claude-opus-5-6',
    ),
    {tokens: 473_350, messages: 2},
  );

  // When a turn had unmeasured messages after the last provider call (e.g. cancelled partial reply or steer),
  // restore at the earlier message count so ContextBudget estimates the unmeasured tail.
  const partialEvents: CoreEvent[] = [
    turnStarted(0, 'anthropic/claude-opus-5-6'),
    turnFinished(1, 'cancelled', {tokens: 20_000, messages: 2}),
  ];

  assert.deepEqual(
    lastMeasuredContextTokens(
      partialEvents,
      [
        {role: 'user'},
        {role: 'assistant'},
        {role: 'user'},
        {role: 'assistant'},
      ],
      'anthropic/claude-opus-5-6',
    ),
    {tokens: 20_000, messages: 2},
  );
});

test('lastMeasuredContextTokens returns undefined on model switch, post-turn resume, or stale/missing position', () => {
  const events: CoreEvent[] = [
    turnStarted(0, 'anthropic/claude-opus-5-6'),
    turnFinished(1, 'completed', {tokens: 473_350, messages: 2}),
  ];

  // Model switched.
  assert.equal(
    lastMeasuredContextTokens(
      events,
      [{role: 'user'}, {role: 'assistant'}],
      'openai/gpt-5.2',
    ),
    undefined,
  );

  // Saved position exceeds current history (e.g. history rewound).
  assert.equal(
    lastMeasuredContextTokens(
      events,
      [{role: 'user'}],
      'anthropic/claude-opus-5-6',
    ),
    undefined,
  );

  // Post-turn resume invalidated the measurement.
  assert.equal(
    lastMeasuredContextTokens(
      [
        ...events,
        {
          type: 'memory.updated',
          sessionId: 't1',
          seq: 2,
          phase: 'resumed',
          tokensBefore: 473_350,
          tokensAfter: 2_292,
        },
      ],
      [{role: 'user'}, {role: 'assistant'}],
      'anthropic/claude-opus-5-6',
    ),
    undefined,
  );

  // Older turn.finished without measuredContext.
  assert.equal(
    lastMeasuredContextTokens(
      [
        turnStarted(0, 'anthropic/claude-opus-5-6'),
        turnFinished(1, 'completed'),
      ],
      [{role: 'user'}, {role: 'assistant'}],
      'anthropic/claude-opus-5-6',
    ),
    undefined,
  );
});
