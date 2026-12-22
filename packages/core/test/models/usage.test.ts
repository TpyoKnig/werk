import assert from 'node:assert/strict';
import {test} from 'node:test';

import type {LanguageModelV4Usage} from '@ai-sdk/provider';
import type {UsageRecord} from '@n8n-werk/protocol';
import {
  generateText,
  simulateReadableStream,
  streamText,
  wrapLanguageModel,
} from 'ai';
import {MockLanguageModelV4} from 'ai/test';

import type {ModelConfig} from '../../src/intelligence/models/model-config.ts';
import {
  meteredSteps,
  type AiCallObservation,
  type AiCallObserver,
  meteringMiddleware,
  setAiObserver,
  setUsageMeter,
  withUsage,
} from '../../src/intelligence/models/usage/meter.ts';
import {
  callUsage,
  priceCall,
} from '../../src/intelligence/models/usage/price.ts';

const reported = (
  input: number,
  output: number,
  more: {
    cacheRead?: number;
    cacheWrite?: number;
    reasoning?: number;
    raw?: object;
  } = {},
): LanguageModelV4Usage => ({
  inputTokens: {
    total: input,
    noCache: input - (more.cacheRead ?? 0) - (more.cacheWrite ?? 0),
    cacheRead: more.cacheRead ?? 0,
    cacheWrite: more.cacheWrite ?? 0,
  },
  outputTokens: {
    total: output,
    text: output - (more.reasoning ?? 0),
    reasoning: more.reasoning ?? 0,
  },
  ...(more.raw ? {raw: more.raw as never} : {}),
});

test('a call is priced by kind of token, at the cache and thinking rates when listed', () => {
  const usage = callUsage(
    reported(1_000_000, 1_000_000, {
      cacheRead: 400_000,
      cacheWrite: 100_000,
      reasoning: 250_000,
    }),
  );

  assert.deepEqual(usage, {
    input: 1_000_000,
    noCache: 500_000,
    cacheRead: 400_000,
    cacheWrite: 100_000,
    output: 1_000_000,
    reasoning: 250_000,
  });

  const cost = priceCall(usage, {
    input: 3,
    output: 15,
    cacheRead: 0.3,
    cacheWrite: 3.75,
    reasoning: 10,
  })!;

  assert.equal(cost.input, 1.5);
  assert.ok(Math.abs(cost.cacheRead - 0.12) < 1e-9);
  assert.equal(cost.cacheWrite, 0.375);
  assert.equal(cost.output, 0.75 * 15 + 0.25 * 10);
  assert.equal(cost.estimated, false);
});

test('a call over a long-context threshold is priced at that tier', () => {
  const price = {
    input: 3,
    output: 15,
    tiers: [{above: 200_000, input: 6, output: 22.5}],
  };

  assert.equal(priceCall(callUsage(reported(100_000, 0)), price)!.input, 0.3);
  assert.equal(priceCall(callUsage(reported(300_000, 0)), price)!.input, 1.8);
});

test('tokens without a listed rate are priced at the nearest one and mark the cost estimated', () => {
  const noCachePrices = priceCall(
    callUsage(reported(1_000_000, 0, {cacheRead: 1_000_000})),
    {input: 2, output: 8},
  )!;

  assert.equal(noCachePrices.cacheRead, 2);
  assert.equal(noCachePrices.estimated, true);

  // Anthropic's hour-long cache writes: models.dev lists only the 5-minute rate.
  const hourLong = callUsage(
    reported(1000, 0, {
      cacheWrite: 1000,
      raw: {cache_creation: {ephemeral_1h_input_tokens: 600}},
    }),
  );

  assert.equal(hourLong.cacheWrite1h, 600);
  assert.equal(
    priceCall(hourLong, {input: 3, output: 15, cacheWrite: 3.75})!.estimated,
    true,
  );
});

test('a model without prices has no cost', () => {
  assert.equal(priceCall(callUsage(reported(10, 10)), null), null);
});

const config: ModelConfig = {
  id: 'anthropic/claude-test',
  source: 'catalog',
  providerId: 'anthropic',
  providerName: 'Anthropic',
  modelId: 'claude-test',
  name: 'Claude Test',
  adapter: 'anthropic',
  contextWindow: 200_000,
  maxOutput: 8000,
  reasoning: null,
  effort: null,
};

function recording(price = {input: 1, output: 2}) {
  const records: UsageRecord[] = [];
  setUsageMeter({priceOf: () => price, record: r => records.push(r)});

  return records;
}

const finish = (usage: LanguageModelV4Usage) => ({
  type: 'finish' as const,
  usage,
  finishReason: {unified: 'stop' as const, raw: 'end_turn'},
});

