import assert from 'node:assert/strict';
import {mkdtempSync, rmSync} from 'node:fs';
import {createServer} from 'node:http';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {after, test} from 'node:test';

import {resolveModel, snapshotCatalog} from '@n8n-werk/core';
import {generateText, Output} from 'ai';
import {z} from 'zod';

import type {AppContext} from '../src/app-context.ts';
import {settingsHandlers} from '../src/handlers/settings-handlers.ts';
import {SettingsStore} from '../src/stores/settings-store.ts';
import {testEnv} from './host-env.ts';

const dirs: string[] = [];

after(() => {
  for (const d of dirs) rmSync(d, {recursive: true, force: true});
});

interface ChatReqBody {
  model?: string;
  messages?: unknown[];
  response_format?: {type?: string};
  stream?: boolean;
}

async function startMockOaiServer(opts: {
  modelsStatus?: number;
  models?: Array<{id: string; context_length?: number}>;
}) {
  const requests: Array<{
    method: string;
    url: string;
    auth: string;
    model?: string;
    hasJsonWord?: boolean;
    responseFormat?: unknown;
  }> = [];

  const server = createServer(async (req, res) => {
    const chunks: Buffer[] = [];
    for await (const c of req) chunks.push(c as Buffer);
    const raw = Buffer.concat(chunks).toString('utf8');
    let body: ChatReqBody | null = null;

    try {
      body = raw ? (JSON.parse(raw) as ChatReqBody) : null;
    } catch {}

    const auth = req.headers.authorization ?? '';
    const hasJsonWord = /\bjson\b/i.test(JSON.stringify(body?.messages ?? []));
    requests.push({
      method: req.method ?? '',
      url: req.url ?? '',
      auth,
      model: body?.model,
      hasJsonWord,
      responseFormat: body?.response_format,
    });

    if (auth.includes('bad-key')) {
      res.writeHead(401, {'content-type': 'application/json'});
      res.end(JSON.stringify({error: {message: 'Invalid API key'}}));

      return;
    }

    if (req.method === 'GET' && req.url === '/v1/models') {
      const status = opts.modelsStatus ?? 200;

      if (status !== 200) {
        res.writeHead(status, {'content-type': 'application/json'});
        res.end(JSON.stringify({error: {message: 'Not Found'}}));

        return;
      }

      res.writeHead(200, {'content-type': 'application/json'});
      res.end(
        JSON.stringify({
          object: 'list',
          data: opts.models ?? [
            {id: 'live-model-v2', context_length: 131072},
            {id: 'text-embedding-3-small'},
          ],
        }),
      );

      return;
    }

    if (req.method === 'POST' && req.url === '/v1/chat/completions') {
      if (body?.response_format?.type === 'json_object' && !hasJsonWord) {
        res.writeHead(400, {'content-type': 'application/json'});
        res.end(
          JSON.stringify({
            error: {
              message:
                "Prompt must contain the word 'json' in some form to use 'response_format' of type 'json_object'.",
            },
          }),
        );

        return;
      }

      const content =
        body?.response_format?.type === 'json_object'
          ? JSON.stringify({title: 'Dialect Works'})
          : 'ok';

      res.writeHead(200, {'content-type': 'application/json'});
      res.end(
        JSON.stringify({
          id: 'cmpl-1',
          object: 'chat.completion',
          created: 1,
          model: body?.model ?? 'live-model-v2',
          choices: [
            {
              index: 0,
              message: {role: 'assistant', content},
              finish_reason: 'stop',
            },
          ],
          usage: {prompt_tokens: 5, completion_tokens: 3, total_tokens: 8},
        }),
      );

      return;
    }

    res.writeHead(404);
    res.end();
  });

  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  const address = server.address();
  assert.ok(address && typeof address !== 'string');

  return {
    baseURL: `http://127.0.0.1:${address.port}/v1`,
    requests,
    close: () => new Promise<void>(resolve => server.close(() => resolve())),
  };
}

