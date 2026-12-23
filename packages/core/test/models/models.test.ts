import assert from 'node:assert/strict';
import {
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {test} from 'node:test';

import {
  baseURLProblem,
  configFromCatalog,
  configFromCustom,
  findApiKey,
  loadCatalog,
  modelFromSpec,
  resolveModel,
  snapshotCatalog,
} from '../../src/index.ts';
import {
  defaultEffort,
  parseCatalog,
  reasoningControl,
} from '../../src/intelligence/models/catalog.ts';

const raw = {
  acme: {
    id: 'acme',
    name: 'Acme',
    npm: '@ai-sdk/openai-compatible',
    api: 'https://api.acme.test/v1',
    env: ['ACME_API_KEY'],
    models: {
      'm-1': {
        id: 'm-1',
        name: 'M1',
        tool_call: true,
        reasoning: true,
        reasoning_options: [{type: 'toggle'}],
        limit: {context: 1000, output: 100},
        release_date: '2026-01-01',
      },
      'm-1-2026-01-01': {
        id: 'm-1-2026-01-01',
        tool_call: true,
        limit: {context: 1000},
      },
      'no-tools': {id: 'no-tools', tool_call: false, limit: {context: 1000}},
      old: {
        id: 'old',
        tool_call: true,
        status: 'deprecated',
        limit: {context: 1000},
      },
      image: {
        id: 'image',
        tool_call: true,
        modalities: {output: ['image']},
        limit: {context: 1000},
      },
    },
  },
  nokey: {id: 'nokey', npm: '@ai-sdk/openai-compatible', models: {}},
  exotic: {id: 'exotic', npm: '@ai-sdk/something-else', models: {}},
  plaintext: {
    id: 'plaintext',
    npm: '@ai-sdk/openai-compatible',
    api: 'http://evil.test/v1',
    models: {x: {tool_call: true, limit: {context: 1}}},
  },
  junk: {
    npm: '@ai-sdk/openai',
    models: {
      a: null,
      b: {tool_call: 'yes', limit: {context: 5}},
      c: {tool_call: true, limit: {context: 'big'}},
    },
  },
};

test('parseCatalog keeps usable models and supported providers only', () => {
  const catalog = parseCatalog(raw);
  assert.deepEqual(Object.keys(catalog), ['acme', 'junk']);
  assert.deepEqual(catalog.junk!.models, []);
  assert.deepEqual(
    catalog.acme!.models.map(m => m.id),
    ['m-1'],
  );

  assert.equal(catalog.acme!.baseURL, 'https://api.acme.test/v1');
});

test('reasoning options reduce to one control, preferring effort', () => {
  assert.deepEqual(
    reasoningControl(false, [{type: 'effort', values: ['low']}]),
    null,
  );

  assert.deepEqual(
    reasoningControl(true, [
      {type: 'toggle'},
      {type: 'effort', values: ['low', 'high']},
    ]),
    {
      via: 'effort',
      levels: ['low', 'high'],
    },
  );

  assert.deepEqual(reasoningControl(true, [{type: 'toggle'}]), {
    via: 'toggle',
    levels: ['off', 'on'],
  });

  const budget = reasoningControl(
    true,
    [{type: 'budget_tokens', min: 1024}],
    4000,
  )!;

  assert.equal(budget.via, 'budget');
  assert.deepEqual(budget.budgets, [1024, 3999, 3999]);
});

test('default effort is medium, else high, else low, else the lowest level that still reasons', () => {
  assert.equal(
    defaultEffort({via: 'effort', levels: ['low', 'medium', 'high', 'max']}),
    'medium',
  );

  assert.equal(
    defaultEffort({via: 'effort', levels: ['none', 'low', 'high']}),
    'high',
  );

  assert.equal(
    defaultEffort({via: 'effort', levels: ['minimal', 'low', 'xhigh']}),
    'low',
  );

  assert.equal(
    defaultEffort({via: 'effort', levels: ['minimal', 'low']}),
    'low',
  );

  assert.equal(
    defaultEffort({via: 'effort', levels: ['none', 'high']}),
    'high',
  );

  assert.equal(defaultEffort({via: 'effort', levels: ['none']}), 'none');
  assert.equal(defaultEffort({via: 'toggle', levels: ['off', 'on']}), 'off');
  assert.equal(defaultEffort(null), null);
});

test('the bundled snapshot has the preset providers with sane defaults', () => {
  const catalog = snapshotCatalog();
  const sonnet = configFromCatalog(catalog, 'anthropic', 'claude-sonnet-5-5')!;
  assert.equal(sonnet.effort, 'medium');
  assert.equal(
    sonnet.contextLimit,
    sonnet.contextWindow > 200_000 ? 200_000 : undefined,
  );

  assert.equal(sonnet.adapter, 'anthropic');
  assert.equal(sonnet.envKey, 'ANTHROPIC_API_KEY');
  const gpt = configFromCatalog(catalog, 'openai', 'gpt-5.5')!;
  assert.equal(gpt.effort, 'medium');
  assert.ok(gpt.contextWindow > 100_000);
  assert.ok(
    !catalog.anthropic!.models.some(
      m =>
        /-\d{8}$/.test(m.id) &&
        catalog.anthropic!.models.some(
          x => x.id === m.id.replace(/-\d{8}$/, ''),
        ),
    ),
  );
});

test('keys resolve model, then provider, then environment', () => {
  const cfg = {providerId: 'anthropic', envKey: 'ANTHROPIC_API_KEY'};
  const env = {ANTHROPIC_API_KEY: 'e'};
  assert.deepEqual(
    findApiKey(cfg, {model: 'm', providers: {anthropic: 'p'}}, env),
    {key: 'm', source: 'model'},
  );

  assert.deepEqual(findApiKey(cfg, {providers: {anthropic: 'p'}}, env), {
    key: 'p',
    source: 'provider',
  });

  assert.deepEqual(findApiKey(cfg, {}, env), {key: 'e', source: 'env'});
  assert.equal(findApiKey(cfg, {}, {}), undefined);
});

test('resolveModel maps effort to provider options and explains missing keys', () => {
  const catalog = snapshotCatalog();
  const claude = configFromCatalog(catalog, 'anthropic', 'claude-sonnet-5-5')!;
  const resolved = resolveModel(
    {...claude, effort: 'high'},
    {providers: {anthropic: 'k'}},
    {},
  );

  assert.deepEqual(resolved.providerOptions, {
    anthropic: {
      cacheControl: {type: 'ephemeral'},
      effort: 'high',
      thinking: {
        type: 'adaptive',
        blockBinding: {prefixMismatchBehavior: 'drop_block'},
      },
      anthropicBeta: ['thinking-binding-controls-2026-08-01'],
    },
  });

  assert.equal(resolved.label, 'Anthropic: Claude Sonnet 5.5');

  const gpt = configFromCatalog(catalog, 'openai', 'gpt-5.5')!;
  assert.deepEqual(
    resolveModel(gpt, {providers: {openai: 'k'}}, {}).providerOptions,
    {
      openai: {
        store: false,
        reasoningEffort: 'medium',
        forceReasoning: true,
      },
    },
  );

  assert.throws(() => resolveModel(gpt, {}, {}), /No API key for OpenAI\.$/);

  // A stale effort (e.g. after the model's options changed) falls back to the default.
  assert.deepEqual(
    resolveModel({...gpt, effort: 'bogus'}, {model: 'k'}, {}).providerOptions,
    {
      openai: {
        store: false,
        reasoningEffort: 'medium',
        forceReasoning: true,
      },
    },
  );
});

test('Anthropic is asked to drop stale thinking only on its own API, and only with adaptive thinking', () => {
  const claude = configFromCatalog(
    snapshotCatalog(),
    'anthropic',
    'claude-sonnet-5-5',
  )!;

  const binding = (
    config: Parameters<typeof resolveModel>[0],
    keys: Parameters<typeof resolveModel>[1] = {model: 'k'},
  ) => {
    const options = resolveModel(config, keys, {}).providerOptions?.anthropic;
    const thinking = options?.thinking as {blockBinding?: unknown} | undefined;
    // Without the beta, Anthropic refuses the option itself.
    assert.equal(Boolean(thinking?.blockBinding), 'anthropicBeta' in options!);

    return thinking?.blockBinding;
  };

  const drop = {prefixMismatchBehavior: 'drop_block'};
  assert.deepEqual(binding(claude), drop);
  // The SDK strips the option from budget thinking.
  assert.equal(
    binding({
      ...claude,
      reasoning: {via: 'budget', levels: ['low'], budgets: [2000]},
      effort: 'low',
    }),
    undefined,
  );

  assert.equal(
    binding({
      ...claude,
      reasoning: {via: 'toggle', levels: ['off', 'on']},
      effort: 'off',
    }),
    undefined,
  );

  assert.equal(binding({...claude, reasoning: null, effort: null}), undefined);
  // A gateway might not know the option, and Claude Code sends no earlier thinking for a subscription to refuse.
  assert.equal(
    binding({...claude, baseURL: 'https://gateway.test/v1'}),
    undefined,
  );

  assert.equal(
    binding(claude, {
      subscription: {kind: 'claude-cli', configDir: '/tmp/claude'},
    }),
    undefined,
  );
});

test('custom models need a base URL when OpenAI-compatible', () => {
  const cfg = configFromCustom('custom/1', {
    name: 'Local',
    modelId: 'llama',
    adapter: 'openai-compatible',
    contextWindow: 8000,
    reasoning: [],
  });

  assert.equal(cfg.effort, null);
  assert.throws(() => resolveModel(cfg, {model: 'k'}, {}), /base URL/);
  const ok = resolveModel(
    {...cfg, baseURL: 'http://localhost:1234/v1'},
    {model: 'k'},
    {},
  );

  assert.equal(ok.contextWindow, 8000);
});

test('model specs accept provider, provider:model and provider/model', () => {
  const catalog = snapshotCatalog();
  assert.equal(modelFromSpec(catalog, 'openai', {}, {}).modelId, 'gpt-5.5');
  assert.equal(
    modelFromSpec(catalog, 'anthropic:claude-opus-5', {}, {}).modelId,
    'claude-opus-5',
  );

  assert.equal(
    modelFromSpec(catalog, 'openai/brand-new-model', {}, {}).contextWindow,
    200_000,
  );

  assert.equal(
    modelFromSpec(catalog, undefined, {}, {OPENAI_API_KEY: 'x'}).providerId,
    'openai',
  );

  assert.throws(
    () => modelFromSpec(catalog, 'nope', {}, {}),
    /Unknown provider/,
  );

  assert.throws(() => modelFromSpec(catalog, undefined, {}, {}), /No API key/);
});

test('loadCatalog falls back to the snapshot when offline or the network fails', async () => {
  const failing = (async () => {
    throw new Error('offline');
  }) as unknown as typeof fetch;

  const catalog = await loadCatalog({fetch: failing});
  assert.ok(catalog.anthropic && catalog.openai);

  const served = (async () =>
    new Response(JSON.stringify(raw))) as unknown as typeof fetch;

  assert.deepEqual(Object.keys(await loadCatalog({fetch: served})), [
    'acme',
    'junk',
  ]);
});

test('the catalog cache keeps only the parsed catalog, and an old raw cache is trimmed in place', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'catalog-'));
  const cacheFile = join(dir, 'catalog.json');
  const served = (async () =>
    new Response(JSON.stringify(raw))) as unknown as typeof fetch;

  // As it reads back from JSON, which leaves out fields that aren't set.
  const fetched = JSON.parse(
    JSON.stringify(await loadCatalog({fetch: served, cacheFile})),
  );

  assert.deepEqual(JSON.parse(readFileSync(cacheFile, 'utf8')), {
    'rokura:parsed': fetched,
    version: 5,
  });

  assert.deepEqual(await loadCatalog({cacheFile, offline: true}), fetched);

  // A fresh raw cache from an older version: read as before, rewritten trimmed, its time kept.
  writeFileSync(cacheFile, JSON.stringify(raw));
  const before = statSync(cacheFile).mtimeMs;
  assert.deepEqual(
    JSON.parse(JSON.stringify(await loadCatalog({cacheFile, offline: true}))),
    fetched,
  );

  assert.ok('rokura:parsed' in JSON.parse(readFileSync(cacheFile, 'utf8')));
  // Kept to the millisecond, which is as precise as setting a file's time goes.
  assert.ok(Math.abs(statSync(cacheFile).mtimeMs - before) < 1);
  rmSync(dir, {recursive: true, force: true});
});

