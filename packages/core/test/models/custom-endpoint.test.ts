import assert from 'node:assert/strict';
import {mock, type TestContext, test} from 'node:test';
import {setImmediate as settle} from 'node:timers/promises';

import type {CoreEvent} from '@n8n-werk/protocol';

import {
  configFromCustom,
  resolveModel,
  Session,
  testModelConnection,
} from '../../src/index.ts';
import {tempSandbox} from '../helpers.ts';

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
  // The repo's TypeScript lib has no `Promise.withResolvers`.
  let called!: () => void;
  const asked = new Promise<void>(resolve => (called = resolve));
  let calls = 0;
  t.mock.method(
    globalThis,
    'fetch',
    (_url: unknown, init?: RequestInit): Promise<Response> => {
      calls++;
      called();

      return new Promise((_, reject) =>
        init?.signal?.addEventListener('abort', () =>
          reject(init.signal!.reason),
        ),
      );
    },
  );

  return {
    ...resolveModel(config, {model: 'key', customEndpoint}, {}),
    asked,
    calls: () => calls,
  };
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

for (const [name, customEndpoint, override, ms, said] of [
  ['a custom endpoint', true, undefined, 180_000, /within 3m\b/],
  ['a hosted provider', false, undefined, 90_000, /within 1m 30s/],
  ['a custom endpoint with an override', true, 5_000, 5_000, /within 5s/],
] as const) {
  test(`a turn on ${name} waits ${ms / 1000}s for the first response`, async t => {
    const {model, asked, calls} = silentModel(t, customEndpoint);
    const events: CoreEvent[] = [];
    const finished = () => events.some(e => e.type === 'turn.finished');
    const session = new Session({
      model,
      sandbox: tempSandbox().sandbox,
      retryBackoffMs: [1],
      ...(override && {firstResponseTimeoutMs: override}),
      onEvent: e => events.push(e),
    });
    mock.timers.enable({apis: ['setTimeout']});
    t.after(() => mock.timers.reset());

    const turn = session.handle({type: 'session.message', text: 'hello'});
    await asked;
    mock.timers.tick(ms - 1);
    await settle();
    assert.ok(!finished());
    assert.equal(calls(), 1);
    mock.timers.tick(1);

    // A first-response timeout gets one more try, with the same wait.
    for (let i = 0; i < 1_000 && calls() < 2 && !finished(); i++) {
      await settle();
      mock.timers.tick(1);
    }

    // Before awaiting the turn: without a second try it would never end.
    assert.equal(calls(), 2);
    mock.timers.tick(ms);
    await turn;

    const done = events.find(e => e.type === 'turn.finished');
    assert.match(
      done?.type === 'turn.finished' ? (done.error ?? '') : '',
      said,
    );
  });
}
