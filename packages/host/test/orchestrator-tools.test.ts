import assert from 'node:assert/strict';
import {test} from 'node:test';

import type {Tool, ToolProvider} from '@n8n-werk/core';

import {ORCHESTRATOR_DENIED, sessionTools} from '../src/composition/tools.ts';
import {offered, orchestratorHost} from './orchestrator-host.ts';

/** What only an Orchestrator is offered: its readers, which stay inside the project. */
const PROJECT_TOOLS = [
  'project_files',
  'project_threads',
  'read_project_thread',
  'remember_in_project',
  'search_workspace_memory',
];

const inCatalog = (p: ToolProvider, namespace: string, tool: string): Tool => {
  const found = p.deferred?.find(ns => ns.name === namespace)?.tools[tool];
  assert.ok(found, `${namespace}.${tool}`);

  return found;
};

async function both(t: Parameters<typeof orchestratorHost>[0]) {
  const fixture = await orchestratorHost(t);
  const {ctx, project, normal, orchestrator} = fixture;
  const sandbox = ctx.runtime(project.id, orchestrator.id).sandbox;

  return {
    ...fixture,
    sandbox,
    thread: await sessionTools(ctx)(project.id, normal.id),
    own: await sessionTools(ctx)(project.id, orchestrator.id, sandbox),
  };
}

test('an Orchestrator is offered what a normal thread is, less the deny list', async t => {
  const {thread, own} = await both(t);
  const mine = new Set(offered(own));
  const theirs = new Set(offered(thread));
  const {tools, namespaces, werk, display} = ORCHESTRATOR_DENIED;
  // The fixture's server named mem stands for the org-memory namespace, which only a Postgres host builds.
  const denied = [
    ...tools,
    ...namespaces,
    ...namespaces.map(ns => `${ns}.query`),
    ...werk.map(tool => `werk.${tool}`),
    ...display.map(tool => `display.${tool}`),
  ];

  // The fixture offers a normal thread everything on the list that this host can: without them the test says little.
  for (const name of [
    'run_script',
    'memory',
    'skill',
    'mem',
    'werk.werk_settings',
    'werk.werk_board',
    'display.show_code_guide',
  ])
    assert.ok(theirs.has(name), name);

  assert.deepEqual(
    [...theirs].filter(name => !mine.has(name)),
    denied.filter(name => theirs.has(name)).sort(),
    'only the deny list is missing',
  );

  assert.deepEqual(
    [...mine].filter(name => !theirs.has(name)),
    PROJECT_TOOLS,
    'only the project readers are added',
  );

  // A tool nobody named here, added to what every thread gets, reaches the Orchestrator.
  assert.ok(mine.has('brand_new_tool'));
  // Nor any of the core file and command tools, which its sandbox would refuse.
  assert.equal(own.omitBuiltins, true);
});

