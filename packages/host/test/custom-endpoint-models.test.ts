import assert from 'node:assert/strict';
import {mkdtempSync, rmSync} from 'node:fs';
import {createServer, type Server} from 'node:http';
import type {AddressInfo} from 'node:net';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {after, before, mock, test} from 'node:test';

import {listProviders, snapshotCatalog} from '@n8n-werk/core';
import type {AdapterId} from '@n8n-werk/protocol';

import type {AppContext} from '../src/app-context.ts';
import {testEnv} from './host-env.ts';

const catalog = snapshotCatalog();
const KEY = 'sk-proxy-secret-0123456789abcdef';
const dirs: string[] = [];

/**
 * A fake OpenAI-compatible server. The first path segment picks how it behaves: `lists` lists models for the right
 * key, `nolist` answers 404 for the list, `rejects` refuses the key, and `open` needs no key at all.
 */
let server: Server;
let base: string;
const chats: {kind: string; model: string}[] = [];
const requests: string[] = [];

before(async () => {
  server = createServer((req, res) => {
    let body = '';
    req.on('data', chunk => (body += chunk));
    req.on('end', () => {
      requests.push(`${req.method} ${req.url}`);
      const [, kind = '', ...rest] = (req.url ?? '').split('/');
      const path = `/${rest.join('/')}`;
      const keyOk = req.headers.authorization === `Bearer ${KEY}`;
      res.setHeader('content-type', 'application/json');

      if (kind === 'rejects' || (kind === 'lists' && !keyOk)) {
        res.statusCode = 401;
        res.end(JSON.stringify({error: {message: `Invalid key ${KEY}`}}));

        return;
      }

      if (req.method === 'GET' && path === '/v1/models' && kind !== 'nolist') {
        res.end(
          JSON.stringify({
            object: 'list',
            data: [
              {id: 'proxy/local-llama', object: 'model'},
              {id: 'text-embedding-3-small', object: 'model'},
              {id: 'gpt-6.3-astra', object: 'model'},
            ],
          }),
        );

        return;
      }

      if (req.method === 'POST' && path === '/v1/chat/completions') {
        const {model} = JSON.parse(body) as {model: string};
        chats.push({kind, model});
        res.end(
          JSON.stringify({
            id: 'chat-1',
            object: 'chat.completion',
            created: 1,
            model,
            choices: [
              {
                index: 0,
                message: {role: 'assistant', content: 'OK'},
                finish_reason: 'stop',
              },
            ],
            usage: {prompt_tokens: 5, completion_tokens: 1, total_tokens: 6},
          }),
        );

        return;
      }

      res.statusCode = 404;
      res.end(JSON.stringify({error: {message: 'Not found'}}));
    });
  });

  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});

after(() => {
  server.close();
  for (const d of dirs) rmSync(d, {recursive: true, force: true});
});

async function setup(kind: string, adapter: AdapterId = 'openai-compatible') {
  const {SettingsStore} = await import('../src/stores/settings-store.ts');
  const {settingsHandlers} =
    await import('../src/handlers/settings-handlers.ts');

  const dir = mkdtempSync(join(tmpdir(), 'loop-endpoint-test-'));
  dirs.push(dir);
  const settings = await SettingsStore.open(testEnv(dir));
  settings.setCatalog(catalog);
  const credentialId = settings.addCredential(
    {
      name: 'Proxy',
      providerId: 'custom',
      adapter,
      baseURL: `${base}/${kind}/v1`,
      apiKey: KEY,
    },
    listProviders(catalog),
  );

  const ctx = {
    settings,
    catalog,
    env: testEnv(dir),
    refreshCatalog: async () => catalog,
    threads: {invalidateAll: mock.fn()},
    broadcastSettings: mock.fn(),
    broadcastSession: mock.fn(),
    telemetry: {track: mock.fn()},
  } as unknown as AppContext;

  const handler = settingsHandlers(ctx);

  /** Presses Test and waits for its result. */
  const test = async () => {
    handler.testCredential(credentialId);

    for (let i = 0; i < 200; i++) {
      const c = settings
        .toPublic(catalog)
        .credentials.find(c => c.id === credentialId)!;

      if (c.status !== 'checking') return c;
      await new Promise(resolve => setTimeout(resolve, 10));
    }

    throw new Error('The check never finished.');
  };

  const endpointModels = () =>
    settings
      .toPublic(catalog)
      .models.filter(m => m.credentialId === credentialId)
      .map(m => m.modelId)
      .sort();

  return {settings, handler, credentialId, test, endpointModels};
}

test('Test on a new custom endpoint lists its chat models and connects on one of them', async () => {
  const {settings, test: pressTest, endpointModels} = await setup('lists');
  chats.length = 0;

  const result = await pressTest();

  assert.equal(result.status, 'connected');
  assert.deepEqual(endpointModels(), ['gpt-6.3-astra', 'proxy/local-llama']);
  assert.equal(chats.length, 1);
  assert.ok(['gpt-6.3-astra', 'proxy/local-llama'].includes(chats[0]!.model));
  await settings.flush();
});

test('listed models are ready to pick, keyed by their endpoint', async () => {
  const {settings, credentialId, test: pressTest} = await setup('lists');
  await pressTest();

  const llama = settings
    .toPublic(catalog)
    .models.find(m => m.modelId === 'proxy/local-llama')!;

  assert.equal(llama.id, `custom/${credentialId}/proxy/local-llama`);
  assert.equal(llama.keySource, 'credential');
  assert.equal(llama.providerName, 'Proxy');
  assert.equal(
    settings.connection(llama.id)?.config.baseURL,
    `${base}/lists/v1`,
  );

  await settings.flush();
});

