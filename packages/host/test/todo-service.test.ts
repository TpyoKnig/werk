import assert from 'node:assert/strict';
import {describe, it} from 'node:test';

import type {AppContext} from '../src/app-context';
import {memoryStorage} from '../src/data/memory-storage';
import {projectTaskStarter, todoHandlers} from '../src/handlers/todo-handlers';
import {TodoService} from '../src/todos/todo-service';

function githubRow(id: number, repo: string, num: number, title: string) {
  const kind = id < 200 ? 'pull' : 'issues';

  return {
    id,
    number: num,
    title,
    state: 'open',
    html_url: `https://github.com/${repo}/${kind}/${num}`,
    repository_url: `https://api.github.com/repos/${repo}`,
  };
}

// What each GitHub search returns, keyed by the exact query the adapter sends.
const GITHUB_RESULTS: Record<string, unknown[]> = {
  'is:open is:pr review-requested:@me': [
    githubRow(101, 'n8n-io/n8n', 10, 'Review me'),
    githubRow(102, 'n8n-io/n8n-docs', 11, 'Team review'),
  ],
  'is:open is:pr assignee:@me': [githubRow(101, 'n8n-io/n8n', 10, 'Review me')],
  'is:open is:issue assignee:@me': [
    githubRow(201, 'n8n-io/other', 10, 'Assigned issue'),
  ],
};

function checkoutStatus(git: boolean) {
  return {
    git,
    branch: null,
    defaultBranch: null,
    worktrees: {},
    current: {
      dirty: 0,
      ahead: 0,
      behind: 0,
      conflicts: 0,
      missing: false,
      unfinished: false,
    },
  };
}