test('an Orchestrator researches, shows and writes to services itself', async t => {
  const {own, sandbox} = await both(t);
  const names = offered(own);

  for (const name of [
    'ask_user',
    'browser.browser_open',
    'browser.browser_read',
    'browser.browser_run',
    'browser.browser_screenshot',
    'display.show_view',
    'display.show_page',
    'list_comments',
    'reply_to_comment',
    'load_skill',
    'spawn_agent',
    'scratchpad',
    'project_brief',
    'tracker.read_issue',
    'tracker.create_issue',
  ])
    assert.ok(names.includes(name), name);

  const titles = own.sections?.map(s => s.title) ?? [];
  for (const title of ['Browser', 'Pages', 'Views', 'Project status'])
    assert.ok(titles.includes(title), title);
  // Nothing in the prompt about what it doesn't have.
  for (const title of ['Script mode', 'Long-term memory', 'Code guides'])
    assert.ok(!titles.includes(title), title);
  assert.doesNotMatch(
    own.sections?.find(s => s.title === "n8n Werk's own setup")?.body ?? '',
    /werk_settings|werk_worktree|werk_bots|werk_workspace/,
  );

  // A service's write is the service's own tool, under the thread's approval policy like any thread's.
  const write = inCatalog(own, 'tracker', 'create_issue');
  assert.ok(!write.policy.readOnly);

  // Its subagents read: there is no checkout for them to work in.
  assert.match(
    own.tools.spawn_agent?.spec.description ?? '',
    /read-only subagent/,
  );

  assert.equal(own.tools.skill, undefined);

  // A page it writes itself is shown; one built in a folder needs a checkout, and says so.
  const page = inCatalog(own, 'display', 'show_page');

  const run = async (tool: Tool, raw: unknown) => {
    const parsed = tool.spec.parse(raw);
    assert.ok(parsed.ok, JSON.stringify(parsed));

    return tool.run(parsed.input, {
      signal: new AbortController().signal,
      callId: 'call-1',
      sandbox,
    } as Parameters<Tool['run']>[1]);
  };

  const inline = await run(page, {
    title: 'Benchmarks',
    html: '<h1>Benchmarks</h1><table><tr><td>p50</td><td>12 ms</td></tr></table>',
  });

  assert.ok(inline.ok, inline.output);
  const built = await run(page, {title: 'Prototype', dir: 'pages/x'});
  assert.ok(!built.ok);
  assert.match(built.output, /no project folder.*Use html/);

  // A code guide reads the checkout, so it isn't offered, named in the catalog or described in the prompt; nor is
  // the board, which reaches threads in any workspace.
  const shown = own.deferred?.find(ns => ns.name === 'display');
  assert.deepEqual(Object.keys(shown?.tools ?? {}).sort(), [
    'show_page',
    'show_view',
  ]);

  const said = [
    ...(own.deferred ?? []).map(ns => ns.summary),
    ...(own.sections ?? []).map(s => s.body ?? ''),
  ].join('\n');

  assert.doesNotMatch(said, /show_code_guide|werk_board/);
});

