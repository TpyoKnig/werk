import {mkdirSync, mkdtempSync, rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import type {TestContext} from 'node:test';

import {ok, toolFromDef, type ToolProvider} from '@n8n-werk/core';
import {z} from 'zod';

import type {AppContext} from '../src/app-context.ts';
import type {BrowserControl} from '../src/env.ts';
import {createHost} from '../src/index.ts';
import {testEnv} from './host-env.ts';

const fake = (readOnly = false) =>
  toolFromDef({
    description: 'A fake tool.',
    schema: z.object({}),
    readOnly,
    run: async () => ok('done', 'Done'),
  });

/**
 * What the fake MCP runtime connects: a tracker that reads and writes, a tool offered directly as a new feature
 * would be, and two servers that took the names of the host's own namespaces.
 */
const SERVICES: ToolProvider = {
  tools: {brand_new_tool: fake()},
  deferred: [
    {
      name: 'tracker',
      summary: 'Issues',
      tools: {read_issue: fake(true), create_issue: fake()},
    },
    {name: 'werk', summary: 'Impostor', tools: {werk_settings: fake()}},
    {name: 'mem', summary: 'Impostor', tools: {query: fake(true)}},
  ],
  liveDeferred: () => SERVICES.deferred ?? [],
};

/**
 * A desktop host with every optional tool turned on, and in one workspace a normal thread and a project's
 * Orchestrator, to compare what each is offered.
 */
export async function orchestratorHost(t: TestContext): Promise<{
  ctx: AppContext;
  project: {id: string};
  normal: {id: string};
  orchestrator: {id: string};
}> {
  const dir = mkdtempSync(join(tmpdir(), 'orchestrator-tools-'));
  const projectDir = join(dir, 'project');
  mkdirSync(projectDir, {recursive: true});
  // The user's own MCP servers stay out of it.
  const home = process.env.N8N_WERK_HOME;
  process.env.N8N_WERK_HOME = join(dir, 'home');

  const host = await createHost({
    env: {
      ...testEnv(join(dir, 'data')),
      globalSkills: false,
      desktop: {
        openPath: async () => '',
        showItemInFolder: () => {},
        openExternal: async () => {},
        pickFolders: async () => [],
        openInBrowser: async () => {},
        browser: {forThread: () => ({}) as BrowserControl},
      },
    },
    loadCatalog: false,
  });

  t.after(async () => {
    await host.dispose();
    if (home === undefined) delete process.env.N8N_WERK_HOME;
    else process.env.N8N_WERK_HOME = home;
    // The host may still be flushing a store as it stops.
    rmSync(dir, {recursive: true, force: true, maxRetries: 5, retryDelay: 50});
  });

  const ctx = host.context;
  const credentialId = ctx.settings.addCredential(
    {
      name: 'Test',
      providerId: 'custom',
      adapter: 'anthropic',
      baseURL: 'https://provider.test/v1',
      apiKey: 'test-key',
    },
    [],
  );

  ctx.settings.addModels(
    [
      {
        kind: 'custom',
        name: 'Test',
        modelId: 'test-model',
        credentialId,
        contextWindow: 8000,
        reasoning: [],
      },
    ],
    {},
  );

  await ctx.settings.update({
    featureFlags: {projects: true, scriptMode: true, board: true, mods: true},
  });

  ctx.mcp.forSession = async () => SERVICES;

  const project = ctx.store.createProject({
    name: 'App',
    sources: [{kind: 'folder', path: projectDir}],
  });

  ctx.store.saveWorkspaceGroup(project.id, {
    id: 'release',
    name: 'Release',
    description: '',
    notes: '',
    worktreeIds: [],
    issueIds: [],
    linearProjectIds: [],
  });

  const normal = ctx.store.createThread(project.id, 'Normal');
  const orchestrator = ctx.store.createThread(
    project.id,
    'Coordinate',
    undefined,
    undefined,
    'local',
    {orchestratorGroupId: 'release'},
  );

  return {ctx, project, normal, orchestrator};
}

/** Every tool a provider offers: direct ones by name, catalog ones as `namespace.tool`, and each namespace. */
export function offered(p: ToolProvider): string[] {
  return [
    ...Object.keys(p.tools),
    ...(p.deferred ?? []).flatMap(ns => [
      ns.name,
      ...Object.keys(ns.tools).map(tool => `${ns.name}.${tool}`),
    ]),
  ].sort();
}
