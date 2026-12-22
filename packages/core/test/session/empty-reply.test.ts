import assert from 'node:assert/strict';
import {rm} from 'node:fs/promises';
import {test} from 'node:test';

import type {LanguageModelV4StreamPart} from '@ai-sdk/provider';
import type {CoreEvent} from '@n8n-werk/protocol';
import {simulateReadableStream} from 'ai';
import {MockLanguageModelV4} from 'ai/test';

import {
  classifyEmptyReply,
  decideEmptyRetry,
  emptyReplyMessage,
  ERROR_RETRY_DELAYS_MS,
  incompleteReplyFailure,
  sleepAbortable,
} from '../../src/control/loop/empty-reply.ts';
import {BLOCKED_REPLY_MESSAGE} from '../../src/control/loop/safety.ts';
import {Session} from '../../src/control/loop/session.ts';
import {baseModelHarness} from '../../src/intelligence/models/harness/registry.ts';
import {tempSandbox, usage} from '../helpers.ts';

test('classifyEmptyReply distinguishes malformed calls, transient errors, and generic empties', () => {
  assert.equal(classifyEmptyReply('MALFORMED_FUNCTION_CALL'), 'malformed');
  assert.equal(classifyEmptyReply('error'), 'error');
  assert.equal(classifyEmptyReply('ERROR'), 'error');
  assert.equal(classifyEmptyReply('stop'), 'empty');
  assert.equal(classifyEmptyReply(undefined), 'empty');
});

test('transient error empty replies retry twice with backoff and no steering hint', () => {
  const first = decideEmptyRetry('error', 0);
  assert.equal(first.retry, true);
  assert.equal(first.delayMs, ERROR_RETRY_DELAYS_MS[0]);
  assert.equal(first.hint, undefined);

  const second = decideEmptyRetry('error', 1);
  assert.equal(second.retry, true);
  assert.equal(second.delayMs, ERROR_RETRY_DELAYS_MS[1]);
  assert.equal(second.hint, undefined);

  const third = decideEmptyRetry('error', 2);
  assert.equal(third.retry, false);
  assert.equal(third.delayMs, 0);
});

test('thinking-only empty replies get a targeted hint and two retries, while silent stops get one', () => {
  const silent1 = decideEmptyRetry('stop', 0, {hadReasoning: false});
  assert.equal(silent1.retry, true);
  assert.match(silent1.hint ?? '', /no text and no tool calls/i);
  assert.equal(decideEmptyRetry('stop', 1, {hadReasoning: false}).retry, false);

  const thinking1 = decideEmptyRetry('stop', 0, {hadReasoning: true});
  assert.equal(thinking1.retry, true);
  assert.match(thinking1.hint ?? '', /internal thinking/i);
  assert.equal(decideEmptyRetry('stop', 1, {hadReasoning: true}).retry, true);
  assert.equal(decideEmptyRetry('stop', 2, {hadReasoning: true}).retry, false);
});

test('emptyReplyMessage formats attempts clearly', () => {
  assert.match(emptyReplyMessage('error', 2), /twice.*finish reason: error/);
  assert.match(emptyReplyMessage('error', 3), /3 times.*finish reason: error/);
});

test('sleepAbortable rejects immediately when aborted', async () => {
  const ac = new AbortController();
  const promise = sleepAbortable(60_000, ac.signal);
  ac.abort();
  await assert.rejects(promise, /aborted/);
});

test('incompleteReplyFailure flags length, error, safety, and malformed finish reasons and ignores normal stops', () => {
  assert.equal(incompleteReplyFailure(undefined), undefined);
  assert.equal(incompleteReplyFailure('stop'), undefined);
  assert.equal(incompleteReplyFailure('end_turn'), undefined);

  assert.equal(incompleteReplyFailure('length')?.kind, 'length');
  assert.equal(incompleteReplyFailure('max_tokens')?.kind, 'length');
  assert.equal(incompleteReplyFailure('MAX_TOKENS')?.kind, 'length');
  assert.equal(incompleteReplyFailure('error')?.kind, 'error');
  assert.equal(incompleteReplyFailure('ERROR')?.kind, 'error');
  assert.equal(incompleteReplyFailure('content-filter')?.kind, 'safety');
  assert.equal(incompleteReplyFailure('SAFETY')?.kind, 'safety');
  assert.equal(
    incompleteReplyFailure('MALFORMED_FUNCTION_CALL')?.kind,
    'malformed',
  );
});

test('Session fails cleanly when a partial reply is cut off by length, error, or safety finishReason', async () => {
  const cases = [
    {
      unified: 'length' as const,
      raw: 'max_tokens',
      expectError: /output token limit/i,
      expectSafetyNotice: false,
    },
    {
      unified: 'error' as const,
      raw: 'error',
      expectError: /model provider error/i,
      expectSafetyNotice: false,
    },
    {
      unified: 'content-filter' as const,
      raw: 'content_filter',
      expectError: new RegExp(
        BLOCKED_REPLY_MESSAGE.replace(/[.*+?^$()|[\]\\]/g, '\\$&'),
      ),
      expectSafetyNotice: true,
    },
  ];

  for (const c of cases) {
    const sb = await tempSandbox();

    try {
      const events: CoreEvent[] = [];
      let attempt = 0;
      const model = new MockLanguageModelV4({
        doStream: async () => {
          attempt++;
          const chunks: LanguageModelV4StreamPart[] =
            attempt === 1
              ? [
                  {type: 'text-start', id: 't1'},
                  {
                    type: 'text-delta',
                    id: 't1',
                    delta: 'The second issue is that the release workflow',
                  },
                  {type: 'text-end', id: 't1'},
                  {
                    type: 'finish',
                    usage,
                    finishReason: {unified: c.unified, raw: c.raw},
                  },
                ]
              : [
                  {
                    type: 'finish',
                    usage,
                    finishReason: {unified: c.unified, raw: c.raw},
                  },
                ];

          return {
            stream: simulateReadableStream<LanguageModelV4StreamPart>({chunks}),
          };
        },
      });

      const session = new Session({
        model,
        modelHarness: baseModelHarness,
        sandbox: sb.sandbox,
        tools: {},
        policy: 'auto',
        retryBackoffMs: [0, 0],
        onEvent: e => events.push(e),
      });

      const result = await session.run('check status');
      assert.equal(result.status, 'failed', `expected failed for ${c.unified}`);
      assert.match(result.error ?? '', c.expectError);
      assert.equal(
        result.text,
        'The second issue is that the release workflow',
      );

      const finished = events.find(e => e.type === 'turn.finished');
      assert.ok(finished && finished.type === 'turn.finished');
      assert.equal(finished.status, 'failed');
      assert.match(finished.error ?? '', c.expectError);

      const safety = events.find(e => e.type === 'safety.notice');
      assert.equal(Boolean(safety), c.expectSafetyNotice);
    } finally {
      await rm(sb.dir, {recursive: true, force: true});
    }
  }
});