test("every call is recorded once with its usage, price and tags; the model's own tags name the thread", async t => {
  t.after(() => setUsageMeter(undefined));
  const records = recording();
  const model = wrapLanguageModel({
    model: new MockLanguageModelV4({
      doStream: {
        stream: simulateReadableStream({
          chunks: [
            {type: 'text-start', id: '1'},
            {type: 'text-delta', id: '1', delta: 'hi'},
            {type: 'text-end', id: '1'},
            finish(reported(1_000_000, 500_000)),
          ],
        }),
      },
    }),
    middleware: meteringMiddleware(config, {
      feature: 'agent',
      threadId: 't1',
      projectId: 'p1',
    }),
  });

  const result = await withUsage({feature: 'subagent', agentId: 'a1'}, () =>
    streamText({model, prompt: 'hi'}),
  );

  await result.consumeStream();
  const steps = await result.steps;

  assert.equal(records.length, 1);
  const [r] = records;
  assert.equal(r!.feature, 'subagent');
  assert.equal(r!.threadId, 't1');
  assert.equal(r!.agentId, 'a1');
  assert.equal(r!.modelId, 'anthropic/claude-test');
  assert.equal(r!.status, 'ok');
  assert.deepEqual(r!.price, {input: 1, output: 2});
  assert.equal(r!.cost!.total, 2);
  // The caller can read the same figure off its result.
  assert.equal(meteredSteps(steps).cost!.total, 2);
});

test('one-shot calls are recorded, under the feature their scope names', async t => {
  t.after(() => setUsageMeter(undefined));
  const records = recording();
  const model = wrapLanguageModel({
    model: new MockLanguageModelV4({
      doGenerate: {
        content: [{type: 'text', text: 'A title'}],
        finishReason: {unified: 'stop', raw: 'end_turn'},
        usage: reported(100, 10),
        warnings: [],
      },
    }),
    middleware: meteringMiddleware(config, {threadId: 't1'}),
  });

  await withUsage({feature: 'title'}, () =>
    generateText({model, prompt: 'name it'}),
  );

  assert.equal(records.length, 1);
  const [call] = records;
  assert.ok(call?.startedAt && call.finishedAt);
  assert.ok(call.startedAt <= call.finishedAt);
  assert.ok(!('firstTokenAt' in call));
  assert.equal(call.feature, 'title');
  assert.equal(call.threadId, 't1');
  assert.ok(call.cost);
});

test('a successful response with no reported counts is not a free call', async t => {
  t.after(() => setUsageMeter(undefined));
  const records = recording();
  const model = wrapLanguageModel({
    model: new MockLanguageModelV4({
      doGenerate: {
        content: [{type: 'text', text: 'OK'}],
        finishReason: {unified: 'stop', raw: 'stop'},
        warnings: [],
        usage: {
          inputTokens: {
            total: undefined,
            noCache: undefined,
            cacheRead: undefined,
            cacheWrite: undefined,
          },
          outputTokens: {
            total: undefined,
            text: undefined,
            reasoning: undefined,
          },
        },
      },
    }),
    middleware: meteringMiddleware(config),
  });

  await generateText({model, prompt: 'hi'});
  assert.equal(records[0]!.usage, null);
  assert.equal(records[0]!.cost, null);
});

test('a failed call is recorded without usage', async t => {
  t.after(() => setUsageMeter(undefined));
  const records = recording();
  const model = wrapLanguageModel({
    model: new MockLanguageModelV4({
      doGenerate: () => {
        throw new Error('overloaded');
      },
    }),
    middleware: meteringMiddleware(config),
  });

  await assert.rejects(generateText({model, prompt: 'x', maxRetries: 0}));

  assert.equal(records.length, 1);
  assert.equal(records[0]!.status, 'error');
  assert.equal(records[0]!.usage, null);
  assert.equal(records[0]!.feature, 'other');
});

test('a stopped stream is recorded once, as aborted', async t => {
  t.after(() => setUsageMeter(undefined));
  const records = recording();
  const controller = new AbortController();
  const model = wrapLanguageModel({
    model: new MockLanguageModelV4({
      doStream: {
        stream: simulateReadableStream({
          chunks: [
            {type: 'text-start', id: '1'},
            {type: 'text-delta', id: '1', delta: 'a'},
            {type: 'text-delta', id: '1', delta: 'b'},
            {type: 'text-end', id: '1'},
            finish(reported(10, 10)),
          ],
          chunkDelayInMs: 20,
        }),
      },
    }),
    middleware: meteringMiddleware(config),
  });

  const result = streamText({
    model,
    prompt: 'x',
    abortSignal: controller.signal,
  });

  // Read the first chunk, then stop the call mid-stream.
  const chunks = result.textStream[Symbol.asyncIterator]();
  await chunks.next();
  controller.abort();
  await chunks.return?.();

  await new Promise(r => setTimeout(r, 100));
  assert.equal(records.length, 1);
  assert.equal(records[0]!.status, 'aborted');
});