async function createTestHandlers(opts: {ephemeral?: boolean} = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'werk-oai-disc-'));
  dirs.push(dir);
  const env = {...testEnv(dir), ephemeral: opts.ephemeral ?? true};
  const settings = await SettingsStore.open(env);
  const catalog = snapshotCatalog();
  const ctx = {
    settings,
    catalog,
    env,
    store: {thread: () => undefined, updateThread: () => {}},
    threads: {invalidateAll: () => {}, applyPolicy: () => {}},
    syncFromDisk: async () => {},
    broadcastSession: () => {},
    broadcastSettings: () => {},
    refreshCatalog: async () => {},
  } as unknown as AppContext;

  return {handlers: settingsHandlers(ctx), settings};
}

async function waitForCredentialStatus(
  handlers: ReturnType<typeof settingsHandlers>,
  credentialId: string,
  predicate: (status: string) => boolean,
  timeoutMs = 3000,
) {
  const deadline = Date.now() + timeoutMs;

  while (Date.now() < deadline) {
    const cred = (await handlers.getSettings()).credentials.find(
      c => c.id === credentialId,
    );

    if (cred && predicate(cred.status)) return cred;
    await new Promise(r => setTimeout(r, 20));
  }

  return (await handlers.getSettings()).credentials.find(
    c => c.id === credentialId,
  );
}

test('OpenAI-compatible credential discovers live /models, enables non-catalog slug, and handles strict json_object dialect', async () => {
  const mock = await startMockOaiServer({
    models: [
      {id: 'live-model-v2', context_length: 8192},
      {id: 'text-embedding-3-small'},
    ],
  });

  const {handlers, settings} = await createTestHandlers();

  try {
    const added = await handlers.addCredential({
      name: 'Mock OAI',
      providerId: 'custom',
      adapter: 'openai-compatible',
      baseURL: mock.baseURL,
      apiKey: 'sk-live-ok',
    });

    const cred = added.credentials.find(c => c.name === 'Mock OAI');
    assert.ok(cred);

    const discovered = await handlers.discoverCredentialModels(cred.id);
    assert.equal(discovered.length, 1);
    assert.equal(discovered[0]!.id, 'live-model-v2');
    assert.equal(discovered[0]!.contextWindow, 8192);

    // Settings' model index must include the discovered model scoped by credential ID so custom endpoints never collide.
    const indexed = settings.models.find(
      m => m.id === `custom/${cred.id}/custom/live-model-v2`,
    );

    assert.ok(indexed);
    assert.equal(indexed.contextWindow, 8192);

    // Enabling a live-discovered slug that is NOT in models.dev must preserve its reported contextWindow.
    const withModel = await handlers.addModels([
      {
        kind: 'catalog',
        providerId: 'custom',
        modelId: 'live-model-v2',
        credentialId: cred.id,
      },
    ]);

    const enabled = withModel.models.find(m => m.modelId === 'live-model-v2');
    assert.ok(enabled);
    assert.equal(enabled.contextWindow, 8192);

    // Calling Output.object without the word "json" in the prompt must succeed against a strict server.
    const conn = settings.connection(enabled.id);
    assert.ok(conn);
    const {model} = resolveModel(conn.config, conn.keys, {});

    const res = await generateText({
      model,
      system: 'Return a short title.',
      prompt: 'Fix the login screen',
      output: Output.object({
        name: 'title',
        schema: z.object({title: z.string()}),
      }),
    });

    assert.equal(res.output.title, 'Dialect Works');
    assert.ok(
      mock.requests.some(
        r => r.url === '/v1/chat/completions' && r.hasJsonWord === true,
      ),
    );
  } finally {
    await mock.close();
  }
});

