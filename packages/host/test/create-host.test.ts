import assert from 'node:assert/strict';
import {createHash} from 'node:crypto';
import {chmodSync, mkdirSync, mkdtempSync, writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {test} from 'node:test';

import {
  bootHost,
  connectInMemory,
  createHost,
  HOST_FLAG_DEFAULTS,
} from '../src/index.ts';
import {testEnv} from './host-env.ts';

test('bootHost serves the portable contract through the memory transport, with no Electron', async () => {
  const dataDir = mkdtempSync(join(tmpdir(), 'loop-create-host-'));
  const project = join(dataDir, 'project');
  mkdirSync(project);

  const host = await bootHost({
    env: testEnv(dataDir),
    loadCatalog: false,
    storage: 'files',
  });

  const client = connectInMemory(
    host.dispatcher(() => ({}) as never),
    host.events,
    {remote: true},
  );

  const settings = await client.invoke('getSettings');
  assert.ok(settings);

  await client.invoke('createProject', {
    name: 'demo',
    sources: [{kind: 'folder', path: project}],
  });

  const workspace = await client.invoke('getWorkspace');
  assert.ok(workspace.projects.some(p => p.name === 'demo'));

  client.close();
  await host.dispose(100);
});

test('bootHost starts on the host flag defaults, which the shell can override', async () => {
  const dataDir = mkdtempSync(join(tmpdir(), 'loop-boot-host-flags-'));
  const host = await bootHost({
    env: {...testEnv(dataDir), featureFlags: {board: true}},
    loadCatalog: false,
  });

  for (const [id, on] of Object.entries(HOST_FLAG_DEFAULTS))
    assert.equal(
      host.context.settings.featureFlag(id as keyof typeof HOST_FLAG_DEFAULTS),
      id === 'board' ? true : on,
    );

  assert.equal(host.context.settings.featureFlag('scriptMode'), true);
  await host.context.settings.update({featureFlags: {scriptMode: false}});
  assert.equal(host.context.settings.featureFlag('scriptMode'), false);

  await host.dispose(100);
});

test('disposing the host cancels its pending MCP startup timer', async t => {
  const schedule = t.mock.method(globalThis, 'setTimeout');
  const cancel = t.mock.method(globalThis, 'clearTimeout');
  const dataDir = mkdtempSync(join(tmpdir(), 'loop-boot-host-mcp-'));
  const host = await bootHost({
    env: testEnv(dataDir),
    loadCatalog: false,
    startMcpAfterMs: 60_123,
  });

  const timer = schedule.mock.calls.find(
    call => call.arguments[1] === 60_123,
  )?.result;

  assert.ok(timer);
  t.after(() => clearTimeout(timer));
  await host.dispose(100);
  assert.ok(cancel.mock.calls.some(call => call.arguments[0] === timer));
});

test('createHost dispose always closes storage even when MCP teardown hangs', async () => {
  const dataDir = mkdtempSync(join(tmpdir(), 'loop-create-host-dispose-'));
  let storageClosed = false;

  const host = await createHost({
    env: testEnv(dataDir),
    loadCatalog: false,
    storage: {
      close: async () => {
        storageClosed = true;
      },
    },
  });

  // Simulate a hung MCP server close that never resolves.
  host.context.mcp.close = () => new Promise<void>(() => {});

  const started = Date.now();
  await host.dispose(50);
  const elapsed = Date.now() - started;

  assert.equal(storageClosed, true);
  assert.ok(elapsed < 1_500, `dispose took too long: ${elapsed}ms`);
});

test('createHost refreshes the model catalog periodically in the background and clears the timer on dispose', async t => {
  let fetches = 0;
  const origFetch = globalThis.fetch;
  globalThis.fetch = (async (input: string | URL | Request) => {
    if (String(input) === 'https://models.dev/api.json') {
      fetches++;

      return new Response(
        JSON.stringify({
          anthropic: {
            id: 'anthropic',
            name: 'Anthropic',
            npm: '@ai-sdk/anthropic',
            env: ['ANTHROPIC_API_KEY'],
            models: {
              [`claude-test-${fetches}`]: {
                id: `claude-test-${fetches}`,
                name: `Claude Test ${fetches}`,
                tool_call: true,
                limit: {context: 200_000, output: 8_192},
              },
            },
          },
        }),
        {status: 200, headers: {'content-type': 'application/json'}},
      );
    }

    return new Response('not found', {status: 404});
  }) as typeof fetch;

  t.after(() => {
    globalThis.fetch = origFetch;
  });

  const schedule = t.mock.method(globalThis, 'setInterval');
  const cancel = t.mock.method(globalThis, 'clearInterval');
  const dataDir = mkdtempSync(join(tmpdir(), 'loop-catalog-refresh-'));

  const host = await createHost({
    env: testEnv(dataDir),
    loadCatalog: 'background',
    catalogRefreshIntervalMs: 123_456,
  });

  const call = schedule.mock.calls.find(c => c.arguments[1] === 123_456);
  assert.ok(call, 'expected background catalog refresh interval');
  const timer = call.result;
  t.after(() => clearInterval(timer));

  // Wait for the initial boot refresh to settle.
  await host.context.refreshCatalog();
  assert.equal(fetches, 1);
  assert.ok(
    host.context.catalog.anthropic?.models.some(m => m.id === 'claude-test-1'),
  );

  // Trigger the periodic tick and verify it bypasses the fresh cache and broadcasts updated settings.
  let settingsPushes = 0;
  const off = host.events.subscribe(name => {
    if (name === 'settingsChanged') settingsPushes++;
  });

  t.after(off);

  const tick = call.arguments[0] as () => void;
  tick();

  // Wait for the forced refresh triggered by the tick.
  for (let i = 0; i < 50 && fetches < 2; i++) {
    await new Promise(resolve => setTimeout(resolve, 10));
  }

  await host.context.refreshCatalog();

  assert.equal(fetches, 2);
  assert.ok(
    host.context.catalog.anthropic?.models.some(m => m.id === 'claude-test-2'),
  );

  assert.ok(settingsPushes >= 1, 'expected settingsChanged broadcast');

  await host.dispose(100);
  assert.ok(cancel.mock.calls.some(c => c.arguments[0] === timer));
});

test("coming back to the app after the refresh interval finds new models, a subscription's included", async t => {
  let released = ['gpt-5.4'];
  let downloads = 0;
  let offline = false;

  t.mock.method(globalThis, 'fetch', async (input: string | URL | Request) => {
    const url = input instanceof Request ? input.url : String(input);

    if (url === 'https://models.dev/api.json') {
      downloads++;
      if (offline) throw new Error('offline');

      return Response.json({
        openai: {
          id: 'openai',
          name: 'OpenAI',
          npm: '@ai-sdk/openai',
          env: ['OPENAI_API_KEY'],
          models: Object.fromEntries(
            released.map(id => [
              id,
              {
                id,
                name: id,
                tool_call: true,
                limit: {context: 400_000, output: 8_192},
              },
            ]),
          ),
        },
      });
    }

    if (url === 'https://api.openai.com/v1/models')
      return Response.json({data: released.map(id => ({id}))});

    return new Response('not found', {status: 404});
  });

  const host = await createHost({
    env: testEnv(mkdtempSync(join(tmpdir(), 'loop-models-return-'))),
    loadCatalog: 'background',
  });

  t.after(async () => host.dispose(100));
  const {context} = host;
  const {settings} = context;

  const until = async (done: () => boolean) => {
    for (let i = 0; i < 200 && !done(); i++)
      await new Promise(resolve => setTimeout(resolve, 10));
    assert.ok(done());
    // Lets the refresh that got here finish.
    await new Promise(resolve => setTimeout(resolve, 50));
  };

  await until(() => Boolean(context.catalog.openai?.models.length === 1));
  const id = settings.saveSubscriptionCredential({
    providerId: 'openai',
    authKind: 'chatgpt-subscription',
    accountEmail: 'a@example.com',
    secretJson: JSON.stringify({
      type: 'chatgpt_oauth',
      access: 'access',
      refresh: 'refresh',
      expires: Date.now() + 7 * 24 * 60 * 60 * 1000,
      accountId: 'acc',
      clientId: 'client',
      idToken: 'id',
      email: 'a@example.com',
    }),
  });

  await host.handlers.discoverCredentialModels(id);
  assert.deepEqual(settings.subscriptionModelIds(id), ['gpt-5.4']);

  released = ['gpt-5.4', 'gpt-6-codex'];
  const realNow = Date.now;
  let ahead = 0;
  t.mock.method(Date, 'now', () => realNow() + ahead);
  const before = downloads;

  ahead = 5 * 60 * 60 * 1000;
  context.windowFocus(true);
  await new Promise(resolve => setTimeout(resolve, 50));
  assert.equal(downloads, before);

  ahead = 6.5 * 60 * 60 * 1000;
  offline = true;
  context.windowFocus(true);
  await until(() => downloads === before + 1);
  context.windowFocus(true);
  await new Promise(resolve => setTimeout(resolve, 50));
  assert.equal(
    downloads,
    before + 1,
    'a failed refresh is not retried at once',
  );

  offline = false;
  ahead += 6 * 60 * 1000;
  context.resume();
  await until(() => settings.subscriptionModelIds(id)?.length === 2);
  // Not counted exactly: the cache file has the real time, so it looks old to the clock set ahead here.
  assert.ok(downloads > before + 1);
  assert.ok(settings.models.some(m => m.modelId === 'gpt-6-codex'));
});

test("launching finds a Claude subscription's new models, even when the cached catalog is fresh", async t => {
  const dir = mkdtempSync(join(tmpdir(), 'loop-claude-launch-'));
  const offered = join(dir, 'offered.json');
  const cli = join(dir, 'fake-claude.mjs');
  writeFileSync(offered, JSON.stringify([{value: 'claude-opus-5-5'}]));
  writeFileSync(
    cli,
    `#!${process.execPath}
import {readFileSync} from 'node:fs';
const args = process.argv.slice(2);
if (args.includes('--version')) {
  console.log('99.0.0 (Claude Code)');
} else if (args[0] === 'auth') {
  console.log(JSON.stringify({
    loggedIn: true,
    authMethod: 'claude.ai',
    email: 'a@example.com',
    subscriptionType: 'max',
  }));
} else {
  process.stdin.once('data', () => {
    const models = JSON.parse(readFileSync(${JSON.stringify(offered)}, 'utf8'));
    console.log(JSON.stringify({type: 'control_response', response: {response: {models}}}));
  });
}
`,
  );

  chmodSync(cli, 0o755);

  const previousCli = process.env.WERK_CLAUDE_PATH;
  process.env.WERK_CLAUDE_PATH = cli;
  t.after(() => {
    if (previousCli === undefined) delete process.env.WERK_CLAUDE_PATH;
    else process.env.WERK_CLAUDE_PATH = previousCli;
  });

  let downloads = 0;
  t.mock.method(globalThis, 'fetch', async (input: string | URL | Request) => {
    const url = input instanceof Request ? input.url : String(input);
    if (url !== 'https://models.dev/api.json')
      return new Response('not found', {status: 404});
    downloads++;

    return Response.json({
      anthropic: {
        id: 'anthropic',
        name: 'Anthropic',
        npm: '@ai-sdk/anthropic',
        env: ['ANTHROPIC_API_KEY'],
        models: Object.fromEntries(
          ['claude-opus-5-5', 'claude-opus-5-6'].map(id => [
            id,
            {
              id,
              name: id,
              tool_call: true,
              limit: {context: 1_000_000, output: 8_192},
            },
          ]),
        ),
      },
    });
  });

  const launch = async () =>
    createHost({env: testEnv(join(dir, 'data')), loadCatalog: 'background'});

  const first = await launch();
  await first.context.refreshCatalog();
  const id = first.context.settings.saveSubscriptionCredential({
    providerId: 'anthropic',
    authKind: 'claude-subscription',
    accountEmail: 'a@example.com',
    accountPlan: 'max',
    secretJson: JSON.stringify({
      type: 'claude_cli',
      accountId: createHash('sha256')
        .update('a@example.com')
        .digest('hex')
        .slice(0, 32),
      email: 'a@example.com',
      plan: 'max',
    }),
  });

  await first.handlers.discoverCredentialModels(id);
  assert.deepEqual(first.context.settings.subscriptionModelIds(id), [
    'claude-opus-5-5',
  ]);

  await first.dispose(500);

  writeFileSync(
    offered,
    JSON.stringify([{value: 'claude-opus-5-5'}, {value: 'claude-opus-5-6'}]),
  );

  const before = downloads;
  const second = await launch();
  t.after(async () => second.dispose(100));
  const {settings} = second.context;

  for (
    let i = 0;
    i < 500 && settings.subscriptionModelIds(id)?.length !== 2;
    i++
  )
    await new Promise(resolve => setTimeout(resolve, 10));

  assert.ok(
    settings.models.some(m => m.id === 'claude-subscription/claude-opus-5-6'),
  );

  assert.equal(downloads, before, 'the cached catalog was still fresh');
});
