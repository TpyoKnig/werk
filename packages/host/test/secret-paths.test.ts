import assert from 'node:assert/strict';
import {mkdirSync, mkdtempSync, realpathSync, rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {type TestContext, test} from 'node:test';

import {listProviders, snapshotCatalog} from '@n8n-werk/core';
import {localSandboxes} from '@n8n-werk/sandbox';

import {createHost} from '../src/create-host.ts';
import {secretPaths} from '../src/secret-paths.ts';
import {testEnv} from './host-env.ts';

const HOME_VARS = ['N8N_WERK_HOME', 'N8N_LOOP_HOME', 'ROKURA_HOME'] as const;

/** Clears the variables that move the user-wide folder, then sets `vars`, until the test ends. */
function homeVars(t: TestContext, vars: Record<string, string> = {}) {
  const saved = HOME_VARS.map(name => [name, process.env[name]] as const);

  for (const name of HOME_VARS) delete process.env[name];
  Object.assign(process.env, vars);
  t.after(() => {
    for (const [name, value] of saved)
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
  });
}

test('secret paths name the secret files of every data folder and the user-wide folders, and nothing else', t => {
  homeVars(t);

  const data = '/app/n8n Werk';
  const paths = secretPaths({
    dataDir: data,
    homeDir: '/home/u',
    legacyDataDirs: ['/app/n8n Loop'],
  });

  for (const dir of [data, '/app/n8n Loop']) {
    for (const entry of [
      'auth.json',
      'mod-secrets.json',
      'mcp/servers.json',
      'account-session.json',
      'cli-session.json',
      'database',
      'database.sqlite',
    ])
      assert.ok(paths.includes(join(dir, entry)), join(dir, entry));
  }

  for (const dir of [
    '/home/u/.n8n-werk',
    '/home/u/.n8n-loop',
    '/home/u/.rokura',
  ]) {
    assert.ok(paths.includes(join(dir, 'mcp-auth.json')));
    assert.ok(paths.includes(join(dir, 'mcp.json')));
    assert.ok(paths.includes(join(dir, 'trusted-mcp.json')));
  }

  // What threads work in stays reachable.
  for (const open of ['worktrees', 'skills', 'threads', 'bots'])
    assert.ok(!paths.some(p => p.startsWith(join(data, open))), open);
});

test('a moved user-wide folder has its secrets hidden too', t => {
  homeVars(t, {N8N_WERK_HOME: '/custom/werk'});
  const paths = secretPaths({dataDir: '/d', homeDir: '/home/u'});

  assert.ok(paths.includes('/custom/werk/mcp-auth.json'));
});

test("a local thread's sandbox keeps the host's secrets hidden", async t => {
  homeVars(t);
  const dir = realpathSync(mkdtempSync(join(tmpdir(), 'loop-secrets-')));
  const repo = join(dir, 'repo');
  mkdirSync(repo);
  const requests: {hidden?: readonly string[]}[] = [];
  const local = localSandboxes('none');
  const host = await createHost({
    env: {
      ...testEnv(join(dir, 'data')),
      sandboxes: req => (requests.push(req), local(req)),
    },
  });

  try {
    await host.handlers.createProject({
      name: 'repo',
      sources: [{kind: 'folder', path: repo}],
    });

    const catalog = snapshotCatalog();
    const settings = host.context.settings;
    const credentialId = settings.addCredential(
      {
        name: 'Anthropic',
        providerId: 'anthropic',
        adapter: 'anthropic',
        apiKey: 'key',
      },
      listProviders(catalog),
    );

    settings.addModels(
      [
        {
          kind: 'catalog',
          providerId: 'anthropic',
          modelId: 'claude-sonnet-5-5',
          credentialId,
        },
      ],
      catalog,
    );

    const projectId = host.context.store.activeProjectId!;
    const {sandbox} = host.context.runtime(projectId, null);

    assert.ok(
      requests.at(-1)?.hidden?.includes(join(dir, 'data', 'auth.json')),
    );

    assert.throws(
      () => sandbox.resolve(join(dir, 'data', 'auth.json')),
      /n8n Werk's own secrets/,
    );
  } finally {
    await host.dispose();
    rmSync(dir, {recursive: true, force: true});
  }
});
