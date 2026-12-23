import assert from 'node:assert/strict';
import {test} from 'node:test';

import type {Tool, ToolProvider} from '@n8n-werk/core';

import {ORCHESTRATOR_DENIED, sessionTools} from '../src/composition/tools.ts';
import {threadMemoryScopes} from '../src/memory/long-term-memory.ts';
import {offered, orchestratorHost} from './orchestrator-host.ts';

/** What only an Orchestrator is offered: saving what the user decides straight to its project's memory. */
const PROJECT_TOOLS = ['remember_in_project'];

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
  const {tools, werk} = ORCHESTRATOR_DENIED;
  // The fixture's server named mem took a host namespace's name: the host's own mem is built on a Postgres host only.
  const denied = [
    ...tools,
    'mem',
    'mem.query',
    ...werk.map(tool => `werk.${tool}`),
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
    'only its own memory tool is added',
  );

  // A tool nobody named here, added to what every thread gets, reaches the Orchestrator.
  assert.ok(mine.has('brand_new_tool'));
  // What a thread reads with, it reads with: files and commands, memory, and a code guide of the checkout.
  for (const name of ['run_script', 'memory', 'display.show_code_guide'])
    assert.ok(mine.has(name), name);
});

test('an Orchestrator saves to its own project with the normal memory tool', async t => {
  const {own, ctx, project, orchestrator} = await both(t);
  assert.ok(own.tools.memory);
  // Its named project is its group scope, though it works in no worktree of it.
  assert.deepEqual(
    threadMemoryScopes(ctx.store, project.id, orchestrator.id, true).group,
    {kind: 'group', projectId: project.id, groupId: 'release'},
  );

  const titles = own.sections?.map(s => s.title) ?? [];
  assert.ok(titles.includes('Long-term memory'));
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
  assert.doesNotMatch(
    own.sections?.find(s => s.title === "n8n Werk's own setup")?.body ?? '',
    /werk_settings|werk_worktree|werk_bots|werk_workspace/,
  );

  // A service's write is the service's own tool, under the thread's approval policy like any thread's.
  const write = inCatalog(own, 'tracker', 'create_issue');
  assert.ok(!write.policy.readOnly);

  // Its subagents read, whatever the setting: nothing of its changes a checkout.
  assert.match(
    own.tools.spawn_agent?.spec.description ?? '',
    /read-only subagent/,
  );

  assert.equal(own.tools.skill, undefined);

  // A page it writes itself is shown; one built in a folder needs a checkout it can write, and says so.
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

  // The board reaches threads in any workspace, so it is neither offered nor described in the prompt.
  const said = [
    ...(own.deferred ?? []).map(ns => ns.summary),
    ...(own.sections ?? []).map(s => s.body ?? ''),
  ].join('\n');

  assert.doesNotMatch(said, /werk_board/);
});

test("an Orchestrator reads threads anywhere, changes only its project's, and sets nothing up", async t => {
  const {own, orchestrator, normal, ctx, project} = await both(t);
  const threads = inCatalog(own, 'werk', 'werk_threads').spec.parse;
  const item = {title: 'Test', branch: 'test', prompt: 'Do it'};
  assert.ok(threads({action: 'plan', items: [item]}).ok);
  assert.ok(threads({action: 'check'}).ok);

  // `normal` is in the workspace but in no project; `member` is in the Orchestrator's.
  const member = ctx.store.createThread(
    project.id,
    'Member',
    undefined,
    undefined,
    'local',
    {workspaceGroupId: 'release'},
  );

  const once = {kind: 'once', inMinutes: 30};
  const remind = {action: 'schedule', prompt: 'Check CI', schedule: once};
  const writes = [
    {action: 'message', message: 'Hi'},
    {action: 'update', archived: true},
    {action: 'queue_update', message_id: 'm1', message: 'Hi'},
    {action: 'queue_remove', message_id: 'm1'},
    remind,
    {action: 'unschedule', schedule_id: 'r1'},
  ];

  for (const write of writes) {
    assert.ok(threads({...write, thread: member.id}).ok, write.action);
    const outside = threads({...write, thread: normal.id});
    assert.ok(!outside.ok, write.action);
    assert.match(outside.error, /not in this project/);
  }

  // On its own conversation they work as for any thread.
  assert.ok(threads(remind).ok);
  assert.ok(threads({...remind, thread: orchestrator.id}).ok);
  assert.ok(threads({action: 'unschedule', schedule_id: 'r1'}).ok);
  assert.ok(threads({action: 'update', title: 'Release week'}).ok);

  // Reading is not walled: any thread in the workspace.
  for (const action of ['list', 'schedules', 'queue_list', 'check'])
    assert.ok(threads({action, thread: normal.id}).ok, action);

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

  // Of werk_worktree, looking and a move between projects: it has no checkout to create or switch to.
  const moving = inCatalog(own, 'werk', 'werk_worktree');
  const worktree = moving.spec.parse;
  const move = {action: 'move_to_project', worktree: 'api', to: 'Release'};
  assert.ok(worktree(move).ok);
  assert.ok(worktree({action: 'show'}).ok);

  for (const action of ['create', 'switch']) {
    const refused = worktree({action, branch: 'x', to: 'main'});
    assert.ok(!refused.ok, action);
    assert.match(refused.error, /has none.*start a child thread/);
  }

  const tree = {id: 'api', name: 'api', repos: []};
  ctx.store.project(project.id)!.worktrees = [tree as never];
  const shown = await moving.run({action: 'show'}, {} as never);
  assert.match(shown.output, /Release \(id release\)/);
  assert.match(shown.output, /- api \(id api, .*\) in No project/);

  // A move is approved as any thread's is: without a card where the user allows worktree moves, else on one that
  // the thread's policy and saved rules can answer.
  assert.equal(ctx.settings.autoWorktrees, true);
  const allowed = await moving.policy.approval!(move, {} as never);
  assert.equal(allowed?.decision, 'allow');
  await ctx.settings.update({autoWorktrees: false});
  const asked = await moving.policy.approval!(move, {} as never);
  assert.equal(asked?.decision, 'ask');
  assert.ok(!asked?.needsUser);
  assert.ok(!asked?.noRemember);

  // The host's own namespaces stay the host's: a server named werk or mem is not offered, at the start or live.
  const werk = own.deferred?.filter(ns => ns.name === 'werk') ?? [];
  assert.equal(werk.length, 1);
  assert.ok(werk[0]?.tools.werk_threads);
  assert.deepEqual(
    own.liveDeferred?.().map(ns => ns.name),
    ['tracker'],
  );
});
