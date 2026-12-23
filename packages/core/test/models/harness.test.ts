import assert from 'node:assert/strict';
import {test} from 'node:test';

import {STEERED} from '@n8n-werk/protocol';
import type {ModelMessage, ToolSet} from 'ai';

import {modelHarnessFor} from '../../src/index.ts';
import {withContextState} from '../../src/intelligence/context/context-block.ts';
import {
  composeModelHarness,
  type ModelHarnessLayer,
} from '../../src/intelligence/models/harness/harness.ts';
import {STEER_TURN_SEPARATOR} from '../../src/intelligence/models/harness/steer-turns.ts';

const call = {sessionId: 's', cacheKey: 'k', step: 0};

test('modelHarnessFor picks the layers that match, broadest first', () => {
  assert.deepEqual(
    modelHarnessFor({
      adapter: 'anthropic',
      providerId: 'anthropic',
      modelId: 'claude-x',
    }).layers,
    ['base', 'anthropic'],
  );

  assert.deepEqual(
    modelHarnessFor({adapter: 'openai', providerId: 'openai', modelId: 'gpt'})
      .layers,
    ['base', 'openai'],
  );
});

test('the base layer adds the cache key without overriding one already set', () => {
  const p = modelHarnessFor({
    adapter: 'openai',
    providerId: 'openai',
    modelId: 'gpt',
  });

  assert.deepEqual(p.request({}, call), {openai: {promptCacheKey: 'k'}});
  assert.deepEqual(
    p.request({openai: {promptCacheKey: 'x', reasoningEffort: 'low'}}, call),
    {
      openai: {promptCacheKey: 'x', reasoningEffort: 'low'},
    },
  );
});

test('only OpenAI models that take them get a workspace cache point, also through Bifrost', () => {
  const prefix = '<context>\nProject rules';
  const rest = '\n\nCurrent files\n</context>';
  const user: ModelMessage = {
    role: 'user',
    content: [{type: 'text', text: prefix + rest}],
  };

  const history = [withContextState(user, {}, true, prefix.length)];
  const original = structuredClone(history);
  const openai = {adapter: 'openai', providerId: 'openai'} as const;
  const bifrost = {adapter: 'openai', providerId: 'bifrost'} as const;

  for (const config of [
    {...openai, modelId: 'gpt-5.6'},
    {...openai, modelId: 'gpt-5.10'},
    {...openai, modelId: 'gpt-6-mini'},
    {...bifrost, modelId: 'openai/gpt-6.3-astra'},
    {...bifrost, modelId: 'gpt-6-luna'},
  ]) {
    const harness = modelHarnessFor(config);
    const marked = harness.messages(history, call);
    assert.deepEqual(marked[0]?.content, [
      {
        type: 'text',
        text: prefix,
        providerOptions: {openai: {promptCacheBreakpoint: {mode: 'explicit'}}},
      },
      {type: 'text', text: rest},
    ]);

    assert.deepEqual(harness.messages(marked, call), marked);
    assert.deepEqual(
      harness.messages(history, {...call, oneShot: true}),
      original,
    );

    assert.deepEqual(history, original);
  }

  for (const config of [
    {...openai, modelId: 'gpt-5.5'},
    {...openai, modelId: 'unknown'},
    {...openai, providerId: 'custom', modelId: 'gpt-6'},
    {...bifrost, modelId: 'openai/gpt-5.5'},
    {...bifrost, modelId: 'azure/gpt-6'},
    {adapter: 'openai-compatible', providerId: 'bifrost', modelId: 'gpt-6'},
  ] as const) {
    assert.deepEqual(modelHarnessFor(config).messages(history, call), original);
  }
});

test('Anthropic gets a workspace cache point, unless the request stands alone', () => {
  const harness = modelHarnessFor({
    adapter: 'anthropic',
    providerId: 'anthropic',
    modelId: 'claude',
  });

  const prefix = '<context>\nRules';
  const rest = '\n\nFiles\n</context>';
  const history = [
    withContextState(
      {role: 'user', content: [{type: 'text', text: prefix + rest}]},
      {},
      true,
      prefix.length,
    ),
  ];

  assert.deepEqual(harness.messages(history, call)[0]?.content, [
    {
      type: 'text',
      text: prefix,
      providerOptions: {anthropic: {cacheControl: {type: 'ephemeral'}}},
    },
    {type: 'text', text: rest},
  ]);

  assert.deepEqual(
    harness.messages(history, {...call, oneShot: true})[0]?.content,
    history[0]?.content,
  );
});