test('loadCatalog with force bypasses a fresh cache and falls back to it if the fetch fails', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'catalog-force-'));
  const cacheFile = join(dir, 'catalog.json');
  let calls = 0;
  const first = (async () => {
    calls++;

    return new Response(JSON.stringify(raw));
  }) as unknown as typeof fetch;

  await loadCatalog({fetch: first, cacheFile});
  assert.equal(calls, 1);

  // Without force, the fresh cache is returned without fetching.
  await loadCatalog({fetch: first, cacheFile});
  assert.equal(calls, 1);

  // With force, a fresh fetch runs and updates the cache.
  const updatedRaw = {
    ...raw,
    acme: {
      ...raw.acme,
      models: {
        ...raw.acme.models,
        'm-2': {
          id: 'm-2',
          name: 'M2',
          tool_call: true,
          limit: {context: 2000, output: 200},
        },
      },
    },
  };

  const second = (async () => {
    calls++;

    return new Response(JSON.stringify(updatedRaw));
  }) as unknown as typeof fetch;

  const refreshed = await loadCatalog({fetch: second, cacheFile, force: true});
  assert.equal(calls, 2);
  assert.deepEqual(refreshed.acme?.models.map(m => m.id).sort(), [
    'm-1',
    'm-2',
  ]);

  // If a forced fetch fails, it still falls back to the cached catalog.
  const failing = (async () => {
    throw new Error('offline');
  }) as unknown as typeof fetch;

  const fallback = await loadCatalog({fetch: failing, cacheFile, force: true});
  assert.deepEqual(fallback.acme?.models.map(m => m.id).sort(), ['m-1', 'm-2']);

  rmSync(dir, {recursive: true, force: true});
});

