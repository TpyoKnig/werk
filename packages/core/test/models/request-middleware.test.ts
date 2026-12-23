import assert from 'node:assert/strict';
import {test} from 'node:test';

import type {LanguageModelV4CallOptions} from '@ai-sdk/provider';
import {generateText, Output, wrapLanguageModel} from 'ai';
import {MockLanguageModelV4} from 'ai/test';
import {z} from 'zod';

import {
  ensureJsonPrompt,
  requestNormalizationMiddleware,
  stripIncompatibleSignatures,
  stripUnsupportedSampling,
} from '../../src/intelligence/models/request-middleware.ts';

function baseParams(
  overrides: Partial<LanguageModelV4CallOptions> = {},
): LanguageModelV4CallOptions {
  return {
    prompt: [
      {role: 'system', content: 'Return a short title.'},
      {role: 'user', content: [{type: 'text', text: 'Fix the login bug'}]},
    ],
    ...overrides,
  };
}

test('ensureJsonPrompt appends JSON instruction to user input when responseFormat is json', () => {
  const params = baseParams({
    responseFormat: {type: 'json', name: 'thread_title'},
  });

  const out = ensureJsonPrompt(params);
  assert.notEqual(out, params);
  const userMsg = out.prompt.find(m => m.role === 'user');
  assert.ok(userMsg && userMsg.role === 'user');
  const text = userMsg.content
    .filter(p => p.type === 'text')
    .map(p => p.text)
    .join('');

  assert.match(text, /json/i);
  assert.ok(text.includes('Fix the login bug'));
});

test('ensureJsonPrompt still appends to user input when only system prompt mentions json', () => {
  const params = baseParams({
    prompt: [
      {role: 'system', content: 'Respond in JSON format.'},
      {role: 'user', content: [{type: 'text', text: 'Summarize this.'}]},
    ],
    responseFormat: {type: 'json'},
  });

  const out = ensureJsonPrompt(params);
  const userMsg = out.prompt.find(m => m.role === 'user');
  assert.ok(userMsg && userMsg.role === 'user');
  const text = userMsg.content
    .filter(p => p.type === 'text')
    .map(p => p.text)
    .join('');

  assert.match(text, /json/i);
});

test('ensureJsonPrompt is a no-op when user input already contains json or format is text', () => {
  const withJson = baseParams({
    prompt: [
      {role: 'user', content: [{type: 'text', text: 'Return JSON please'}]},
    ],
    responseFormat: {type: 'json'},
  });

  assert.equal(ensureJsonPrompt(withJson), withJson);

  const textFormat = baseParams({responseFormat: {type: 'text'}});
  assert.equal(ensureJsonPrompt(textFormat), textFormat);
});

test('stripUnsupportedSampling strips temperature/topP/topK when Anthropic thinking is enabled', () => {
  const params = baseParams({
    temperature: 0.2,
    topP: 0.9,
    topK: 40,
    providerOptions: {
      anthropic: {thinking: {type: 'enabled', budgetTokens: 2048}},
    },
  });

  const out = stripUnsupportedSampling(params, {
    adapter: 'anthropic',
    modelId: 'claude-haiku-4-5',
  });

  assert.equal(out.temperature, undefined);
  assert.equal(out.topP, undefined);
  assert.equal(out.topK, undefined);
});

test('stripUnsupportedSampling strips temperature on OpenRouter/OpenAI-compatible Claude with reasoning', () => {
  const orParams = baseParams({
    temperature: 0.3,
    providerOptions: {
      openrouter: {reasoning: {effort: 'medium'}},
    },
  });

  assert.equal(
    stripUnsupportedSampling(orParams, {
      adapter: 'openai-compatible',
      modelId: 'anthropic/claude-haiku-4-5',
    }).temperature,
    undefined,
  );

  const disabledOr = baseParams({
    temperature: 0.3,
    providerOptions: {
      openrouter: {reasoning: {enabled: false}},
    },
  });

  assert.equal(
    stripUnsupportedSampling(disabledOr, {
      adapter: 'openai-compatible',
      modelId: 'anthropic/claude-haiku-4-5',
    }).temperature,
    0.3,
  );
});

test('stripUnsupportedSampling always strips temperature on Claude 4.7+ / 5.x models', () => {
  for (const modelId of [
    'claude-sonnet-5-5',
    'anthropic/claude-sonnet-5-5',
    'claude-opus-4-7',
    'claude-haiku-5-5',
    'claude-fable-5-2',
  ]) {
    const out = stripUnsupportedSampling(baseParams({temperature: 0}), {
      adapter: 'anthropic',
      modelId,
    });

    assert.equal(
      out.temperature,
      undefined,
      `expected temperature stripped for ${modelId}`,
    );
  }

  // Claude 4.5 without thinking keeps temperature.
  const kept = stripUnsupportedSampling(baseParams({temperature: 0.2}), {
    adapter: 'anthropic',
    modelId: 'claude-haiku-4-5',
  });

  assert.equal(kept.temperature, 0.2);
});

