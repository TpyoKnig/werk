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

const turnFinished = (
  seq: number,
  status: 'completed' | 'cancelled' | 'failed',
): CoreEvent => ({
  type: 'turn.finished',
  sessionId: 't1',
  seq,
  status,
  usage: {inputTokens: 471_571, outputTokens: 1_779},
  durationMs: 1000,
});

test('lastMeasuredContextTokens returns the latest provider measurement after a completed turn on the same model', () => {
  const events: CoreEvent[] = [
    turnStarted(0, 'anthropic/claude-opus-5-6'),
    contextEvent(1, 20_000),
    contextEvent(2, 473_350),
    turnFinished(3, 'completed'),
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
    lastMeasuredContextTokens(
      events,
      [{role: 'user'}, {role: 'assistant'}],
      'anthropic/claude-opus-5-6',
    ),
    473_350,
  );
});

test('lastMeasuredContextTokens returns undefined when the model changed', () => {
  const events: CoreEvent[] = [
    turnStarted(0, 'anthropic/claude-opus-5-6'),
    contextEvent(1, 473_350),
    turnFinished(2, 'completed'),
  ];

  assert.equal(
    lastMeasuredContextTokens(
      events,
      [{role: 'user'}, {role: 'assistant'}],
      'openai/gpt-5.2',
    ),
    undefined,
  );
});

test('lastMeasuredContextTokens returns undefined after a cancelled partial reply, resume, or interrupted turn', () => {
  // Turn 1 completed with a measurement, then Turn 2 was cancelled mid-stream with a partial assistant reply.
  const cancelledPartial: CoreEvent[] = [
    turnStarted(0, 'anthropic/claude-opus-5-6'),
    contextEvent(1, 20_000),
    turnFinished(2, 'completed'),
    turnStarted(3),
    turnFinished(4, 'cancelled'),
  ];

  assert.equal(
    lastMeasuredContextTokens(
      cancelledPartial,
      [
        {role: 'user'},
        {role: 'assistant'},
        {role: 'user'},
        {role: 'assistant'},
      ],
      'anthropic/claude-opus-5-6',
    ),
    undefined,
  );

  // Step 1 was measured, then a tool ran and Step 2's final reply had no usage measurement.
  const unmeasuredFinalStep: CoreEvent[] = [
    turnStarted(0, 'anthropic/claude-opus-5-6'),
    contextEvent(1, 20_000),
    {
      type: 'tool.finished',
      sessionId: 't1',
      seq: 2,
      callId: 'c1',
      ok: true,
      summary: 'read_file',
      output: 'large file contents',
    },
    turnFinished(3, 'completed'),
  ];

  assert.equal(
    lastMeasuredContextTokens(
      unmeasuredFinalStep,
      [
        {role: 'user'},
        {role: 'assistant'},
        {role: 'tool'},
        {role: 'assistant'},
      ],
      'anthropic/claude-opus-5-6',
    ),
    undefined,
  );

  // Completed turn followed by a resume from observations.
  const afterResume: CoreEvent[] = [
    turnStarted(0, 'anthropic/claude-opus-5-6'),
    contextEvent(1, 473_350),
    turnFinished(2, 'completed'),
    {
      type: 'memory.updated',
      sessionId: 't1',
      seq: 3,
      phase: 'resumed',
      tokensBefore: 473_350,
      tokensAfter: 2_292,
    },
  ];

  assert.equal(
    lastMeasuredContextTokens(
      afterResume,
      [{role: 'user'}, {role: 'assistant'}],
      'anthropic/claude-opus-5-6',
    ),
    undefined,
  );

  // Interrupted mid-turn after tool results were appended (last message is not assistant).
  assert.equal(
    lastMeasuredContextTokens(
      [turnStarted(0, 'anthropic/claude-opus-5-6'), contextEvent(1, 473_350)],
      [{role: 'user'}, {role: 'assistant'}, {role: 'tool'}],
      'anthropic/claude-opus-5-6',
    ),
    undefined,
  );

  // Empty history.
  assert.equal(
    lastMeasuredContextTokens([contextEvent(1, 473_350)], []),
    undefined,
  );
});
