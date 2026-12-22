import assert from 'node:assert/strict';
import {afterEach, describe, it} from 'node:test';

import {
  BIFROST_PROVIDER_ID,
  bifrostAdapterForModel,
  bifrostEndpointForAdapter,
  bifrostModelLookup,
  configFromBifrostModel,
  discoverBifrostModels,
  listProviders,
  normalizeBifrostGatewayURL,
  resolveModel,
  snapshotCatalog,
} from '../../src/index.js';

const originalFetch = globalThis.fetch;

afterEach(() => {
  globalThis.fetch = originalFetch;
});

describe('Bifrost gateway helpers', () => {
  it('normalizes gateway URLs by stripping trailing slashes and API suffixes', () => {
    assert.equal(
      normalizeBifrostGatewayURL('https://bifrost.example.com/'),
      'https://bifrost.example.com',
    );

    assert.equal(
      normalizeBifrostGatewayURL('https://bifrost.example.com/openai/v1/'),
      'https://bifrost.example.com',
    );

    assert.equal(
      normalizeBifrostGatewayURL('https://bifrost.example.com/anthropic/v1'),
      'https://bifrost.example.com',
    );

    assert.equal(
      normalizeBifrostGatewayURL('https://bifrost.example.com/anthropic'),
      'https://bifrost.example.com',
    );

    assert.equal(
      normalizeBifrostGatewayURL('https://bifrost.example.com/genai/v1beta/'),
      'https://bifrost.example.com',
    );

    assert.equal(
      normalizeBifrostGatewayURL('https://bifrost.example.com/genai'),
      'https://bifrost.example.com',
    );

    assert.equal(
      normalizeBifrostGatewayURL('https://bifrost.example.com/v1'),
      'https://bifrost.example.com',
    );
  });

  it('routes Claude to Anthropic, GPT/o-series to OpenAI, Gemini to Google, and others to OpenAI-compatible', () => {
    assert.equal(
      bifrostAdapterForModel('anthropic/claude-sonnet-4-6'),
      'anthropic',
    );

    assert.equal(bifrostAdapterForModel('claude-opus-4-6'), 'anthropic');
    assert.equal(bifrostAdapterForModel('openai/gpt-5.4'), 'openai');
    assert.equal(bifrostAdapterForModel('o3-mini'), 'openai');
    assert.equal(bifrostAdapterForModel('gemini/gemini-2.5-pro'), 'google');
    assert.equal(bifrostAdapterForModel('google/gemini-2.5-pro'), 'google');
    assert.equal(bifrostAdapterForModel('vertex/gemini-4-neon'), 'google');
    assert.equal(bifrostAdapterForModel('gemini-4-neon'), 'google');
    assert.equal(
      bifrostAdapterForModel('openrouter/google/gemini-2.5-pro'),
      'google',
    );

    assert.equal(
      bifrostAdapterForModel('openrouter/~google/gemini-neon-latest'),
      'google',
    );

    assert.equal(
      bifrostAdapterForModel('openrouter/google/gemma-4-31b-it'),
      'openai-compatible',
    );

    assert.equal(
      bifrostAdapterForModel('vertex/claude-opus-5-5'),
      'openai-compatible',
    );
  });

  it('computes the adapter-specific Bifrost endpoint URL', () => {
    assert.equal(
      bifrostEndpointForAdapter('https://bifrost.example.com', 'anthropic'),
      'https://bifrost.example.com/anthropic/v1',
    );

    assert.equal(
      bifrostEndpointForAdapter(
        'https://bifrost.example.com/openai/v1',
        'openai',
      ),
      'https://bifrost.example.com/openai/v1',
    );

    assert.equal(
      bifrostEndpointForAdapter('https://bifrost.example.com/', 'google'),
      'https://bifrost.example.com/genai/v1beta',
    );

    assert.equal(
      bifrostEndpointForAdapter(
        'https://bifrost.example.com/',
        'openai-compatible',
      ),
      'https://bifrost.example.com/openai/v1',
    );
  });

  it('resolves Bifrost Gemini models with the google adapter, thinkingConfig, and models/ path prefix', () => {
    const base = configFromBifrostModel(
      'vertex/gemini-4-neon',
      snapshotCatalog(),
    );

    assert.equal(base.adapter, 'google');

    // Also upgrades previously saved configs that stored openai-compatible.
    const resolved = resolveModel(
      {
        ...base,
        adapter: 'openai-compatible',
        effort: 'xhigh',
        baseURL: 'https://bifrost.example.com',
      },
      {model: 'sk-bf-test-key'},
    );

    assert.deepEqual(resolved.providerOptions, {
      google: {
        thinkingConfig: {thinkingLevel: 'xhigh', includeThoughts: true},
      },
    });

    assert.ok(typeof resolved.model !== 'string');
    assert.equal(resolved.model.modelId, 'models/vertex/gemini-4-neon');
  });

  it('includes Bifrost in the pinned provider list', () => {
    const providers = listProviders(snapshotCatalog());
    const bifrost = providers.find(p => p.id === BIFROST_PROVIDER_ID);

    assert.ok(bifrost);
    assert.equal(bifrost.name, 'Bifrost');
    assert.equal(bifrost.adapter, 'openai-compatible');
    assert.equal(bifrost.baseURL, undefined);
  });

  it('builds a ModelConfig from a Bifrost model ID enriched from catalog metadata', () => {
    const catalog = snapshotCatalog();
    const claude = configFromBifrostModel(
      'anthropic/claude-sonnet-4-6',
      catalog,
    );

    assert.equal(claude.id, 'bifrost/anthropic/claude-sonnet-4-6');
    assert.equal(claude.providerId, BIFROST_PROVIDER_ID);
    assert.equal(claude.adapter, 'anthropic');
    assert.equal(claude.modelId, 'anthropic/claude-sonnet-4-6');
    assert.ok(claude.contextWindow >= 200_000);

    const unknown = configFromBifrostModel('custom-lab/my-model-1', catalog);
    assert.equal(unknown.adapter, 'openai-compatible');
    assert.equal(unknown.contextWindow, 200_000);
  });

  it("gives a route variant the base model's metadata, without its prices", () => {
    const catalog = snapshotCatalog();
    const base = configFromBifrostModel(
      'openrouter/anthropic/claude-opus-5.5',
      catalog,
    );

    const batch = configFromBifrostModel(
      'openrouter/anthropic/claude-opus-5.5:batch',
      catalog,
    );

    assert.equal(batch.name, `${base.name} (batch)`);
    assert.equal(batch.contextWindow, base.contextWindow);
    assert.deepEqual(batch.reasoning, base.reasoning);
    assert.equal(
      bifrostModelLookup(catalog, 'openrouter/anthropic/claude-opus-5.5:batch')
        .model?.cost,
      undefined,
    );
  });

  it('takes fast mode for a Vertex route from the google-vertex catalog entry', () => {
    const catalog = structuredClone(snapshotCatalog());
    const direct = catalog.anthropic!.models.find(
      m => m.id === 'claude-opus-5-5',
    )!;

    const vertex = catalog['google-vertex']!.models.find(
      m => m.id === 'claude-opus-5-5@default',
    )!;

    delete direct.fastMode;
    vertex.fastMode = {body: {speed: 'fast'}};

    assert.deepEqual(
      configFromBifrostModel('vertex/claude-opus-5-5', catalog).fastMode,
      {body: {speed: 'fast'}},
    );

    assert.equal(
      configFromBifrostModel('anthropic/claude-opus-5-5', catalog).fastMode,
      undefined,
    );
  });

  it('uses offline OpenRouter metadata and keeps the dotted Claude ID on the wire', () => {
    const catalog = snapshotCatalog();
    const id = 'openrouter/anthropic/claude-opus-5.5';
    const config = configFromBifrostModel(id, catalog);
    const {model, lab} = bifrostModelLookup(catalog, id);

    assert.ok(model);
    assert.equal(model.providerId, 'openrouter');
    assert.equal(model.id, 'anthropic/claude-opus-5.5');
    assert.equal(lab, 'anthropic');
    assert.equal(model.cost?.input, 4);
    assert.equal(model.cost?.output, 20);
    assert.equal(config.contextWindow, 1_000_000);
    assert.equal(config.effort, 'medium');

    // Lab attribution is preserved for other OpenRouter-routed and tilde-prefixed models offline.
    assert.equal(
      bifrostModelLookup(catalog, 'openrouter/openai/gpt-5.4').lab,
      'openai',
    );

    assert.equal(
      bifrostModelLookup(catalog, 'openrouter/~anthropic/claude-opus-latest')
        .lab,
      'anthropic',
    );

    assert.equal(
      bifrostModelLookup(catalog, 'openrouter/google/gemini-4-neon').lab,
      'google',
    );

    const resolved = resolveModel(config, {
      model: 'sk-bf-test-key',
      baseURL: 'https://bifrost.example.com',
    });

    assert.deepEqual(resolved.providerOptions, {
      openaiCompatible: {reasoningEffort: 'medium'},
    });

    assert.ok(typeof resolved.model !== 'string');
    assert.equal(resolved.model.modelId, id);
  });

  it('discovers allowed models from /openai/v1/models and filters non-chat models and batch routes', async () => {
    let seenUrl = '';
    let seenHeaders: Record<string, string> = {};

    globalThis.fetch = (async (
      input: string | URL | Request,
      init?: RequestInit,
    ) => {
      seenUrl = String(input);
      seenHeaders = (init?.headers as Record<string, string>) ?? {};

      return new Response(
        JSON.stringify({
          data: [
            {id: 'anthropic/claude-sonnet-4-6'},
            {id: 'openai/gpt-5.4'},
            {id: 'openai/text-embedding-3-large'},
            {id: 'openai/whisper-1'},
            {id: 'openrouter/anthropic/claude-opus-5.5:batch'},
            {id: 'anthropic/claude-sonnet-4-6'},
          ],
        }),
        {status: 200, headers: {'content-type': 'application/json'}},
      );
    }) as typeof fetch;

    const models = await discoverBifrostModels(
      'https://bifrost.example.com/',
      'sk-bf-test-key',
      snapshotCatalog(),
    );

    assert.equal(seenUrl, 'https://bifrost.example.com/openai/v1/models');
    assert.equal(seenHeaders.Authorization, 'Bearer sk-bf-test-key');
    assert.equal(seenHeaders['x-bf-vk'], 'sk-bf-test-key');

    assert.deepEqual(models.map(m => m.id).sort(), [
      'anthropic/claude-sonnet-4-6',
      'openai/gpt-5.4',
    ]);

    assert.equal(
      models.find(m => m.id === 'anthropic/claude-sonnet-4-6')?.lab,
      'anthropic',
    );

    assert.equal(models.find(m => m.id === 'openai/gpt-5.4')?.lab, 'openai');
  });
});
