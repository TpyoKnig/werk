import assert from 'node:assert/strict';
import {test} from 'node:test';

import {
  type ThreadStarterHost,
  threadAppTool,
} from '../../src/control/capabilities/app/thread-tool.ts';
import {
  type WorktreeHost,
  type WorktreePlan,
  worktreeAppTool,
} from '../../src/control/capabilities/app/worktree-tool.ts';
import type {PolicyContext} from '../../src/control/capabilities/tools/define-tool.ts';

const ctx = {} as PolicyContext;

const worktreeHost = (changes: string[]): WorktreeHost => ({
  async show() {
    return '';
  },
  async plan(): Promise<WorktreePlan> {
    return {
      action: 'create',
      branch: 'riqwan/x',
      base: 'main',
      from: 'Local',
      to: 'x',
      changes,
    };
  },
  async apply() {
    return 'moved';
  },
});

const threadHost: ThreadStarterHost = {
  plan: ({title, prompt, branch, from, existing}) => ({
    threadId: 't2',
    title,
    prompt,
    projectId: 'p1',
    worktreeId: null,
    placement: 'local',
    places: [
      {
        projectId: 'p1',
        projectName: 'App',
        worktreeId: null,
        placement: 'local',
        name: 'Local',
      },
      {
        projectId: 'p1',
        projectName: 'App',
        worktreeId: 'w1',
        placement: 'local',
        name: 'spike',
      },
    ],
    ...(branch && {
      newWorktree: existing
        ? {branch, base: null, existing: true}
        : {branch, base: from ?? 'spike'},
    }),
  }),
  start: () => 'started',
  check: () => '',
  list: () => '- Notes (id t1), in App: idle',
  planMessage: (threadId, prompt) => ({
    threadId,
    title: 'Notes',
    prompt,
    projectId: 'p1',
    worktreeId: null,
    placement: 'local',
    places: [
      {
        projectId: 'p1',
        projectName: 'App',
        worktreeId: null,
        placement: 'local',
        name: 'Local',
      },
    ],
  }),
  message: () => 'sent',
  planSchedule: ({threadId}) =>
    threadId === 't1'
      ? {
          threadId: 't1',
          title: 'Notes',
          prompt: 'Look again',
          projectId: 'p1',
          worktreeId: null,
          placement: 'local',
          places: [],
          changes: [{label: 'Schedule', after: 'Once'}],
        }
      : null,
  schedule: () => 'scheduled',
  schedules: () => 'none',
  unschedule: () => 'removed',
};

const decide = async (
  tool: ReturnType<typeof worktreeAppTool>,
  input: unknown,
) => (await tool.policy.approval?.(input, ctx))?.decision;

const move = {action: 'create', branch: 'riqwan/x'};
const start = {action: 'start', title: 'Fix it', prompt: 'Fix the thing.'};

test('worktree moves ask by default', async () => {
  assert.equal(await decide(worktreeAppTool(worktreeHost([])), move), 'ask');
});

test('worktree moves run without a card when the user allows it', async () => {
  const tool = worktreeAppTool(worktreeHost([]), {autoApprove: () => true});
  assert.equal(await decide(tool, move), 'allow');
});

test('worktree moves with uncommitted changes run too when allowed, and leave the changes behind', async () => {
  const tool = worktreeAppTool(worktreeHost(['a.ts']), {
    autoApprove: () => true,
  });

  const gate = await tool.policy.approval?.(move, ctx);
  assert.equal(gate?.decision, 'allow');
  assert.ok(
    gate.action.kind === 'app' &&
      gate.action.proposal.domain === 'worktree' &&
      gate.action.proposal.action !== 'move_to_project',
  );

  assert.equal(gate.action.proposal.carry, false);
});

test('new threads ask by default and start without a card when allowed', async () => {
  assert.equal(await decide(threadAppTool(threadHost), start), 'ask');
  assert.equal(
    await decide(threadAppTool(threadHost, {autoApprove: () => true}), start),
    'allow',
  );
});

test('a thread in a new worktree starts without a card only when both threads and worktrees are allowed', async () => {
  const inWorktree = {...start, branch: 'fix/login'};
  assert.equal(await decide(threadAppTool(threadHost), inWorktree), 'ask');
  assert.equal(
    await decide(
      threadAppTool(threadHost, {autoApprove: () => true}),
      inWorktree,
    ),
    'ask',
  );

  assert.equal(
    await decide(
      threadAppTool(threadHost, {autoApproveWorktree: () => true}),
      inWorktree,
    ),
    'ask',
  );

  assert.equal(
    await decide(
      threadAppTool(threadHost, {
        autoApprove: () => true,
        autoApproveWorktree: () => true,
      }),
      inWorktree,
    ),
    'allow',
  );
});