test('only OpenAI models that keep a cache per key share one across a workspace', () => {
  const shared = {...call, workspaceKey: 'project'};
  const openai = {adapter: 'openai', providerId: 'openai'} as const;
  const bifrost = {adapter: 'openai', providerId: 'bifrost'} as const;

  for (const config of [
    {...openai, modelId: 'gpt-5.6'},
    {...openai, modelId: 'gpt-6-luna'},
    {...openai, modelId: 'gpt-6.3-astra'},
    {...bifrost, modelId: 'openai/gpt-6.3-astra'},
    {...bifrost, modelId: 'gpt-6-luna'},
  ]) {
    const harness = modelHarnessFor(config);
    assert.deepEqual(harness.request({}, shared), {
      openai: {promptCacheKey: 'project'},
    });

    assert.deepEqual(harness.request({}, call), {
      openai: {promptCacheKey: 'k'},
    });

    assert.deepEqual(
      harness.request(
        {openai: {promptCacheKey: 'x', reasoningEffort: 'low'}},
        shared,
      ),
      {openai: {promptCacheKey: 'x', reasoningEffort: 'low'}},
    );
  }

  for (const config of [
    {...openai, modelId: 'gpt-5.5'},
    {...openai, modelId: 'unknown'},
    {...openai, providerId: 'custom', modelId: 'gpt-6'},
    {...bifrost, modelId: 'openai/gpt-5.5'},
    {...bifrost, modelId: 'azure/gpt-6'},
    {adapter: 'openai-compatible', providerId: 'bifrost', modelId: 'gpt-6'},
    {adapter: 'anthropic', providerId: 'anthropic', modelId: 'claude'},
  ] as const) {
    assert.deepEqual(modelHarnessFor(config).request({}, shared).openai, {
      promptCacheKey: 'k',
    });
  }
});

test("on OpenRouter a workspace's threads share a session and get cache points only on the upstreams that read more with them", () => {
  const project = {...call, workspaceKey: 'project'};
  const openrouter = {
    adapter: 'openai-compatible',
    providerId: 'openrouter',
  } as const;

  const prefix = '<context>\nRules';
  const rest = '\n\nFiles\n</context>';
  const history = [
    withContextState(
      {role: 'user', content: [{type: 'text', text: prefix + rest}]},
      {},
      true,
      prefix.length,
    ),
  ];

  const point = {openrouter: {cache_control: {type: 'ephemeral'}}};

  for (const modelId of [
    'openai/gpt-6.3-astra',
    'openai/gpt-6-luna:nitro',
    'deepseek/deepseek-v4.1-flash',
    'anthropic/claude-haiku-5.5',
    'google/gemini-3.8-flash',
  ]) {
    const harness = modelHarnessFor({...openrouter, modelId});
    assert.deepEqual(harness.request({}, project).openrouter, {
      session_id: 'project',
    });

    assert.deepEqual(harness.messages(history, project)[0]?.content, [
      {type: 'text', text: prefix, providerOptions: point},
      {type: 'text', text: rest},
    ]);

    assert.deepEqual(harness.request({}, call).openrouter, {user: 'k'});
    assert.equal(harness.messages(history, call), history);
    assert.equal(
      harness.messages(history, {...project, oneShot: true}),
      history,
    );

    assert.deepEqual(
      harness.request({openrouter: {user: 'custom'}}, project).openrouter,
      {user: 'custom'},
    );
  }

  for (const modelId of [
    'openai/gpt-5.4',
    'x-ai/grok-4.3',
    'mistralai/mistral-small-2603',
    'google/gemma-4-27b-it',
  ]) {
    const harness = modelHarnessFor({...openrouter, modelId});
    assert.deepEqual(harness.request({}, project).openrouter, {
      user: 'k',
    });

    assert.equal(harness.messages(history, project), history);
  }
});

test('the workspace cache ignores user markup and old or invalid history', () => {
  const harness = modelHarnessFor({
    adapter: 'anthropic',
    providerId: 'anthropic',
    modelId: 'claude',
  });

  const user: ModelMessage = {
    role: 'user',
    content: [{type: 'text', text: '<context>\nSome text\n</context>'}],
  };

  for (const first of [
    user,
    withContextState(user, {}, true),
    withContextState(user, {}, false, 15),
    withContextState(user, {}, true, 500),
  ]) {
    const history = [first];
    assert.equal(harness.messages(history, call), history);
  }
});

test('the memory policy runs through the layers', () => {
  const policy = {
    observeNewShare: 0.1,
    observeMidTurnAtShare: 0.6,
    waitAtShare: 0.9,
    observeAtShare: 0.2,
    reflectAtShare: 0.15,
    reflectToShare: 0.09,
    workingSetShare: 0.01,
    cacheTtlMs: 300_000,
    retryMs: 30_000,
  };

  const p = modelHarnessFor({
    adapter: 'openai',
    providerId: 'openai',
    modelId: 'gpt',
  });

  assert.deepEqual(p.memory(policy, {contextWindow: 200_000}), policy);
  const longCache: ModelHarnessLayer = {
    name: 'long',
    match: {},
    memory: m => ({...m, cacheTtlMs: 3_600_000}),
  };

  const composed = composeModelHarness([
    longCache,
    {
      name: 'half',
      match: {},
      memory: m => ({...m, cacheTtlMs: m.cacheTtlMs / 2}),
    },
  ]);

  assert.equal(composed.memory(policy, {}).cacheTtlMs, 1_800_000);
});