test('keys only travel over https, or plain http to this machine', () => {
  assert.equal(baseURLProblem('https://inference.baseten.co/v1'), null);
  assert.equal(baseURLProblem('http://localhost:1234/v1'), null);
  assert.equal(baseURLProblem('http://127.0.0.1:8080'), null);
  assert.match(baseURLProblem('http://api.example.com/v1')!, /https/);
  assert.match(baseURLProblem('file:///etc/passwd')!, /https/);
  assert.match(baseURLProblem('https://user:pw@example.com')!, /key/);
  assert.match(baseURLProblem('not a url')!, /valid/);
});

test('fast mode from models.dev experimental.modes flows through catalog and providerOptions', () => {
  const snap = snapshotCatalog();
  const fastAnthropic = snap.anthropic?.models.find(m => m.fastMode);
  assert.ok(
    fastAnthropic,
    'bundled snapshot has an Anthropic model with fastMode',
  );

  const anthropicCfg = configFromCatalog(snap, 'anthropic', fastAnthropic.id)!;
  assert.deepEqual(
    resolveModel({...anthropicCfg, fast: true}, {model: 'sk-ant-test'}, {})
      .providerOptions?.anthropic?.speed,
    'fast',
  );

  assert.equal(
    resolveModel({...anthropicCfg, fast: false}, {model: 'sk-ant-test'}, {})
      .providerOptions?.anthropic?.speed,
    undefined,
  );

  const fastOpenai = snap.openai?.models.find(m => m.fastMode);
  assert.ok(fastOpenai, 'bundled snapshot has an OpenAI model with fastMode');
  const openaiCfg = configFromCatalog(snap, 'openai', fastOpenai.id)!;
  assert.equal(
    resolveModel({...openaiCfg, fast: true}, {model: 'sk-openai-test'}, {})
      .providerOptions?.openai?.serviceTier,
    'priority',
  );

  assert.equal(
    resolveModel({...openaiCfg, fast: false}, {model: 'sk-openai-test'}, {})
      .providerOptions?.openai?.serviceTier,
    undefined,
  );
});

