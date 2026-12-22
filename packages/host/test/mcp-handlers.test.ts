import assert from 'node:assert/strict';
import {test} from 'node:test';

import type {McpProject, McpView} from '@n8n-werk/mcp';
import type {McpRequest} from '@n8n-werk/protocol';

import type {AppContext} from '../src/app-context';
import {mcpHandlers} from '../src/handlers/mcp-handlers';

function setup() {
  const project: McpProject = {
    id: 'p1',
    worktreeId: 'w1',
    dirs: ['/worktrees/one'],
  };

  const calls: Array<{req: McpRequest; project?: McpProject}> = [];
  const views: (McpProject | undefined)[] = [];
  let invalidations = 0;
  const view = {projectId: project.id} as McpView;
  const ctx = {
    projectAt: (projectId: string, worktreeId?: string) =>
      projectId === project.id && worktreeId === project.worktreeId
        ? project
        : undefined,
    threads: {invalidateAll: () => void invalidations++},
    telemetry: {track: () => {}},
    mcpService: {
      catalog: () => ({entries: []}),
      handle: async (req: McpRequest, scoped?: McpProject) => {
        calls.push({req, ...(scoped && {project: scoped})});
      },
      signIn: async () => {},
      view: (scoped?: McpProject) => {
        views.push(scoped);

        return view;
      },
    },
  };

  return {
    project,
    calls,
    views,
    view,
    invalidations: () => invalidations,
    handlers: mcpHandlers(ctx as unknown as AppContext),
  };
}

test('MCP handlers resolve the exact worktree and invalidate sessions after trust', async () => {
  const {project, calls, view, invalidations, handlers} = setup();
  const req: McpRequest = {
    type: 'mcp.trust',
    projectId: project.id,
    worktreeId: project.worktreeId,
    files: [{file: '/worktrees/one/.mcp.json', hash: 'a'.repeat(64)}],
  };

  assert.equal(await handlers.mcp(req), view);
  assert.deepEqual(calls, [{req, project}]);
  assert.equal(invalidations(), 1);
});

test('MCP handlers scope draft folders without launching into a saved checkout', async () => {
  const {calls, views, handlers} = setup();
  const req: McpRequest = {
    type: 'mcp.list',
    projectId: 'draft',
    projectDirs: ['/new-workspace'],
  };

  await handlers.mcp(req);

  const draft = {
    id: 'draft',
    dirs: ['/new-workspace'],
    preview: true,
  };

  assert.deepEqual(calls, [{req, project: draft}]);
  assert.deepEqual(views, [draft]);

  await assert.rejects(
    async () => handlers.mcp({...req, worktreeId: 'w1'}),
    /Draft folders/,
  );
});

test('MCP handlers reject a project checkout that does not exist', async () => {
  const {calls, handlers} = setup();

  await assert.rejects(
    async () => handlers.mcp({type: 'mcp.list', projectId: 'missing'}),
    /Project not found/,
  );

  assert.deepEqual(calls, []);
});

test('MCP handlers reject a stale worktree even when projectAt falls back to the main checkout', async () => {
  const main: McpProject = {id: 'p1', dirs: ['/main']};
  const calls: Array<{req: McpRequest; project?: McpProject}> = [];
  const ctx = {
    projectAt: (projectId: string) =>
      projectId === main.id ? main : undefined,
    threads: {invalidateAll: () => {}},
    telemetry: {track: () => {}},
    mcpService: {
      catalog: () => ({entries: []}),
      handle: async (req: McpRequest, scoped?: McpProject) => {
        calls.push({req, ...(scoped && {project: scoped})});
      },
      signIn: async () => {},
      view: () => ({projectId: main.id}) as McpView,
    },
  };

  const handlers = mcpHandlers(ctx as unknown as AppContext);

  await assert.rejects(
    async () =>
      handlers.mcp({
        type: 'mcp.list',
        projectId: main.id,
        worktreeId: 'stale-worktree',
      }),
    /Project not found/,
  );

  assert.deepEqual(calls, []);
});
