import assert from 'node:assert/strict';
import {test} from 'node:test';

import type {CoreEvent} from '@n8n-werk/protocol';

import {lastMeasuredContextTokens} from '../src/threads/thread-registry';

const contextEvent = (seq: number, contextTokens: number): CoreEvent => ({
  type: 'context.updated',
  sessionId: 't1',
  seq,
  contextTokens,
  breakdown: {
    system: 1000,
    rules: 0,
    tools: 500,
    skills: 0,
    mcp: 0,
    mcpServers: [],
    conversation: contextTokens - 1500,
  },
});

test('lastMeasuredContextTokens returns the latest provider measurement after a completed turn', () => {
  const events: CoreEvent[] = [
    contextEvent(1, 20_000),
    contextEvent(2, 473_350),
    {
      type: 'turn.finished',
      sessionId: 't1',
      seq: 3,
      status: 'completed',
      usage: {inputTokens: 471_571, outputTokens: 1_779},
      durationMs: 1000,
    },
    {
      type: 'memory.updated',
      sessionId: 't1',
      seq: 4,
      phase: 'observed',
      reflected: false,
      tokensBefore: 0,
      tokensAfter: 2_292,
      messages: 132,
    },
  ];

  assert.equal(
    lastMeasuredContextTokens(events, [{role: 'user'}, {role: 'assistant'}]),
    473_350,
  );
});

test('lastMeasuredContextTokens returns undefined after a resume or interrupted turn', () => {
  const afterResume: CoreEvent[] = [
    contextEvent(1, 473_350),
    {
      type: 'memory.updated',
      sessionId: 't1',
      seq: 2,
      phase: 'resumed',
      tokensBefore: 473_350,
      tokensAfter: 2_292,
    },
  ];

  assert.equal(
    lastMeasuredContextTokens(afterResume, [
      {role: 'user'},
      {role: 'assistant'},
    ]),
    undefined,
  );

  // Interrupted mid-turn after tool results were appended (last message is not assistant).
  assert.equal(
    lastMeasuredContextTokens(
      [contextEvent(1, 473_350)],
      [{role: 'user'}, {role: 'assistant'}, {role: 'tool'}],
    ),
    undefined,
  );

  // Empty history.
  assert.equal(
    lastMeasuredContextTokens([contextEvent(1, 473_350)], []),
    undefined,
  );
});
