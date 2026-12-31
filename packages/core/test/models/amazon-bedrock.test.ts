import assert from 'node:assert/strict';
import test from 'node:test';

import {APICallError, generateText, type LanguageModel} from 'ai';

import {
  configFromCatalog,
  DEFAULT_MODELS,
  DEFAULT_SMALL_MODELS,
  findApiKey,
  listProviders,
  modelHarnessFor,
  snapshotCatalog,
} from '../../src/index.ts';
import {resolveModel} from '../../src/intelligence/models/resolve-model.ts';
import {testModelConnection} from '../../src/intelligence/models/test-connection.ts';

const catalog = snapshotCatalog();

test('amazon-bedrock is in the catalog snapshot with default models', () => {
  const providers = listProviders(catalog);
  const bedrock = providers.find(p => p.id === 'amazon-bedrock');

  assert.ok(bedrock);
  assert.equal(bedrock.adapter, 'amazon-bedrock');
  assert.ok((catalog['amazon-bedrock']?.models.length ?? 0) > 0);

  const def = configFromCatalog(
    catalog,
    'amazon-bedrock',
    DEFAULT_MODELS['amazon-bedrock']!,
  );

  const small = configFromCatalog(
    catalog,
    'amazon-bedrock',
    DEFAULT_SMALL_MODELS['amazon-bedrock']!,
  );

  assert.ok(def);
  assert.ok(small);
  assert.equal(def.adapter, 'amazon-bedrock');
  assert.equal(small.adapter, 'amazon-bedrock');
});

test('findApiKey resolves Bedrock credentials from keys.bedrock and env without leaking partial AWS keys', () => {
  const cfg = {
    providerId: 'amazon-bedrock',
    adapter: 'amazon-bedrock' as const,
    envKey: 'AWS_ACCESS_KEY_ID',
  };

  assert.deepEqual(
    findApiKey(cfg, {
      bedrock: {kind: 'profile', region: 'eu-west-1', profile: 'prod'},
    }),
    {
      bedrock: {kind: 'profile', region: 'eu-west-1', profile: 'prod'},
      source: 'model',
    },
  );

  assert.deepEqual(
    findApiKey(
      cfg,
      {},
      {AWS_BEARER_TOKEN_BEDROCK: 'ABSK_test_token', AWS_REGION: 'us-west-2'},
    ),
    {
      bedrock: {
        kind: 'api-key',
        apiKey: 'ABSK_test_token',
        region: 'us-west-2',
      },
      source: 'env',
    },
  );

  assert.deepEqual(
    findApiKey(
      cfg,
      {},
      {
        AWS_ACCESS_KEY_ID: 'AKIA1234567890ABCDEF',
        AWS_SECRET_ACCESS_KEY: 'secret-value',
        AWS_SESSION_TOKEN: 'sts-token',
        AWS_DEFAULT_REGION: 'ap-northeast-1',
      },
    ),
    {
      bedrock: {
        kind: 'iam',
        accessKeyId: 'AKIA1234567890ABCDEF',
        secretAccessKey: 'secret-value',
        sessionToken: 'sts-token',
        region: 'ap-northeast-1',
      },
      source: 'env',
    },
  );

  // AWS_ACCESS_KEY_ID alone without AWS_SECRET_ACCESS_KEY must not be treated as an API key.
  assert.equal(
    findApiKey(cfg, {}, {AWS_ACCESS_KEY_ID: 'AKIA1234567890ABCDEF'}),
    undefined,
  );
});

test('resolveModel constructs callable Bedrock models for all three auth modes', () => {
  const config = configFromCatalog(
    catalog,
    'amazon-bedrock',
    DEFAULT_MODELS['amazon-bedrock']!,
  )!;

  assert.throws(
    () => resolveModel(config, {}, {}),
    /No API key or AWS credentials for Amazon Bedrock/,
  );

  const apiKeyModel = resolveModel(
    config,
    {bedrock: {kind: 'api-key', apiKey: 'ABSK_test', region: 'us-east-1'}},
    {},
  );

  assert.equal(apiKeyModel.label, `Amazon Bedrock: ${config.name}`);

  const iamModel = resolveModel(
    config,
    {
      bedrock: {
        kind: 'iam',
        accessKeyId: 'AKIA1234567890ABCDEF',
        secretAccessKey: 'secret-value',
        region: 'us-west-2',
      },
    },
    {},
  );

  assert.ok(iamModel.model);

  const profileModel = resolveModel(
    config,
    {bedrock: {kind: 'profile', region: 'eu-central-1', profile: 'dev'}},
    {},
  );

  assert.ok(profileModel.model);
});

