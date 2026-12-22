import assert from 'node:assert/strict';
import {mkdtempSync, rmSync, writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import path from 'node:path';
import {test} from 'node:test';

import {McpService} from '@n8n-werk/mcp';

import type {AppContext} from '../src/app-context.ts';
import {orchestratorMcpTools} from '../src/issues/orchestrator-mcp.ts';

test('orchestrators get only permitted MCP reads, revoked on server or group removal', async t => {
  const dir = mkdtempSync(path.join(tmpdir(), 'orchestrator-mcp-'));
  const globalFile = path.join(dir, 'mcp.json');
  const fixture = {
    command: process.execPath,
    args: [
      path.resolve(import.meta.dirname, '../../mcp/test/fixture-server.mjs'),
    ],
  };

  writeFileSync(
    globalFile,
    JSON.stringify({mcpServers: {one: fixture, two: fixture}}),
  );

  const mcp = new McpService({globalFile, connectBudgetMs: 10000});
  t.after(async () => {
    await mcp.close();
    rmSync(dir, {recursive: true, force: true});
  });

  const thread = {
    projectId: 'p',
    orchestratorGroupId: 'g',
    mcpServers: ['one'],
  };

  const project = {id: 'p', sources: [], groups: [{id: 'g'}]};
  const ctx = {
    mcp,
    bots: {ofProject: () => undefined, ofThread: () => undefined},
    settings: {featureFlag: () => true},
    store: {thread: () => thread, project: () => project},
  } as unknown as AppContext;

  const provider = await orchestratorMcpTools(ctx, 'parent');
  assert.deepEqual(provider.tools, {});
  assert.equal(provider.liveDeferred, undefined);
  assert.deepEqual(
    provider.deferred?.map(ns => [ns.name, ...Object.keys(ns.tools)]),
    [['one', 'echo']],
  );

  const echo = provider.deferred?.[0]?.tools.echo;
  assert.ok(echo);
  const run = async () =>
    echo.run({text: 'test'}, {
      signal: new AbortController().signal,
    } as Parameters<typeof echo.run>[1]);

  assert.equal((await run()).ok, true);
  thread.mcpServers = [];
  await assert.rejects(run, /no longer available/);
  thread.mcpServers = ['one'];
  project.groups = [];
  await assert.rejects(run, /no longer available/);
});