function makeMockCtx() {
  const storage = memoryStorage();
  const pushes: Array<{name: string; payload: unknown}> = [];
  const queued: Array<{threadId: string; text: string}> = [];
  const threads = new Map<
    string,
    {
      id: string;
      projectId: string;
      title: string;
      worktreeId: string | null;
      workspaceGroupId?: string;
      issue?: unknown;
      placement: 'local' | 'cloud';
      updatedAt: number;
      archivedAt?: number;
      unread?: boolean;
      failed?: boolean;
    }
  >();

  const threadStatuses = new Map<string, 'idle' | 'running' | 'waiting'>();
  const threadEvents = new Map<
    string,
    Array<{type: string; text?: string; requestId?: string}>
  >();

  const mcpCalls: Array<{
    server: string;
    tool: string;
    args: Record<string, unknown>;
  }> = [];

  const projects = [
    {
      id: 'proj-a',
      name: 'Loop Desktop',
      sources: [{path: '/tmp/a', name: 'a'}],
    },
    {id: 'proj-b', name: 'API Server', sources: [{path: '/tmp/b', name: 'b'}]},
  ];

  let nextThreadNum = 1;

  let todosEnabled = true;

  const ctx = {
    storage,
    events: {
      push(name: string, payload: unknown) {
        pushes.push({name, payload});
      },
    },
    mcpService: {
      server(name: string) {
        if (name === 'linear') {
          return {
            name: 'linear',
            state: 'connected',
            signedIn: true,
            tools: [
              {name: 'list_issues'},
              {name: 'save_issue'},
              {name: 'save_comment'},
            ],
          };
        }

        if (name === 'github') {
          return {
            name: 'github',
            state: 'connected',
            signedIn: true,
            tools: [{name: 'search_issues'}, {name: 'search_pull_requests'}],
          };
        }

        return undefined;
      },
      async callToolRaw(
        server: string,
        tool: string,
        args: Record<string, unknown>,
      ) {
        mcpCalls.push({server, tool, args});

        if (server === 'linear' && tool === 'list_issues') {
          return {
            ok: true,
            text: JSON.stringify({
              issues: [
                {
                  id: 'lin-1',
                  identifier: 'ENG-412',
                  title: 'Fix OAuth token refresh',
                  description: 'Tokens expire silently after 24h',
                  url: 'https://linear.app/team/issue/ENG-412',
                  state: {
                    id: 'in-progress',
                    name: 'In Progress',
                    type: 'started',
                  },
                  dueDate: '2026-12-18',
                  updatedAt: '2026-12-13T12:00:00.000Z',
                },
              ],
            }),
          };
        }

        if (
          server === 'linear' &&
          (tool === 'save_issue' || tool === 'save_comment')
        ) {
          return {ok: true, text: '{}'};
        }

        if (server === 'github') {
          const query = String(args.query);
          const items = Object.entries(GITHUB_RESULTS)
            .filter(([q]) => q === query)
            .flatMap(([, rows]) => rows);

          return {
            ok: true,
            text: JSON.stringify({total_count: items.length, items}),
          };
        }

        return {ok: false, text: '', error: 'not connected'};
      },
    },
    store: {
      projects,
      activeProjectId: 'proj-a',
      activeThreadId: null as string | null,
      project(id: string) {
        return projects.find(p => p.id === id);
      },
      thread(id: string) {
        return threads.get(id);
      },
      createThread(
        projectId: string,
        title: string,
        _model?: string,
        worktreeId = null,
        _placement?: string,
        run?: {workspaceGroupId?: string},
      ) {
        const id = `thread-${nextThreadNum++}`;
        const meta = {
          id,
          projectId,
          title,
          worktreeId,
          ...(run?.workspaceGroupId && {
            workspaceGroupId: run.workspaceGroupId,
          }),
          placement: 'local' as const,
          updatedAt: Date.now(),
        };

        threads.set(id, meta);
        threadStatuses.set(id, 'idle');

        return meta;
      },
      updateThread(threadId: string, patch: Record<string, unknown>) {
        Object.assign(threads.get(threadId) ?? {}, patch);
      },
      setThreadProject(threadId: string, projectId: string) {
        const t = threads.get(threadId);
        if (t) t.projectId = projectId;
      },
    },
    threads: {
      status(id: string) {
        return threadStatuses.get(id) ?? 'idle';
      },
      cachedEvents(id: string) {
        return threadEvents.get(id) ?? [];
      },
      lastTurnStatus() {
        return 'ok';
      },
      retarget() {},
      invalidate() {},
    },
    settings: {
      featureFlag(id: string) {
        if (id === 'projects') return true;

        return id === 'todos' ? todosEnabled : false;
      },
      modelFor() {
        return {id: 'test-model'};
      },
      all() {
        return {};
      },
    },
    queue: {
      add(threadId: string, msg: {text: string}) {
        queued.push({threadId, text: msg.text});
      },
    },
    effectivePlacement() {
      return 'local' as const;
    },
    broadcastWorkspace() {},
    broadcastSession() {},
    activate() {},
  } as unknown as AppContext;

  return {
    ctx,
    pushes,
    queued,
    threads,
    threadStatuses,
    threadEvents,
    mcpCalls,
    setTodosEnabled(on: boolean) {
      todosEnabled = on;
    },
  };
}