test('OpenAI-compatible discovery rejects 401 and falls back cleanly on 404', async () => {
  const mock404 = await startMockOaiServer({modelsStatus: 404});
  const {handlers} = await createTestHandlers();

  try {
    const added404 = await handlers.addCredential({
      name: 'No Models Endpoint',
      providerId: 'custom',
      adapter: 'openai-compatible',
      baseURL: mock404.baseURL,
      apiKey: 'sk-ok',
    });

    const cred404 = added404.credentials.find(
      c => c.name === 'No Models Endpoint',
    );

    assert.ok(cred404);
    const fallback = await handlers.discoverCredentialModels(cred404.id);
    assert.deepEqual(fallback, []);

    const addedBad = await handlers.addCredential({
      name: 'Bad Key',
      providerId: 'custom',
      adapter: 'openai-compatible',
      baseURL: mock404.baseURL,
      apiKey: 'bad-key',
    });

    const credBad = addedBad.credentials.find(c => c.name === 'Bad Key');
    assert.ok(credBad);
    await assert.rejects(
      async () => handlers.discoverCredentialModels(credBad.id),
      /rejected the API key \(HTTP 401\)/,
    );
  } finally {
    await mock404.close();
  }
});

test('custom OpenAI-compatible credential discovers /models on creation without speculative chat probe, and probes once a model is enabled', async t => {
  const mock = await startMockOaiServer({
    models: [{id: 'qwen-3-coder', context_length: 65536}],
  });

  const {handlers, settings} = await createTestHandlers({ephemeral: false});

  try {
    const added = await handlers.addCredential({
      name: 'Local Server',
      providerId: 'custom',
      adapter: 'openai-compatible',
      baseURL: mock.baseURL,
      apiKey: 'sk-custom-ok',
    });

    const cred = added.credentials.find(c => c.name === 'Local Server');
    assert.ok(cred);
    assert.equal(cred.status, 'checking');

    const settled = await waitForCredentialStatus(
      handlers,
      cred.id,
      s => s !== 'checking',
    );

    assert.ok(settled);
    assert.equal(settled.status, 'connected');
    assert.equal(settled.modelCount, 1);

    // Background check populates discovered models via GET /models without speculatively calling chat/completions.
    const indexed = settings.models.find(
      m => m.id === `custom/${cred.id}/custom/qwen-3-coder`,
    );

    assert.ok(indexed);
    assert.equal(indexed.contextWindow, 65536);
    assert.ok(
      mock.requests.some(r => r.method === 'GET' && r.url === '/v1/models'),
    );

    assert.equal(
      mock.requests.some(r => r.url === '/v1/chat/completions'),
      false,
    );

    // Once a model is enabled, testCredential runs a live chat/completions probe against it.
    await handlers.addModels([
      {
        kind: 'catalog',
        providerId: 'custom',
        modelId: 'qwen-3-coder',
        credentialId: cred.id,
      },
    ]);

    const deadlines: number[] = [];
    const real = AbortSignal.timeout.bind(AbortSignal);
    t.mock.method(AbortSignal, 'timeout', (ms: number) => {
      deadlines.push(ms);

      return real(ms);
    });

    await handlers.testCredential(cred.id);

    const probed = await waitForCredentialStatus(
      handlers,
      cred.id,
      s => s !== 'checking',
    );

    assert.ok(probed);
    assert.equal(probed.status, 'connected');
    assert.ok(
      mock.requests.some(
        r =>
          r.method === 'POST' &&
          r.url === '/v1/chat/completions' &&
          r.model === 'qwen-3-coder',
      ),
    );

    // A custom endpoint on this machine still gets the long wait, not a local provider's 60 s: it may load the model first.
    assert.ok(deadlines.includes(180_000), String(deadlines));
    assert.ok(!deadlines.includes(60_000), String(deadlines));
  } finally {
    await mock.close();
  }
});