test('an Orchestrator keeps to its project, its own reminders and no setup', async t => {
  const {own, orchestrator, normal, ctx, project} = await both(t);
  const threads = inCatalog(own, 'werk', 'werk_threads').spec.parse;
  const item = {title: 'Test', branch: 'test', prompt: 'Do it'};
  assert.ok(threads({action: 'plan', items: [item]}).ok);
  assert.ok(threads({action: 'check'}).ok);
  assert.ok(threads({action: 'message', thread: normal.id, message: 'Hi'}).ok);

  const once = {kind: 'once', inMinutes: 30};
  const remind = {action: 'schedule', prompt: 'Check CI', schedule: once};
  assert.ok(threads(remind).ok);
  assert.ok(threads({...remind, thread: orchestrator.id}).ok);
  assert.ok(threads({action: 'schedules'}).ok);
  assert.ok(threads({action: 'unschedule', schedule_id: 'r1'}).ok);
  // Another thread's schedules are not its to set, read or remove.
  assert.ok(!threads({...remind, thread: normal.id}).ok);
  assert.ok(!threads({action: 'schedules', thread: normal.id}).ok);
  assert.ok(
    !threads({action: 'unschedule', schedule_id: 'r1', thread: normal.id}).ok,
  );

  for (const action of ['list', 'update', 'queue_list', 'queue_update'])
    assert.ok(!threads({action, thread: normal.id, archived: true}).ok, action);

  const mcp = inCatalog(own, 'werk', 'werk_mcp').spec.parse;
  const setup = /Only status, sign_in/;

  // The follow actions are in the tool only on a host with MCP events; here its own schema turns them down.
  for (const action of ORCHESTRATOR_DENIED.mcpActions) {
    const allowed = mcp({action, name: 'tracker'});
    assert.ok(allowed.ok || !setup.test(allowed.error), action);
  }

  assert.ok(mcp({action: 'status', name: 'tracker'}).ok);
  assert.ok(mcp({action: 'sign_in', name: 'tracker'}).ok);

  for (const action of [
    'list',
    'search_catalog',
    'add',
    'update',
    'remove',
    'enable',
    'disable',
    'trust',
  ]) {
    const refused = mcp({action, name: 'tracker', url: 'https://x.test/mcp'});
    assert.ok(!refused.ok, action);
    assert.match(refused.error, setup);
  }

  // Looking at a server must not turn into a setup card: trusting a repository's config or re-saving a broken server.
  const mcpTool = inCatalog(own, 'werk', 'werk_mcp');
  const service = ctx.mcpService!;

  const look = async (
    action: string,
    server: Record<string, unknown>,
    untrustedFiles: string[] = [],
  ) => {
    service.server = (() => ({
      name: 'tracker',
      scope: 'global',
      ...server,
    })) as unknown as typeof service.server;

    service.view = (() => ({
      servers: [],
      untrustedFiles,
    })) as unknown as typeof service.view;

    service.missingSecrets = () => [];
    const parsed = mcpTool.spec.parse({action, name: 'tracker'});
    assert.ok(parsed.ok);
    const gate = await mcpTool.policy.approval!(parsed.input, {} as never);
    const result = gate
      ? undefined
      : await mcpTool.run(parsed.input, {} as never);

    return {gate, result};
  };

  const broken = await look('status', {state: 'error', config: {command: 'x'}});
  assert.equal(broken.gate, null);
  assert.ok(!broken.result?.ok);
  assert.match(broken.result?.output ?? '', /needs its setup changed/);

  for (const action of ['status', 'sign_in']) {
    const untrusted = await look(
      action,
      {state: 'untrusted', scope: 'project', config: {url: 'https://x.test'}},
      ['.mcp.json'],
    );

    assert.equal(untrusted.gate, null, action);
    assert.match(untrusted.result?.output ?? '', /needs its setup changed/);
  }

  // Signing in again is not setup: its card is shown.
  const signIn = await look('sign_in', {
    state: 'needs-auth',
    config: {url: 'https://x.test'},
  });

  assert.ok(signIn.gate?.action.kind === 'app');
  assert.ok(signIn.gate.action.proposal.domain === 'mcp');
  assert.equal(signIn.gate.action.proposal.request.type, 'mcp.signIn');

  // Of werk_worktree, only a move between projects: it has no checkout to create or switch to.
  const worktree = inCatalog(own, 'werk', 'werk_worktree').spec.parse;
  assert.ok(
    worktree({action: 'move_to_project', worktree: 'api', to: 'Release'}).ok,
  );

  // A move widens what it may read, so the user is asked even where threads move themselves without asking.
  assert.equal(ctx.settings.autoWorktrees, true);
  const tree = {id: 'api', name: 'api', repos: []};
  ctx.store.project(project.id)!.worktrees = [tree as never];
  const moving = inCatalog(own, 'werk', 'werk_worktree');
  const asked = await moving.policy.approval!(
    {action: 'move_to_project', worktree: 'api', to: 'Release'},
    {} as never,
  );

  assert.equal(asked?.decision, 'ask');
  assert.equal(asked?.needsUser, true);
  assert.equal(asked?.noRemember, true);

  for (const action of ['show', 'create', 'switch']) {
    const refused = worktree({action, branch: 'x', to: 'main'});
    assert.ok(!refused.ok, action);
    assert.match(refused.error, /Only move_to_project/);
  }

  // The host's own namespaces stay the host's: a server named werk or mem is not offered, at the start or live.
  const werk = own.deferred?.filter(ns => ns.name === 'werk') ?? [];
  assert.equal(werk.length, 1);
  assert.ok(werk[0]?.tools.werk_threads);
  assert.deepEqual(
    own.liveDeferred?.().map(ns => ns.name),
    ['tracker'],
  );
});