test('google and google-vertex models resolve with API keys or Vertex ADC', () => {
  const snap = snapshotCatalog();
  const google = configFromCatalog(snap, 'google', 'gemini-4-hydrogen')!;
  assert.equal(google.adapter, 'google');
  assert.ok(
    snap.google?.models.find(m => m.id === 'gemini-4-hydrogen')?.cost?.input,
  );

  const googleResolved = resolveModel(google, {model: 'AIzaTestKey12345'}, {});
  assert.equal(
    typeof googleResolved.model === 'object' && googleResolved.model.modelId,
    'gemini-4-hydrogen',
  );

  assert.deepEqual(googleResolved.providerOptions, {
    google: {thinkingConfig: {thinkingLevel: 'medium', includeThoughts: true}},
  });

  const vertex = configFromCatalog(snap, 'google-vertex', 'gemini-4-neon')!;
  assert.equal(vertex.adapter, 'google-vertex');
  assert.ok(
    snap['google-vertex']?.models.find(m => m.id === 'gemini-4-neon')?.cost
      ?.input,
  );

  // Vertex ADC: project + location without API key.
  const vertexAdc = resolveModel(
    vertex,
    {project: 'my-gcp-project', location: 'global'},
    {},
  );

  assert.equal(
    typeof vertexAdc.model === 'object' && vertexAdc.model.modelId,
    'gemini-4-neon',
  );

  assert.deepEqual(vertexAdc.providerOptions, {
    google: {thinkingConfig: {thinkingLevel: 'medium', includeThoughts: true}},
  });

  // Vertex Express Mode: API key without project/location.
  const vertexExpress = resolveModel(vertex, {model: 'AQ.Ab8RN6TestKey'}, {});
  assert.equal(
    typeof vertexExpress.model === 'object' && vertexExpress.model.modelId,
    'gemini-4-neon',
  );

  // Missing both API key and project/location fails clearly.
  assert.throws(
    () => resolveModel(vertex, {}, {}),
    /No API key or Google Cloud project\/location for Vertex/,
  );
});