test('from needs a branch to cut', async () => {
  await assert.rejects(
    async () =>
      threadAppTool(threadHost).policy.approval?.(
        {...start, from: 'main'},
        ctx,
      ),
    /from goes with branch/,
  );
});

test('existing needs a branch and cannot be combined with from', async () => {
  await assert.rejects(
    async () =>
      threadAppTool(threadHost).policy.approval?.(
        {...start, existing: true},
        ctx,
      ),
    /existing goes with branch/,
  );

  await assert.rejects(
    async () =>
      threadAppTool(threadHost).policy.approval?.(
        {...start, branch: 'feat/stack-1', from: 'main', existing: true},
        ctx,
      ),
    /from cannot be used with existing/,
  );

  const approval = await threadAppTool(threadHost).policy.approval?.(
    {...start, branch: 'feat/stack-1', existing: true},
    ctx,
  );

  assert.ok(approval && approval.action.kind === 'app');
  const proposed = approval.action.proposal;
  assert.ok(proposed.domain === 'thread');
  assert.deepEqual(proposed.newWorktree, {
    branch: 'feat/stack-1',
    base: null,
    existing: true,
  });

  const kept = approval.revise!({
    kind: 'app',
    proposal: {...proposed, title: 'Renamed'},
  });

  assert.ok(kept.kind === 'app' && kept.proposal.domain === 'thread');
  assert.deepEqual(kept.proposal.newWorktree, proposed.newWorktree);
});

test('on the card the user keeps the new worktree, or picks an existing place, which drops it', async () => {
  const approval = await threadAppTool(threadHost).policy.approval?.(
    {...start, branch: 'fix/login', from: 'main'},
    ctx,
  );

  assert.ok(approval && approval.action.kind === 'app');
  const proposed = approval.action.proposal;
  assert.ok(proposed.domain === 'thread');
  assert.deepEqual(proposed.newWorktree, {branch: 'fix/login', base: 'main'});

  const kept = approval.revise!({
    kind: 'app',
    proposal: {...proposed, title: 'Renamed'},
  });

  assert.ok(kept.kind === 'app' && kept.proposal.domain === 'thread');
  assert.deepEqual(kept.proposal.newWorktree, proposed.newWorktree);
  assert.equal(kept.proposal.title, 'Renamed');

  const {newWorktree: _, ...existing} = proposed;
  const moved = approval.revise!({
    kind: 'app',
    proposal: {...existing, worktreeId: 'w1'},
  });

  assert.ok(moved.kind === 'app' && moved.proposal.domain === 'thread');
  assert.equal(moved.proposal.newWorktree, undefined);
  assert.equal(moved.proposal.worktreeId, 'w1');

  assert.throws(
    () =>
      approval.revise!({
        kind: 'app',
        proposal: {...proposed, newWorktree: {branch: 'other', base: 'main'}},
      }),
    /isn't a worktree/,
  );
});

test('the project on the card stays with the place proposed and its main checkout, and goes with any other', async () => {
  const other = {
    projectId: 'p2',
    projectName: 'Docs',
    worktreeId: null,
    placement: 'local' as const,
    name: 'Local',
  };

  const host: ThreadStarterHost = {
    ...threadHost,
    plan: async input => {
      const plan = await threadHost.plan(input);

      return {
        ...plan,
        places: [...plan.places, other],
        groupId: 'release',
        groupName: 'Release',
      };
    },
  };

  const approval = await threadAppTool(host).policy.approval?.(
    {...start, branch: 'fix/login'},
    ctx,
  );

  assert.ok(approval && approval.action.kind === 'app');
  const proposed = approval.action.proposal;
  assert.ok(proposed.domain === 'thread');
  assert.equal(proposed.groupName, 'Release');
  const {newWorktree: _, ...existing} = proposed;

  const revised = (place: {projectId: string; worktreeId: string | null}) => {
    const {proposal} = approval.revise!({
      kind: 'app',
      proposal: {...existing, ...place},
    }) as {proposal: typeof proposed & {groupId?: string}};

    return [proposal.groupId, proposal.groupName];
  };

  assert.deepEqual(revised({projectId: 'p1', worktreeId: null}), [
    'release',
    'Release',
  ]);

  // An existing worktree keeps its own project, and another workspace has none of this one's.
  assert.deepEqual(revised({projectId: 'p1', worktreeId: 'w1'}), [
    undefined,
    undefined,
  ]);

  assert.deepEqual(revised({projectId: 'p2', worktreeId: null}), [
    undefined,
    undefined,
  ]);
});

test("a bot's thread is its own unless it says it's for the user; other threads never are", async () => {
  const proposal = async (
    tool: ReturnType<typeof threadAppTool>,
    input: unknown,
  ) => {
    const approval = await tool.policy.approval?.(input, ctx);
    assert.ok(approval && approval.action.kind === 'app');
    const p = approval.action.proposal;
    assert.ok(p.domain === 'thread');

    return p;
  };

  const bot = threadAppTool(threadHost, {reportsBack: true});
  assert.equal((await proposal(bot, start)).private, true);
  assert.equal(
    (await proposal(bot, {...start, for_user: true})).private,
    undefined,
  );

  assert.equal(
    (await proposal(threadAppTool(threadHost), start)).private,
    undefined,
  );
});