test('keyless custom OpenAI-compatible server discovers, probes, and resolves models without an Authorization header', async () => {
  const mock = await startMockOaiServer({
    models: [{id: 'llama-3.3-local', context_length: 32768}],
  });

  const {handlers, settings} = await createTestHandlers({ephemeral: false});

  try {
    const added = await handlers.addCredential({
      name: 'Ollama',
      providerId: 'custom',
      adapter: 'openai-compatible',
      baseURL: mock.baseURL,
    });

    const cred = added.credentials.find(c => c.name === 'Ollama');
    assert.ok(cred);
    assert.equal(cred.hasKey, false);
    assert.equal(cred.status, 'checking');

    const settled = await waitForCredentialStatus(
      handlers,
      cred.id,
      s => s !== 'checking',
    );

    assert.ok(settled);
    assert.equal(settled.status, 'connected');
    assert.equal(settled.modelCount, 1);

    const withModel = await handlers.addModels([
      {
        kind: 'catalog',
        providerId: 'custom',
        modelId: 'llama-3.3-local',
        credentialId: cred.id,
      },
    ]);

    const enabled = withModel.models.find(m => m.modelId === 'llama-3.3-local');
    assert.ok(enabled);
    assert.equal(enabled.keySource, 'credential');

    const conn = settings.connection(enabled.id);
    assert.ok(conn);
    const {model} = resolveModel(conn.config, conn.keys, {});
    const res = await generateText({model, prompt: 'ping'});
    assert.equal(res.text, 'ok');

    // Binding a catalog OpenAI-compatible model (non-'custom' providerId) to the keyless credential must also resolve.
    const catalogOaiProvider = Object.values(snapshotCatalog()).find(
      p => p.adapter === 'openai-compatible' && p.models.length > 0,
    );

    assert.ok(catalogOaiProvider);
    const catalogModelId = catalogOaiProvider.models[0]!.id;

    const withCatalogModel = await handlers.addModels([
      {
        kind: 'catalog',
        providerId: catalogOaiProvider.id,
        modelId: catalogModelId,
        credentialId: cred.id,
      },
    ]);

    const boundCatalog = withCatalogModel.models.find(
      m =>
        m.providerId === catalogOaiProvider.id && m.modelId === catalogModelId,
    );

    assert.ok(boundCatalog);
    assert.equal(boundCatalog.keySource, 'credential');
    const catalogConn = settings.connection(boundCatalog.id);
    assert.ok(catalogConn);
    assert.equal(catalogConn.keys.keyless, true);
    const {model: catalogModel} = resolveModel(
      catalogConn.config,
      catalogConn.keys,
      {},
    );

    const catalogRes = await generateText({
      model: catalogModel,
      prompt: 'ping',
    });

    assert.equal(catalogRes.text, 'ok');

    // Neither /models nor /chat/completions should have received an Authorization header.
    assert.ok(mock.requests.every(r => r.auth === ''));
  } finally {
    await mock.close();
  }
});

test('brand-new custom OpenAI-compatible credential stays untested on /models 404 and fails fast on 401', async () => {
  const mock404 = await startMockOaiServer({modelsStatus: 404});
  const {handlers} = await createTestHandlers({ephemeral: false});

  try {
    const added404 = await handlers.addCredential({
      name: 'No Models List',
      providerId: 'custom',
      adapter: 'openai-compatible',
      baseURL: mock404.baseURL,
    });

    const cred404 = added404.credentials.find(c => c.name === 'No Models List');
    assert.ok(cred404);

    const settled404 = await waitForCredentialStatus(
      handlers,
      cred404.id,
      s => s !== 'checking',
    );

    assert.ok(settled404);
    assert.equal(settled404.status, 'untested');

    const addedBad = await handlers.addCredential({
      name: 'Rejected Key',
      providerId: 'custom',
      adapter: 'openai-compatible',
      baseURL: mock404.baseURL,
      apiKey: 'bad-key',
    });

    const credBad = addedBad.credentials.find(c => c.name === 'Rejected Key');
    assert.ok(credBad);

    const settledBad = await waitForCredentialStatus(
      handlers,
      credBad.id,
      s => s !== 'checking',
    );

    assert.ok(settledBad);
    assert.equal(settledBad.status, 'error');
    assert.match(settledBad.statusMessage ?? '', /rejected the API key/i);
  } finally {
    await mock404.close();
  }
});
