import assert from 'node:assert/strict';
import {type TestContext, test} from 'node:test';

import {
  configFromCustom,
  resolveModel,
  testModelConnection,
} from '../../src/index.ts';

const config = configFromCustom('custom/slow', {
  name: 'Slow',
  modelId: 'slow',
  adapter: 'openai-compatible',
  baseURL: 'http://127.0.0.1:9/v1',
  contextWindow: 100_000,
  reasoning: [],
});

/** A model whose server takes the request and never answers, as one loading weights looks from here. */
function silentModel(t: TestContext, customEndpoint: boolean) {
  t.mock.method(
    globalThis,
    'fetch',
    (_url: unknown, init?: RequestInit): Promise<Response> =>
      new Promise((_, reject) =>
        init?.signal?.addEventListener('abort', () =>
          reject(init.signal!.reason),
        ),
      ),
  );

  return resolveModel(config, {model: 'key', customEndpoint}, {});
}

for (const [name, customEndpoint, ms] of [
  ['a custom endpoint', true, 180_000],
  ['a hosted provider', false, 30_000],
] as const) {
  test(`the connection check of ${name} gives up after ${ms / 1000}s`, async t => {
    const {model} = silentModel(t, customEndpoint);
    const real = AbortSignal.timeout.bind(AbortSignal);
    const deadlines: number[] = [];
    t.mock.method(AbortSignal, 'timeout', (given: number) => {
      deadlines.push(given);

      return real(5);
    });

    await assert.rejects(testModelConnection({model}), /timed out/);
    assert.equal(deadlines[0], ms);
  });
}