test('stripIncompatibleSignatures drops cross-provider and malformed thinking signatures while keeping valid same-provider ones', () => {
  const params = baseParams({
    prompt: [
      {role: 'user', content: [{type: 'text', text: 'hi'}]},
      {
        role: 'assistant',
        content: [
          {
            type: 'reasoning',
            text: 'claude thought',
            providerOptions: {anthropic: {signature: 'sig-ant'}},
          },
          {
            type: 'reasoning',
            text: 'gemini thought',
            providerOptions: {google: {thoughtSignature: 'sig-gem'}},
          },
          {
            type: 'reasoning',
            text: 'corrupt gemini thought',
            providerOptions: {google: {thoughtSignature: '   '}},
          },
          {
            type: 'text',
            text: 'answer',
            providerOptions: {
              google: {thoughtSignature: 'sig-gem'},
              vertex: {thoughtSignature: 'sig-vtx'},
            },
          },
        ],
        providerOptions: {
          openrouter: {reasoning_details: [{type: 'reasoning.text'}]},
        },
      },
    ],
  });

  // Target: Google (keep only valid google thoughtSignature).
  const forGoogle = stripIncompatibleSignatures(params, {
    adapter: 'google',
    providerId: 'google',
  });

  const googleAssistant = forGoogle.prompt[1]!;
  assert.equal(googleAssistant.role, 'assistant');
  assert.equal(googleAssistant.providerOptions, undefined);
  assert.equal(googleAssistant.content.length, 2);
  assert.equal(googleAssistant.content[0]?.type, 'reasoning');
  assert.equal(
    (
      googleAssistant.content[0]?.providerOptions as Record<
        string,
        Record<string, unknown>
      >
    )?.google?.thoughtSignature,
    'sig-gem',
  );

  assert.deepEqual(googleAssistant.content[1]?.providerOptions, {
    google: {thoughtSignature: 'sig-gem'},
  });

  // Target: Anthropic (keep only valid anthropic reasoning, strip google/vertex/openrouter).
  const forAnthropic = stripIncompatibleSignatures(params, {
    adapter: 'anthropic',
    providerId: 'anthropic',
  });

  const antAssistant = forAnthropic.prompt[1]!;
  assert.equal(antAssistant.role, 'assistant');
  assert.equal(antAssistant.providerOptions, undefined);
  assert.equal(antAssistant.content.length, 2);
  assert.equal(antAssistant.content[0]?.type, 'reasoning');
  assert.deepEqual(antAssistant.content[0]?.providerOptions, {
    anthropic: {signature: 'sig-ant'},
  });

  assert.equal(antAssistant.content[1]?.providerOptions, undefined);

  // Target: Vertex (drops google thoughtSignature so Vertex never sees a Google AI signature).
  const forVertex = stripIncompatibleSignatures(params, {
    adapter: 'google-vertex',
    providerId: 'google-vertex',
  });

  const vertexAssistant = forVertex.prompt[1]!;
  assert.equal(vertexAssistant.role, 'assistant');
  assert.equal(vertexAssistant.content.length, 1);
  assert.deepEqual(vertexAssistant.content[0]?.providerOptions, {
    vertex: {thoughtSignature: 'sig-vtx'},
  });
});

test('requestNormalizationMiddleware works end-to-end with generateText + Output.object', async () => {
  let captured: LanguageModelV4CallOptions | undefined;

  const mock = new MockLanguageModelV4({
    doGenerate: async options => {
      captured = options;

      return {
        content: [{type: 'text', text: '{"title":"Fix login bug"}'}],
        finishReason: {unified: 'stop', raw: 'stop'},
        usage: {
          inputTokens: {total: 10, noCache: 10, cacheRead: 0, cacheWrite: 0},
          outputTokens: {total: 5, text: 5, reasoning: 0},
        },
        warnings: [],
      };
    },
  });

  const wrapped = wrapLanguageModel({
    model: mock,
    middleware: requestNormalizationMiddleware({
      adapter: 'anthropic',
      providerId: 'anthropic',
      modelId: 'claude-sonnet-5-5',
    }),
  });

  const {output} = await generateText({
    model: wrapped,
    system: 'Name the task.',
    prompt: 'Fix the login bug',
    temperature: 0.2,
    output: Output.object({
      name: 'thread_title',
      schema: z.object({title: z.string()}),
    }),
  });

  assert.deepEqual(output, {title: 'Fix login bug'});
  assert.equal(captured?.temperature, undefined);
  const userMsg = captured?.prompt.find(m => m.role === 'user');
  assert.ok(userMsg && userMsg.role === 'user');
  const userText = userMsg.content
    .filter(p => p.type === 'text')
    .map(p => p.text)
    .join('');

  assert.match(userText, /json/i);
});