test('amazonBedrock harness maps reasoning, caps images, and gates cachePoint to Claude & Nova', () => {
  const claudeConfig = configFromCatalog(
    catalog,
    'amazon-bedrock',
    DEFAULT_MODELS['amazon-bedrock']!,
  )!;

  const claudeHarness = modelHarnessFor(claudeConfig);

  const opts = claudeHarness.providerOptions(
    {...claudeConfig, effort: 'high'},
    {oneShot: false, direct: true},
  );

  assert.deepEqual(opts.bedrock, {
    reasoningConfig: {type: 'adaptive', maxReasoningEffort: 'high'},
  });

  // Nova 2 Lite uses enabled (not Anthropic's adaptive thinking) with maxReasoningEffort.
  const novaConfig = {
    ...claudeConfig,
    id: 'amazon-bedrock/amazon.nova-2-lite-v1:0',
    modelId: 'amazon.nova-2-lite-v1:0',
    reasoning: {via: 'effort' as const, levels: ['low', 'medium', 'high']},
    effort: 'high',
  };

  const novaHarness = modelHarnessFor(novaConfig);
  const novaOpts = novaHarness.providerOptions(novaConfig, {
    oneShot: false,
    direct: true,
  });

  assert.deepEqual(novaOpts.bedrock, {
    reasoningConfig: {type: 'enabled', maxReasoningEffort: 'high'},
  });

  const disabledOpts = claudeHarness.providerOptions(
    {
      ...claudeConfig,
      reasoning: {via: 'toggle', levels: ['off', 'on']},
      effort: 'off',
    },
    {oneShot: false, direct: true},
  );

  assert.deepEqual(disabledOpts.bedrock, {
    reasoningConfig: {type: 'disabled'},
  });

  const budgetOpts = claudeHarness.providerOptions(
    {
      ...claudeConfig,
      reasoning: {
        via: 'budget',
        levels: ['low', 'high'],
        budgets: [1024, 8192],
      },
      effort: 'high',
    },
    {oneShot: false, direct: true},
  );

  assert.deepEqual(budgetOpts.bedrock, {
    reasoningConfig: {type: 'enabled', budgetTokens: 8192},
  });

  assert.deepEqual(
    claudeHarness.imageLimits({images: 100, bytes: 50 * 1024 * 1024}),
    {images: 20, bytes: 22 * 1024 * 1024},
  );

  const sysMsg = claudeHarness.systemMessage(
    {
      role: 'system',
      content: 'You are helpful.',
    },
    {oneShot: false, sessionId: 'test', cacheKey: 'test', step: 1},
  );

  assert.deepEqual(sysMsg.providerOptions?.bedrock, {
    cachePoint: {type: 'default'},
  });

  // Non-Claude/non-Nova Bedrock model should not get cachePoint blocks.
  const llamaHarness = modelHarnessFor({
    adapter: 'amazon-bedrock',
    providerId: 'amazon-bedrock',
    modelId: 'meta.llama3-70b-instruct-v1:0',
  });

  const llamaSys = llamaHarness.systemMessage(
    {
      role: 'system',
      content: 'You are helpful.',
    },
    {oneShot: false, sessionId: 'test', cacheKey: 'test', step: 1},
  );

  assert.equal(llamaSys.providerOptions?.bedrock, undefined);
});

