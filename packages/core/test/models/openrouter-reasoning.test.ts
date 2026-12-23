import assert from 'node:assert/strict';
import {afterEach, test} from 'node:test';

import {modelHarnessFor, Session} from '../../src/index.ts';
import {adapterFor} from '../../src/intelligence/models/adapters/registry.ts';
import {tempSandbox} from '../helpers.ts';

const realFetch = globalThis.fetch;
afterEach(() => {
  globalThis.fetch = realFetch;
});

function sseResponse(events: unknown[]): Response {
  const body =
    events.map(e => `data: ${JSON.stringify(e)}\n\n`).join('') +
    'data: [DONE]\n\n';

  return new Response(body, {
    status: 200,
    headers: {'content-type': 'text/event-stream'},
  });
}

test('OpenRouter adapter preserves Gemini reasoning_details across tool-call turns on the wire', async () => {
  const {sandbox} = tempSandbox();
  const requests: Record<string, unknown>[] = [];
  const encryptedDetail = {
    type: 'reasoning.encrypted',
    format: 'google-gemini-v1',
    id: 'rs_1',
    index: 0,
    data: 'ENCRYPTED_GEMINI_THOUGHT_SIGNATURE_PAYLOAD',
  };

  globalThis.fetch = (async (_url: string, init: RequestInit) => {
    const body = JSON.parse(String(init.body)) as Record<string, unknown>;
    requests.push(body);

    if (requests.length === 1) {
      return sseResponse([
        {
          id: 'gen-1',
          model: 'google/gemini-4-neon',
          choices: [
            {
              index: 0,
              delta: {
                role: 'assistant',
                reasoning_details: [
                  {
                    type: 'reasoning.summary',
                    format: 'google-gemini-v1',
                    index: 0,
                    summary: 'Let me check the workspace.',
                  },
                  encryptedDetail,
                ],
              },
              finish_reason: null,
            },
          ],
        },
        {
          id: 'gen-1',
          model: 'google/gemini-4-neon',
          choices: [
            {
              index: 0,
              delta: {
                tool_calls: [
                  {
                    index: 0,
                    id: 'call_1',
                    type: 'function',
                    function: {name: 'list_files', arguments: '{}'},
                  },
                ],
              },
              finish_reason: 'tool_calls',
            },
          ],
          usage: {prompt_tokens: 20, completion_tokens: 15, total_tokens: 35},
        },
      ]);
    }

    return sseResponse([
      {
        id: 'gen-2',
        model: 'google/gemini-4-neon',
        choices: [
          {
            index: 0,
            delta: {role: 'assistant', content: 'Done checking.'},
            finish_reason: 'stop',
          },
        ],
        usage: {prompt_tokens: 40, completion_tokens: 5, total_tokens: 45},
      },
    ]);
  }) as typeof fetch;

  const modelId = 'google/gemini-4-neon';
  const harness = modelHarnessFor({
    adapter: 'openai-compatible',
    providerId: 'openrouter',
    modelId,
  });

  const session = new Session({
    model: adapterFor('openai-compatible', 'openrouter').create(modelId, {
      apiKey: 'test-key',
      baseURL: 'https://openrouter.example/api/v1',
      providerName: 'OpenRouter',
    }),
    modelHarness: harness,
    providerOptions: harness.providerOptions(
      {
        id: `openrouter/${modelId}`,
        source: 'catalog',
        providerId: 'openrouter',
        providerName: 'OpenRouter',
        modelId,
        name: 'Gemini 4 Neon',
        adapter: 'openai-compatible',
        contextWindow: 1_000_000,
        maxOutput: 65_536,
        reasoning: {via: 'effort', levels: ['low', 'medium', 'high']},
        effort: 'medium',
      },
      {},
    ),
    sandbox,
    memory: false,
    onEvent: () => {},
  });

  const result = await session.run('list files');
  assert.equal(result.status, 'completed');
  assert.equal(result.text, 'Done checking.');
  assert.equal(requests.length, 2);

  // First request sends OpenRouter reasoning effort.
  assert.deepEqual(requests[0]!.reasoning, {effort: 'medium'});

  // Second request replays the encrypted reasoning_details on the assistant message verbatim.
  const secondMessages = requests[1]!.messages as Array<
    Record<string, unknown>
  >;

  const assistant = secondMessages.find(m => m.role === 'assistant');
  assert.ok(assistant, 'assistant message should be present in second request');
  const details = assistant.reasoning_details as Array<Record<string, unknown>>;
  assert.ok(Array.isArray(details), 'reasoning_details should be preserved');
  assert.ok(
    details.some(
      d =>
        d.type === 'reasoning.encrypted' &&
        d.data === 'ENCRYPTED_GEMINI_THOUGHT_SIGNATURE_PAYLOAD',
    ),
    'encrypted thought signature must be replayed verbatim',
  );
});