test('an endpoint whose model list is 404 says so, and a model added by ID still tests', async () => {
  const {settings, credentialId, test: pressTest} = await setup('nolist');

  const before = await pressTest();
  assert.equal(before.status, 'error');
  assert.equal(
    before.statusMessage,
    "This endpoint doesn't list its models. Add a model by its ID.",
  );

  settings.addModels(
    [
      {
        kind: 'custom',
        name: 'Local',
        modelId: 'local-model',
        credentialId,
        contextWindow: 8000,
        reasoning: [],
      },
    ],
    catalog,
  );

  // Adding the model clears the "add a model" result at once, without pressing Test again.
  assert.equal(
    settings.toPublic(catalog).credentials.find(c => c.id === credentialId)
      ?.status,
    'untested',
  );

  chats.length = 0;
  const after = await pressTest();
  assert.equal(after.status, 'connected');
  assert.deepEqual(chats, [{kind: 'nolist', model: 'local-model'}]);
  await settings.flush();
});

test('an endpoint that rejects the key shows why, without the key', async () => {
  const {settings, test: pressTest, endpointModels} = await setup('rejects');
  const errors = mock.method(console, 'error', () => {});

  try {
    const result = await pressTest();

    assert.equal(result.status, 'error');
    assert.match(result.statusMessage ?? '', /didn't accept this API key/);
    // A model wouldn't fix a rejected key.
    assert.doesNotMatch(result.statusMessage ?? '', /Add a model/);
    assert.ok(!result.statusMessage?.includes(KEY));
    assert.deepEqual(endpointModels(), []);

    for (const call of errors.mock.calls)
      assert.ok(!JSON.stringify(call.arguments).includes(KEY));
  } finally {
    errors.mock.restore();
  }

  await settings.flush();
});

test('an endpoint that needs no key lists its models and connects', async () => {
  const {settings, test: pressTest, endpointModels} = await setup('open');

  const result = await pressTest();

  assert.equal(result.status, 'connected');
  assert.deepEqual(endpointModels(), ['gpt-6.3-astra', 'proxy/local-llama']);
  await settings.flush();
});

test('opening the endpoint lists its models without marking it connected', async () => {
  const {settings, handler, credentialId, endpointModels} =
    await setup('lists');

  const models = await handler.discoverCredentialModels(credentialId);

  assert.deepEqual(models.map(m => m.id).sort(), [
    'gpt-6.3-astra',
    'proxy/local-llama',
  ]);

  assert.deepEqual(endpointModels(), ['gpt-6.3-astra', 'proxy/local-llama']);
  assert.equal(
    settings.toPublic(catalog).credentials.find(c => c.id === credentialId)
      ?.status,
    'untested',
  );

  await settings.flush();
});

test('a model the endpoint stops listing leaves the picker; a new base URL forgets the list', async () => {
  const {
    settings,
    credentialId,
    test: pressTest,
    endpointModels,
  } = await setup('lists');

  await pressTest();
  settings.updateModel(`custom/${credentialId}/gpt-6.3-astra`, {
    contextLimit: 50_000,
  });

  settings.setEndpointModels(
    credentialId,
    [{...catalog.openai!.models[0]!, id: 'proxy/local-llama'}],
    settings.credentialDiscoveryTarget(credentialId)!.fingerprint,
  );

  assert.deepEqual(endpointModels(), ['proxy/local-llama']);

  settings.updateCredential(credentialId, {
    baseURL: `${base}/open/v1`,
    apiKey: KEY,
  });

  assert.equal(
    settings.credentialDiscoveryTarget(credentialId)?.baseURL,
    `${base}/open/v1`,
  );

  // Only the model with saved settings remains, until the new endpoint is asked.
  assert.deepEqual(endpointModels(), ['gpt-6.3-astra']);
  await settings.flush();
});

test('Test on an endpoint that cannot list models asks for a model instead of staying silent', async () => {
  const {settings, test: pressTest} = await setup('lists', 'anthropic');

  const result = await pressTest();

  assert.equal(result.status, 'error');
  assert.equal(
    result.statusMessage,
    'Add a model by its ID to test this connection.',
  );

  await settings.flush();
});

test('a model added by hand that the endpoint also lists is offered once, as added', async () => {
  const {settings, credentialId, test: pressTest} = await setup('lists');
  settings.addModels(
    [
      {
        kind: 'custom',
        name: 'My llama',
        modelId: 'proxy/local-llama',
        credentialId,
        contextWindow: 8000,
        reasoning: [],
      },
    ],
    catalog,
  );

  await pressTest();

  const view = settings.toPublic(catalog);
  const llamas = view.models.filter(m => m.modelId === 'proxy/local-llama');
  assert.deepEqual(
    llamas.map(m => m.name),
    ['My llama'],
  );

  assert.equal(
    view.credentials.find(c => c.id === credentialId)?.modelCount,
    2,
  );

  await settings.flush();
});

test('adding a custom endpoint sends it nothing and leaves it untested until Test', async () => {
  const {settings, handler} = await setup('lists');
  requests.length = 0;

  for (const kind of ['lists', 'nolist']) {
    await handler.addCredential({
      name: `Added ${kind}`,
      providerId: 'custom',
      adapter: 'openai-compatible',
      baseURL: `${base}/${kind}/v1`,
      apiKey: KEY,
    });

    await new Promise(resolve => setTimeout(resolve, 50));
    assert.equal(
      settings
        .toPublic(catalog)
        .credentials.find(c => c.name === `Added ${kind}`)?.status,
      'untested',
    );
  }

  assert.deepEqual(requests, []);
  await settings.flush();
});