test('testModelConnection maps AWS credential provider failures and redacts AWS keys', async () => {
  const credFailModel = {
    specificationVersion: 'v3',
    provider: 'amazon-bedrock',
    modelId: 'global.anthropic.claude-sonnet-5-6',
    supportedUrls: {},
    doGenerate: async () => {
      throw new Error(
        'AWS credential provider failed: Could not load credentials from any providers',
      );
    },
    doStream: async () => {
      throw new Error('not used');
    },
  } as unknown as LanguageModel;

  await assert.rejects(
    () => testModelConnection({model: credFailModel}),
    /Could not load AWS credentials/,
  );

  const keyEchoModel = {
    specificationVersion: 'v3',
    provider: 'amazon-bedrock',
    modelId: 'global.anthropic.claude-sonnet-5-6',
    supportedUrls: {},
    doGenerate: async () => {
      throw new APICallError({
        message: 'Invalid token',
        url: 'https://bedrock-runtime.us-east-1.amazonaws.com',
        requestBodyValues: {},
        statusCode: 403,
        responseBody: JSON.stringify({
          message: 'Access denied for key AKIA1234567890ABCDEF',
        }),
      });
    },
    doStream: async () => {
      throw new Error('not used');
    },
  } as unknown as LanguageModel;

  await assert.rejects(
    () => testModelConnection({model: keyEchoModel}),
    (err: Error) => {
      assert.ok(!err.message.includes('AKIA1234567890ABCDEF'));
      assert.ok(err.message.includes('[key]'));

      return true;
    },
  );
});

test('wire-level: Bedrock IAM signs with SigV4 even when AWS_BEARER_TOKEN_BEDROCK is in process.env', async () => {
  const config = configFromCatalog(
    catalog,
    'amazon-bedrock',
    DEFAULT_MODELS['amazon-bedrock']!,
  )!;

  const captured: Array<{url: string; headers: Headers; body: string}> = [];
  const origFetch = globalThis.fetch;
  const origBearer = process.env.AWS_BEARER_TOKEN_BEDROCK;
  process.env.AWS_BEARER_TOKEN_BEDROCK = 'ABSK_env_token_should_be_ignored';

  globalThis.fetch = (async (
    input: string | URL | Request,
    init?: RequestInit,
  ) => {
    const url =
      typeof input === 'string'
        ? input
        : input instanceof URL
          ? input.toString()
          : input.url;

    const headers = new Headers(init?.headers);
    const body = typeof init?.body === 'string' ? init.body : '';
    captured.push({url, headers, body});

    return new Response(
      JSON.stringify({
        output: {message: {role: 'assistant', content: [{text: 'OK'}]}},
        stopReason: 'end_turn',
        usage: {inputTokens: 10, outputTokens: 2, totalTokens: 12},
      }),
      {status: 200, headers: {'content-type': 'application/json'}},
    );
  }) as typeof fetch;

  try {
    const iamResolved = resolveModel(
      config,
      {
        bedrock: {
          kind: 'iam',
          accessKeyId: 'AKIA1234567890ABCDEF',
          secretAccessKey: 'super-secret-key-for-sigv4',
          sessionToken: 'sts-session-token-123',
          region: 'eu-west-1',
        },
      },
      {},
    );

    const res = await generateText({
      model: iamResolved.model,
      providerOptions: iamResolved.providerOptions,
      prompt: 'Hi',
      maxRetries: 0,
    });

    assert.equal(res.text, 'OK');
    assert.equal(captured.length, 1);
    assert.ok(
      captured[0]!.url.startsWith(
        'https://bedrock-runtime.eu-west-1.amazonaws.com/',
      ),
    );

    const authHeader = captured[0]!.headers.get('authorization') ?? '';
    assert.ok(
      authHeader.startsWith('AWS4-HMAC-SHA256 '),
      `expected SigV4, got: ${authHeader}`,
    );

    assert.equal(
      captured[0]!.headers.get('x-amz-security-token'),
      'sts-session-token-123',
    );

    // Now test Bedrock API key sends Bearer auth
    const keyResolved = resolveModel(
      config,
      {
        bedrock: {
          kind: 'api-key',
          apiKey: 'ABSK_explicit_bearer_token',
          region: 'us-west-2',
        },
      },
      {},
    );

    await generateText({
      model: keyResolved.model,
      prompt: 'Hi',
      maxRetries: 0,
    });

    assert.equal(captured.length, 2);
    assert.ok(
      captured[1]!.url.startsWith(
        'https://bedrock-runtime.us-west-2.amazonaws.com/',
      ),
    );

    assert.equal(
      captured[1]!.headers.get('authorization'),
      'Bearer ABSK_explicit_bearer_token',
    );
  } finally {
    globalThis.fetch = origFetch;
    if (origBearer === undefined) delete process.env.AWS_BEARER_TOKEN_BEDROCK;
    else process.env.AWS_BEARER_TOKEN_BEDROCK = origBearer;
  }
});