test('the setting is read on each call', async () => {
  let on = false;
  const tool = threadAppTool(threadHost, {autoApprove: () => on});
  assert.equal(await decide(tool, {...start}), 'ask');
  on = true;
  assert.equal(await decide(tool, {...start}), 'allow');
});

test('messaging an existing thread always asks in a regular thread, even when autoThreads is on, and runs directly for a bot', async () => {
  const msg = {action: 'message', thread: 't1', message: 'Check tests.'};
  assert.equal(await decide(threadAppTool(threadHost), {...msg}), 'ask');
  assert.equal(
    await decide(threadAppTool(threadHost, {autoApprove: () => true}), {
      ...msg,
    }),
    'ask',
  );

  const approval = await threadAppTool(threadHost).policy.approval?.(
    {...msg},
    ctx,
  );

  assert.ok(approval && approval.action.kind === 'app');
  assert.equal(approval.action.proposal.domain, 'thread');

  if (approval.action.proposal.domain === 'thread') {
    assert.equal(approval.action.proposal.action, 'message');
    assert.equal(approval.action.proposal.threadId, 't1');
    assert.equal(approval.action.proposal.prompt, 'Check tests.');
  }

  // A bot runs unattended and sends without a proposal card.
  assert.equal(
    await threadAppTool(threadHost, {reportsBack: true}).policy.approval?.(
      {...msg},
      ctx,
    ),
    null,
  );
});

test('a reminder on this thread runs without a card; one on another thread always asks', async () => {
  const remind = {
    action: 'schedule',
    prompt: 'Look again',
    schedule: {kind: 'once', inMinutes: 30},
  };

  assert.equal(await decide(threadAppTool(threadHost), remind), undefined);
  assert.equal(
    await decide(threadAppTool(threadHost, {autoApprove: () => true}), {
      ...remind,
      thread: 't1',
    }),
    'ask',
  );

  assert.equal(
    await decide(threadAppTool(threadHost), {
      action: 'unschedule',
      schedule_id: 'r1',
    }),
    undefined,
  );
});

test('schedule needs a prompt and a schedule, or an id to change', async () => {
  await assert.rejects(
    async () =>
      threadAppTool(threadHost).policy.approval?.(
        {action: 'schedule', prompt: 'x'},
        ctx,
      ),
    /prompt and a schedule/,
  );
});

test('a schedule approved on a card is saved as the card showed it, not counted again from approval', async () => {
  const saved: unknown[] = [];
  const at = {kind: 'once', date: '2026-12-14', time: '14:29'} as const;
  const tool = threadAppTool({
    ...threadHost,
    planSchedule: () => ({
      threadId: 't1',
      title: 'Notes',
      prompt: 'Look again',
      projectId: 'p1',
      worktreeId: null,
      placement: 'local',
      places: [],
      changes: [{label: 'Schedule', after: 'Once'}],
      schedule: at,
    }),
    schedule: call => {
      saved.push(call);

      return 'scheduled';
    },
  });

  const input = {
    action: 'schedule',
    thread: 't1',
    prompt: 'Look again',
    schedule: {kind: 'once', inMinutes: 2},
  };

  const approval = await tool.policy.approval?.(input, ctx);
  assert.ok(approval && approval.action.kind === 'app');
  const res = await tool.run(input, {
    approved: approval.action,
    signal: new AbortController().signal,
  } as never);

  assert.equal(res.ok, true);
  assert.deepEqual(saved, [
    {threadId: 't1', prompt: 'Look again', schedule: at},
  ]);
});

test('a message to another thread always asks, whatever the user allowed for starts', async () => {
  const sent: string[] = [];
  const tool = threadAppTool(
    {
      ...threadHost,
      message: id => {
        sent.push(id);

        return id;
      },
    },
    {autoApprove: () => true, autoApproveWorktree: () => true},
  );

  const msg = {action: 'message', thread: 't1', message: 'Status?'};
  const gate = await tool.policy.approval?.(msg, ctx);
  assert.equal(gate?.decision, 'ask');
  // Nothing about it is the user's alone to give, so Full access may answer the card.
  assert.equal(Boolean(gate?.needsUser), false);
  assert.deepEqual(sent, []);
  assert.equal(await decide(tool, {...start, branch: 'fix'}), 'allow');
});

test('there is no plan action: several threads are several starts', () => {
  const tool = threadAppTool(threadHost, {projects: true});
  const plan = {action: 'plan', items: [{title: 'A', prompt: 'Do A'}]};
  assert.equal(tool.spec.parse(plan).ok, false);
});