test('AiCallObserver receives generate, stream, and error observations with traceId and I/O', async t => {
  const observations: AiCallObservation[] = [];
  setAiObserver(obs => observations.push(obs));
  t.after(() => setAiObserver(undefined));

  const genModel = wrapLanguageModel({
    model: new MockLanguageModelV4({
      doGenerate: async () => ({
        content: [{type: 'text', text: 'hello back'}],
        finishReason: {unified: 'stop', raw: 'end_turn'},
        usage: reported(12, 8),
        warnings: [],
      }),
    }),
    middleware: meteringMiddleware(config, {threadId: 'thread-42'}),
  });

  await withUsage({feature: 'agent', traceId: 'trace-xyz'}, () =>
    generateText({model: genModel, prompt: 'hello'}),
  );

  assert.equal(observations.length, 1);
  assert.equal(observations[0]!.traceId, 'trace-xyz');
  assert.equal(observations[0]!.sessionId, 'thread-42');
  assert.equal(observations[0]!.status, 'ok');
  assert.equal(observations[0]!.stopReason, 'stop');
  assert.deepEqual(observations[0]!.input, [{role: 'user', content: 'hello'}]);
  assert.deepEqual(observations[0]!.output, [
    {role: 'assistant', content: 'hello back'},
  ]);

  const streamModel = wrapLanguageModel({
    model: new MockLanguageModelV4({
      doStream: {
        stream: simulateReadableStream({
          chunks: [
            {type: 'text-start', id: '1'},
            {type: 'text-delta', id: '1', delta: 'hi '},
            {type: 'text-delta', id: '1', delta: 'there'},
            {type: 'text-end', id: '1'},
            finish(reported(5, 4)),
          ],
        }),
      },
    }),
    middleware: meteringMiddleware(config, {threadId: 'thread-42'}),
  });

  const streamed = streamText({model: streamModel, prompt: 'ping'});
  await streamed.text;

  assert.equal(observations.length, 2);
  assert.equal(observations[1]!.stream, true);
  assert.equal(typeof observations[1]!.timeToFirstTokenSeconds, 'number');
  assert.deepEqual(observations[1]!.output, [
    {role: 'assistant', content: 'hi there'},
  ]);

  const failingModel = wrapLanguageModel({
    model: new MockLanguageModelV4({
      doGenerate: () => {
        const err = Object.assign(new Error('rate limit'), {statusCode: 429});

        throw err;
      },
    }),
    middleware: meteringMiddleware(config),
  });

  await assert.rejects(() =>
    withUsage({feature: 'title', traceId: 'trace-err'}, () =>
      generateText({model: failingModel, prompt: 'x', maxRetries: 0}),
    ),
  );

  assert.equal(observations.length, 3);
  assert.equal(observations[2]!.status, 'error');
  assert.equal(observations[2]!.httpStatus, 429);
  assert.equal(observations[2]!.sessionId, null);
  assert.ok(observations[2]!.error instanceof Error);
});

test('an observer that reads no content is told of each call without its prompt and reply', async t => {
  const observations: AiCallObservation[] = [];
  const observer: AiCallObserver = obs => observations.push(obs);
  observer.wantsContent = () => false;
  setAiObserver(observer);
  t.after(() => setAiObserver(undefined));

  const streamModel = wrapLanguageModel({
    model: new MockLanguageModelV4({
      doStream: {
        stream: simulateReadableStream({
          chunks: [
            {type: 'text-start', id: '1'},
            {type: 'text-delta', id: '1', delta: 'hi'},
            {type: 'text-end', id: '1'},
            finish(reported(5, 4)),
          ],
        }),
      },
    }),
    middleware: meteringMiddleware(config),
  });

  await streamText({model: streamModel, prompt: 'ping'}).text;

  const genModel = wrapLanguageModel({
    model: new MockLanguageModelV4({
      doGenerate: async () => ({
        content: [{type: 'text', text: 'hello back'}],
        finishReason: {unified: 'stop', raw: 'end_turn'},
        usage: reported(12, 8),
        warnings: [],
      }),
    }),
    middleware: meteringMiddleware(config),
  });

  await generateText({model: genModel, prompt: 'hello'});

  assert.deepEqual(
    observations.map(o => [o.status, o.usage?.input, o.input, o.output]),
    [
      ['ok', 5, undefined, undefined],
      ['ok', 12, undefined, undefined],
    ],
  );

  assert.equal(typeof observations[0]!.timeToFirstTokenSeconds, 'number');
});