test('layers run in order and can rename tools', () => {
  const rename: ModelHarnessLayer = {
    name: 'rename',
    match: {model: /^glm-/},
    tools: ({tools, names}) => {
      const {read_file, ...rest} = tools;

      return {
        tools: {...rest, ...(read_file ? {Read: read_file} : {})},
        names: {...names, Read: 'read_file'},
      };
    },
    system: s => `${s}!`,
  };

  const shout: ModelHarnessLayer = {
    name: 'shout',
    match: {},
    system: s => s.toUpperCase(),
  };

  const p = composeModelHarness([shout, rename]);
  assert.equal(p.system('hi', call), 'HI!');
  const out = p.tools({read_file: {}, search: {}} as unknown as ToolSet, call);
  assert.deepEqual(Object.keys(out.tools).sort(), ['Read', 'search']);
  assert.deepEqual(out.names, {Read: 'read_file'});
  assert.equal(
    modelHarnessFor({adapter: 'openai', providerId: 'x', modelId: 'glm-5'}, [
      rename,
    ]).layers[0],
    'rename',
  );
});

test('openrouter-gemini wraps plain-text tool results as JSON without mutating history', () => {
  const harness = modelHarnessFor({
    adapter: 'openai-compatible',
    providerId: 'openrouter',
    modelId: 'google/gemini-4-neon',
  });

  assert.deepEqual(harness.layers, [
    'base',
    'openai-compatible',
    'openrouter',
    'openrouter-workspace',
    'gemini',
    'openrouter-gemini',
  ]);

  const otherOpenRouter = modelHarnessFor({
    adapter: 'openai-compatible',
    providerId: 'openrouter',
    modelId: 'openai/gpt-5.4',
  });

  assert.deepEqual(otherOpenRouter.layers, [
    'base',
    'openai-compatible',
    'openrouter',
  ]);

  const messages: ModelMessage[] = [
    {role: 'user', content: 'load preview skill'},
    {
      role: 'tool',
      content: [
        {
          type: 'tool-result',
          toolCallId: 'c1',
          toolName: 'load_skill',
          output: {type: 'text', value: 'html { height: 100% }\nrest of skill'},
        },
        {
          type: 'tool-result',
          toolCallId: 'c2',
          toolName: 'read_file',
          output: {type: 'error-text', value: 'ENOENT { code: 404 }'},
        },
        {
          type: 'tool-result',
          toolCallId: 'c3',
          toolName: 'json_tool',
          output: {type: 'json', value: {already: true}},
        },
      ],
    },
  ];

  const out = harness.messages(messages, call);
  const toolMsg = out[1];
  assert.equal(toolMsg?.role, 'tool');
  assert.deepEqual(toolMsg.content, [
    {
      type: 'tool-result',
      toolCallId: 'c1',
      toolName: 'load_skill',
      output: {
        type: 'json',
        value: {result: 'html { height: 100% }\nrest of skill'},
      },
    },
    {
      type: 'tool-result',
      toolCallId: 'c2',
      toolName: 'read_file',
      output: {
        type: 'error-json',
        value: {error: 'ENOENT { code: 404 }'},
      },
    },
    {
      type: 'tool-result',
      toolCallId: 'c3',
      toolName: 'json_tool',
      output: {type: 'json', value: {already: true}},
    },
  ]);

  // Original history is untouched.
  const origTool = messages[1];
  assert.equal(origTool?.role, 'tool');
  assert.equal(origTool.content[0]?.type, 'tool-result');
  assert.equal(origTool.content[0].output.type, 'text');
});

test('openrouter-gemini wraps tool results that had media moved out by openai-compatible', () => {
  const harness = modelHarnessFor({
    adapter: 'openai-compatible',
    providerId: 'openrouter',
    modelId: 'google/gemini-2.5-pro',
  });

  const messages: ModelMessage[] = [
    {
      role: 'tool',
      content: [
        {
          type: 'tool-result',
          toolCallId: 'c1',
          toolName: 'screenshot',
          output: {
            type: 'content',
            value: [
              {type: 'text', text: 'style { color: red }'},
              {
                type: 'file',
                mediaType: 'image/png',
                data: {type: 'data', data: new Uint8Array([1, 2, 3])},
              },
            ],
          },
        },
      ],
    },
  ];

  const out = harness.messages(messages, call);
  assert.equal(out.length, 2);
  assert.equal(out[0]?.role, 'tool');
  assert.equal(out[1]?.role, 'user');
  const part = out[0].content[0];
  assert.equal(part?.type, 'tool-result');
  assert.equal(part.output.type, 'json');
  assert.deepEqual(part.output.value, {
    result: 'style { color: red }\n\n[Image attached in the next message.]',
  });
});