describe('TodoService', () => {
  it('creates, updates, completes, and deletes local tasks', async () => {
    const {ctx, pushes} = makeMockCtx();
    const svc = new TodoService(ctx);
    await svc.open();

    const created = await svc.create({
      title: 'Draft launch notes',
      plannedFor: 'today',
      projectId: 'proj-a',
    });

    assert.equal(created.source, 'local');
    assert.equal(created.title, 'Draft launch notes');
    assert.equal(created.plannedFor, 'today');
    assert.equal(created.completed, false);

    const updated = await svc.update({
      id: created.id,
      title: 'Finalize launch notes',
      completed: true,
      checklist: [{id: 'c1', text: 'Proofread', done: true}],
    });

    assert.equal(updated.title, 'Finalize launch notes');
    assert.equal(updated.completed, true);
    assert.equal(updated.checklist.length, 1);

    await svc.delete(created.id);
    assert.equal(svc.snapshot().tasks.length, 0);
    assert.ok(pushes.some(p => p.name === 'todosChanged'));
  });

  it('syncs Linear issues, preserves local overlays, and enforces tracker capability rules', async () => {
    const {ctx, mcpCalls} = makeMockCtx();
    const svc = new TodoService(ctx);
    await svc.open();

    const snap = await svc.sync('linear');
    assert.equal(snap.tasks.length, 1);
    const issue = snap.tasks[0]!;
    assert.equal(issue.key, 'ENG-412');
    assert.equal(issue.remoteStatus?.label, 'In Progress');
    assert.equal(issue.capabilities.editableFields.title, false);
    assert.equal(issue.capabilities.canDelete, false);

    // Local overlay: pin to Today + add private checklist
    const pinned = await svc.update({
      id: issue.id,
      plannedFor: 'today',
      checklist: [{id: 's1', text: 'Check token expiry', done: false}],
    });

    assert.equal(pinned.plannedFor, 'today');
    assert.equal(pinned.checklist.length, 1);

    // Re-sync preserves local overlay
    const afterResync = await svc.sync('linear');
    assert.equal(afterResync.tasks[0]?.plannedFor, 'today');
    assert.equal(afterResync.tasks[0]?.checklist.length, 1);

    // Read-only fields and delete are rejected for Linear
    await assert.rejects(
      () => svc.update({id: issue.id, title: 'Hacked title'}),
      /read-only/i,
    );

    await assert.rejects(() => svc.delete(issue.id), /cannot be deleted/i);

    // Workflow status change calls Linear save_issue
    const done = await svc.update({id: issue.id, statusId: 'done'});
    assert.equal(done.completed, true);
    assert.equal(done.remoteStatus?.label, 'Done');
    assert.ok(
      mcpCalls.some(c => c.server === 'linear' && c.tool === 'save_issue'),
    );

    // Explicit comment post calls Linear save_comment
    const commentRes = await svc.postComment(issue.id, 'Fixed in PR #99');
    assert.equal(commentRes.ok, true);
    assert.ok(
      mcpCalls.some(c => c.server === 'linear' && c.tool === 'save_comment'),
    );
  });

  it('syncs GitHub review requests plus assigned PRs and issues, without duplicates', async () => {
    const {ctx, mcpCalls} = makeMockCtx();
    const svc = new TodoService(ctx);
    await svc.open();

    const settle = async () => {
      while (svc.snapshot().syncing) {
        await new Promise(resolve => setImmediate(resolve));
      }
    };

    await svc.updateSource({id: 'github', enabled: true});
    await settle();

    const calls = mcpCalls.filter(c => c.server === 'github');
    assert.deepEqual(
      calls.map(c => [c.tool, c.args.query]),
      [
        ['search_pull_requests', 'is:open is:pr review-requested:@me'],
        ['search_pull_requests', 'is:open is:pr assignee:@me'],
        ['search_issues', 'is:open is:issue assignee:@me'],
      ],
    );

    const keys = svc
      .snapshot()
      .tasks.filter(t => t.source === 'github')
      .map(t => t.key)
      .sort();

    // The PR that's both assigned and waiting on review shows once; same-numbered items in
    // different repos stay apart.
    assert.deepEqual(keys, [
      'n8n-io/n8n#10',
      'n8n-io/n8n-docs#11',
      'n8n-io/other#10',
    ]);

    // "Assigned only" drops the review search.
    mcpCalls.length = 0;
    await svc.updateSource({id: 'github', scope: 'assigned-to-me'});
    await svc.sync('github');
    assert.deepEqual(
      mcpCalls.map(c => c.args.query),
      ['is:open is:pr assignee:@me', 'is:open is:issue assignee:@me'],
    );

    assert.equal(
      svc.snapshot().tasks.filter(t => t.source === 'github').length,
      2,
    );
  });

  it('migrates legacy github:<number> overlays to global ids on sync', async () => {
    const {ctx, threads} = makeMockCtx();

    threads.set('thread-old', {
      id: 'thread-old',
      projectId: 'proj-a',
      title: '#10: Review me',
      worktreeId: null,
      placement: 'local',
      updatedAt: 1,
    });

    await ctx.storage.documents.write(
      'todos.json',
      JSON.stringify({
        version: 1,
        localTasks: [],
        sources: {github: {id: 'github', enabled: true}},
        remoteCache: {
          github: [
            {
              externalId: '10',
              key: '#10',
              url: 'https://github.com/n8n-io/n8n/pull/10',
              title: 'Review me',
              completed: false,
              updatedAt: 1,
            },
            {
              externalId: '11',
              key: '#11',
              url: 'https://github.com/acme/closed-repo/pull/11',
              title: 'Closed elsewhere',
              completed: false,
              updatedAt: 1,
            },
          ],
        },
        overlays: {
          'github:10': {
            dismissed: true,
            linkedThreadId: 'thread-old',
            plannedFor: 'today',
            projectId: 'proj-a',
            checklist: [{id: 'c1', text: 'Check tests', done: true}],
          },
          'github:11': {
            dismissed: true,
            plannedFor: 'tomorrow',
          },
        },
      }),
    );

    const svc = new TodoService(ctx);
    await svc.open();
    await svc.sync('github');

    const tasks = svc.snapshot().tasks.filter(t => t.source === 'github');
    const reviewMe = tasks.find(t => t.id === 'github:101');
    const teamReview = tasks.find(t => t.id === 'github:102');
    const otherTen = tasks.find(t => t.id === 'github:201');

    // Disambiguated by cached URL when two repos share #10.
    assert.ok(reviewMe);
    assert.equal(reviewMe.dismissed, true);
    assert.equal(reviewMe.linkedThreadId, 'thread-old');
    assert.equal(reviewMe.plannedFor, 'today');
    assert.equal(reviewMe.projectId, 'proj-a');
    assert.deepEqual(reviewMe.checklist, [
      {id: 'c1', text: 'Check tests', done: true},
    ]);

    // The other repo's #10 does not inherit n8n-io/n8n#10's overlay.
    assert.ok(otherTen);
    assert.equal(otherTen.dismissed, false);
    assert.equal(otherTen.linkedThreadId, null);
    assert.equal(otherTen.plannedFor, null);

    // URL mismatch for #11 does not attach to n8n-io/n8n-docs#11 even though it is the only #11.
    assert.ok(teamReview);
    assert.equal(teamReview.dismissed, false);
    assert.equal(teamReview.plannedFor, null);

    // Both migrated and unmatched legacy github:<number> keys are removed from persisted state.
    const saved = JSON.parse(
      (await ctx.storage.documents.read('todos.json')) ?? '{}',
    ) as {overlays: Record<string, unknown>};

    assert.equal(saved.overlays['github:10'], undefined);
    assert.equal(saved.overlays['github:11'], undefined);
    assert.ok(saved.overlays['github:101']);
    assert.equal(saved.overlays['github:102'], undefined);

    // A subsequent sync does not re-run migration or attach any overlay to #11.
    await svc.sync('github');
    const teamReviewAfter = svc
      .snapshot()
      .tasks.find(t => t.id === 'github:102');

    assert.equal(teamReviewAfter?.dismissed, false);
    assert.equal(teamReviewAfter?.plannedFor, null);
  });

  it('links a thread started from a Linear issue to it', async () => {
    const {ctx, threads} = makeMockCtx();
    const svc = new TodoService(ctx);
    await svc.open();

    const [issue] = (await svc.sync('linear')).tasks;
    const started = await svc.runInLoop(issue!.id);

    assert.deepEqual(
      (threads.get(started.thread!.id) as {issue?: unknown}).issue,
      {id: 'ENG-412', source: 'start'},
    );
  });

  it('runs a task in Loop, locks inline workspace switching, and supports move/new-thread/unlink', async () => {
    const {ctx, queued, threads, threadStatuses} = makeMockCtx();
    const svc = new TodoService(ctx);
    await svc.open();

    const task = await svc.create({
      title: 'Audit auth middleware',
      projectId: 'proj-a',
    });

    const started = await svc.runInLoop(task.id);
    assert.ok(started.thread);
    assert.equal(started.thread.projectId, 'proj-a');
    assert.equal(queued.length, 1);

    // Inline workspace edit is blocked while thread is attached
    await assert.rejects(
      () => svc.update({id: task.id, projectId: 'proj-b'}),
      /locked/i,
    );

    // Reply enqueues on the linked thread
    await svc.reply(task.id, 'Also check refresh rotation');
    assert.equal(queued.length, 2);

    // Moving while running is blocked
    threadStatuses.set(started.thread.id, 'running');
    await assert.rejects(() => svc.moveThread(task.id, 'proj-b'), /finish/i);

    // Moving while idle with a worktree is blocked
    threadStatuses.set(started.thread.id, 'idle');
    threads.get(started.thread.id)!.worktreeId = 'wt-1';
    await assert.rejects(() => svc.moveThread(task.id, 'proj-b'), /worktree/i);

    // Moving while idle without a worktree succeeds
    threads.get(started.thread.id)!.worktreeId = null;
    const moved = await svc.moveThread(task.id, 'proj-b');
    assert.equal(moved.thread?.projectId, 'proj-b');

    // Unlinking detaches thread and unlocks workspace
    const unlinked = await svc.unlinkThread(task.id);
    assert.equal(unlinked.thread, null);
    const repicked = await svc.update({id: task.id, projectId: 'proj-a'});
    assert.equal(repicked.projectId, 'proj-a');
  });

  it('starts local and synced tasks directly in a named project or Default', async () => {
    const {ctx, queued, threads} = makeMockCtx();
    const todos = new TodoService(ctx);
    await todos.open();
    const local = await todos.create({title: 'Draft notes'});
    await todos.updateSource({id: 'github', enabled: true});

    while (todos.snapshot().syncing) {
      await new Promise(resolve => setImmediate(resolve));
    }

    const synced = todos.snapshot().tasks.find(t => t.source === 'github');
    assert.ok(synced);
    Object.assign(ctx, {todos, bots: {ofProject: () => false}});
    const project = ctx.store.project('proj-a');
    assert.ok(project);
    Object.assign(project, {
      groups: [
        {id: 'g', taskIds: [local.id]},
        {id: 'default', taskIds: [synced.id]},
      ],
    });

    let git = true;
    const start = projectTaskStarter(ctx, {
      status: async (id, placement) => {
        assert.equal(id, 'proj-a');
        assert.equal(placement, 'local');

        return checkoutStatus(git);
      },
      create: () => assert.fail('Unexpected worktree'),
    });

    await assert.rejects(
      async () => start('proj-a', 'g', local.id, null, local.title),
      /requires a worktree/,
    );

    assert.equal(threads.size, 0);
    git = false;
    const id = await start('proj-a', 'g', local.id, null, local.title);
    const other = await start(
      'proj-a',
      'default',
      synced.id,
      null,
      synced.title,
    );

    assert.equal(threads.get(id)?.workspaceGroupId, 'g');
    assert.equal(threads.get(id)?.worktreeId, null);
    assert.equal(threads.get(other)?.workspaceGroupId, undefined);
    assert.equal(threads.get(other)?.worktreeId, null);
    assert.equal(
      todos.snapshot().tasks.find(t => t.id === synced.id)?.linkedThreadId,
      other,
    );

    assert.deepEqual(queued, []);
  });

  it('rechecks a Linear ticket before creating its linked direct thread', async () => {
    const {ctx, queued, threads} = makeMockCtx();
    Object.assign(ctx, {bots: {ofProject: () => false}});
    const issueId = 'ENG-412';
    const project = ctx.store.project('proj-a');
    assert.ok(project);
    Object.assign(project, {
      groups: [{id: 'g', issueIds: [issueId], linearProjectIds: []}],
    });

    assert.ok(ctx.mcpService);
    Object.assign(ctx.mcpService, {
      async callToolRaw() {
        return {
          ok: true,
          text: JSON.stringify({
            id: issueId,
            url: 'https://linear.app/team/issue/ENG-412',
            title: 'Draft notes',
            status: 'Todo',
            statusType: 'unstarted',
            relations: {blockedBy: []},
          }),
        };
      },
    });

    let git = true;
    const start = projectTaskStarter(ctx, {
      status: async (id, placement) => {
        assert.equal(id, 'proj-a');
        assert.equal(placement, 'local');

        return checkoutStatus(git);
      },
      create: () => assert.fail('Unexpected worktree'),
    });

    await assert.rejects(
      async () => start('proj-a', 'g', {issueId}, null, 'Old title'),
      /changed/,
    );

    assert.equal(threads.size, 0);
    await assert.rejects(
      async () => start('proj-a', 'g', {issueId}, null, 'Draft notes'),
      /requires a worktree/,
    );

    assert.equal(threads.size, 0);
    git = false;
    const id = await start('proj-a', 'g', {issueId}, null, 'Draft notes');
    assert.equal(threads.get(id)?.workspaceGroupId, 'g');
    assert.equal(threads.get(id)?.worktreeId, null);
    assert.deepEqual(threads.get(id)?.issue, {
      id: issueId,
      provider: 'linear',
      source: 'user',
    });

    assert.deepEqual(queued, []);
  });

  it('starts a linked task once in the selected group without sending work', async () => {
    const {ctx, queued, threads, mcpCalls} = makeMockCtx();
    const todos = new TodoService(ctx);
    await todos.open();
    const task = await todos.create({title: 'Draft notes', notes: 'Keep me'});
    const other = await todos.create({title: 'Other'});
    const taskIds = [task.id];
    Object.assign(ctx, {todos, bots: {ofProject: () => false}});
    const project = ctx.store.project('proj-a');
    assert.ok(project);
    Object.assign(project, {groups: [{id: 'g', taskIds}]});
    const moves: unknown[] = [];
    Object.assign(ctx.store, {
      moveWorktreesToGroup: (...args: unknown[]) => moves.push(args),
    });

    let creates = 0;
    const start = projectTaskStarter(ctx, {
      status: () => assert.fail('Unexpected status check'),
      async create(projectId, input, activate) {
        creates++;
        assert.equal(projectId, 'proj-a');
        assert.equal(input.branch, 'draft');
        assert.equal(activate, false);

        return {
          worktreeId: 'w',
          warnings: [],
          conflicts: [],
          blocked: null,
          message: 'Created',
        };
      },
    });

    const run = async (title = task.title) =>
      start('proj-a', 'g', task.id, 'draft', title);

    await assert.rejects(run('Outdated'), /changed/);
    await todos.update({id: task.id, completed: true});
    await assert.rejects(run(), /completed/);
    await todos.update({id: task.id, completed: false});
    assert.equal(creates, 0);

    const stale = run();
    taskIds.pop();
    await assert.rejects(stale, /no longer linked.*retained/);
    assert.equal(threads.size, 0);
    await assert.rejects(run(), /no longer linked/);
    taskIds.push(task.id);
    const first = run();
    await assert.rejects(run(), /already starting/);
    const id = await first;
    await assert.rejects(run(), /already has a thread/);
    assert.equal(creates, 2);
    assert.deepEqual(moves, [['proj-a', 'g', ['w']]]);
    assert.equal(threads.get(id)?.worktreeId, 'w');
    const reopened = new TodoService(ctx);
    await reopened.open();
    const tasks = reopened.snapshot().tasks;
    assert.equal(tasks.find(t => t.id === task.id)?.linkedThreadId, id);
    assert.equal(tasks.find(t => t.id === task.id)?.notes, task.notes);
    assert.deepEqual(
      tasks.find(t => t.id === other.id),
      other,
    );

    assert.deepEqual(queued, []);
    assert.deepEqual(mcpCalls, []);
  });

  it('refuses todo handlers when the todos feature flag is off', async () => {
    const {ctx, setTodosEnabled} = makeMockCtx();
    const svc = new TodoService(ctx);
    await svc.open();
    (ctx as unknown as {todos: TodoService}).todos = svc;
    const handlers = todoHandlers(ctx);

    setTodosEnabled(false);
    assert.throws(() => handlers.todosSnapshot(), /Tasks is turned off/);

    setTodosEnabled(true);
    const snap = await handlers.todosSnapshot();
    assert.equal(snap.tasks.length, 0);
  });
});