test('openrouter layer sets sticky user routing, reasoning options, and caps inline image payloads', () => {
  const harness = modelHarnessFor({
    adapter: 'openai-compatible',
    providerId: 'openrouter',
    modelId: 'google/gemini-4-neon',
  });

  assert.deepEqual(harness.request({}, call), {
    openai: {promptCacheKey: 'k'},
    openrouter: {user: 'k'},
  });

  // Does not override an explicit user already set.
  assert.deepEqual(harness.request({openrouter: {user: 'custom'}}, call), {
    openai: {promptCacheKey: 'k'},
    openrouter: {user: 'custom'},
  });

  // Maps reasoning effort into OpenRouter's `reasoning` object.
  assert.deepEqual(
    harness.providerOptions(
      {
        id: 'openrouter/google/gemini-4-neon',
        source: 'catalog',
        providerId: 'openrouter',
        providerName: 'OpenRouter',
        modelId: 'google/gemini-4-neon',
        name: 'Gemini 4 Neon',
        adapter: 'openai-compatible',
        contextWindow: 1_000_000,
        maxOutput: 65_536,
        reasoning: {via: 'effort', levels: ['low', 'medium', 'high', 'max']},
        effort: 'high',
      },
      {},
    ).openrouter,
    {reasoning: {effort: 'high'}},
  );

  // Caps image limits below OpenRouter's 30 MB base64 refusal threshold.
  assert.deepEqual(
    harness.imageLimits({images: 50, bytes: 100 * 1024 * 1024}),
    {images: 20, bytes: 20 * 1024 * 1024},
  );
});

test('gemini layer appends anti-micro-read guidance across direct and OpenRouter Gemini models', () => {
  const direct = modelHarnessFor({
    adapter: 'google',
    providerId: 'google',
    modelId: 'gemini-2.5-pro',
  });

  const viaOpenRouter = modelHarnessFor({
    adapter: 'openai-compatible',
    providerId: 'openrouter',
    modelId: 'google/gemini-4-neon',
  });

  const claude = modelHarnessFor({
    adapter: 'anthropic',
    providerId: 'anthropic',
    modelId: 'claude-opus-5-5',
  });

  assert.match(direct.system('BASE', call), /read_file.*300–500 lines/);
  assert.match(viaOpenRouter.system('BASE', call), /read_file.*300–500 lines/);
  assert.equal(claude.system('BASE', call), 'BASE');

  const scriptPrompt = direct.system(
    'BASE\n\n# Script mode\nUse run_script.',
    call,
  );

  assert.match(scriptPrompt, /Promise\.all/);
  assert.match(scriptPrompt, /split large file writes/);
  assert.doesNotMatch(scriptPrompt, /read_file/);
});

test('anthropic layer splits tool results from steered user messages without mutating history', () => {
  const claude = modelHarnessFor({
    adapter: 'anthropic',
    providerId: 'anthropic',
    modelId: 'claude-fable-5-2',
  });

  const gpt = modelHarnessFor({
    adapter: 'openai',
    providerId: 'openai',
    modelId: 'gpt-6-astra',
  });

  const messages: ModelMessage[] = [
    {role: 'user', content: 'run tests'},
    {
      role: 'assistant',
      content: [
        {
          type: 'tool-call',
          toolCallId: 'c1',
          toolName: 'run_command',
          input: {},
        },
      ],
    },
    {
      role: 'tool',
      content: [
        {
          type: 'tool-result',
          toolCallId: 'c1',
          toolName: 'run_command',
          output: {type: 'text', value: 'still running'},
        },
      ],
    },
    {
      role: 'user',
      content: 'what is taking so long?',
      providerOptions: STEERED,
    },
  ];

  const shaped = claude.messages(messages, call);
  assert.equal(shaped.length, 5);
  assert.equal(shaped[2]?.role, 'tool');
  assert.deepEqual(shaped[3], {
    role: 'assistant',
    content: STEER_TURN_SEPARATOR,
  });

  assert.equal(shaped[4], messages[3]);
  // Original array untouched.
  assert.equal(messages.length, 4);

  // Other adapters and non-steered messages pass through unchanged.
  assert.strictEqual(gpt.messages(messages, call), messages);
  const plain: ModelMessage[] = [
    messages[0]!,
    {role: 'assistant', content: 'done'},
    {role: 'user', content: 'next', providerOptions: STEERED},
  ];

  assert.strictEqual(claude.messages(plain, call), plain);
});
