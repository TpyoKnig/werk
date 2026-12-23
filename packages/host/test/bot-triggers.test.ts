import assert from 'node:assert/strict';
import {mkdtempSync, rmSync, writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {test} from 'node:test';

import type {CoreEvent} from '@n8n-werk/protocol';
import type {BotInput} from '@n8n-werk/protocol/host-api/bots';
import {
  type TriggerEvent,
  describeTrigger,
  subjectActions,
  triggerAction,
  triggerMatches,
} from '@n8n-werk/protocol/host-api/triggers';

import {Bots} from '../src/bots/bots.ts';
import {MemoryDocuments} from '../src/data/memory-storage.ts';
import {git} from '../src/git/git.ts';
import type {OutgoingMessage} from '../src/threads/message-queue.ts';
import {
  GitCommitWatcher,
  attributeCommitThread,
} from '../src/triggers/git-commit-watch.ts';
import {
  type CommittedInfo,
  LoopTriggerSource,
} from '../src/triggers/loop-source.ts';
import {TriggerHub} from '../src/triggers/trigger-hub.ts';

test('app summaries show filters without account identifiers', () => {
  assert.equal(
    describeTrigger({
      source: 'mcp',
      name: 'conveyor',
      event: 'conveyor.run',
      account: 'private',
      arguments: {runId: 1995},
    }),
    'Conveyor run · Run ID: 1995',
  );
});

const failed: TriggerEvent = {
  source: 'loop',
  type: 'thread.finished',
  at: 1000,
  fields: {status: 'failed', project: 'web'},
  summary: '"Fix login" failed',
  details: [{label: 'Thread', value: '[Fix login](loop://thread/th1)'}],
  threadId: 'th1',
};

const input: BotInput = {
  name: 'Watcher',
  job: 'Keep an eye on my threads.',
  mcpServers: [],
  policy: 'ask',
  routines: [],
  triggers: [
    {
      when: {
        source: 'loop',
        event: 'thread.finished',
        match: {status: ['failed', 'step-limit']},
      },
      prompt: 'Tell me whether it needs me.',
      enabled: true,
    },
  ],
};

async function makeBots(
  opts: {
    events?: (id: string) => readonly CoreEvent[];
    queued?: (id: string) => readonly OutgoingMessage[];
  } = {},
) {
  const posted: {threadId: string; message: OutgoingMessage}[] = [];
  let n = 0;
  const bots = await Bots.open({
    documents: new MemoryDocuments(),
    makePlace: () => {
      n++;

      return {projectId: `p${n}`, threadId: `t${n}`};
    },
    syncPlace: () => {},
    removePlace: () => {},
    busy: () => false,
    send: () => assert.fail('triggers post, never send'),
    post: (threadId, message) => {
      posted.push({threadId, message});
    },
    events: opts.events ?? (() => []),
    ...(opts.queued && {queued: opts.queued}),
    thread: () => undefined,
    changed: () => {},
    now: () => 5000,
  });

  return {bots, posted};
}

test('a field left out matches anything; a narrowed one only its values', () => {
  const when = {source: 'loop', event: 'thread.finished'} as const;
  assert.ok(triggerMatches(when, failed));
  assert.ok(triggerMatches({...when, match: {status: []}}, failed));
  assert.ok(triggerMatches({...when, match: {status: ['failed']}}, failed));
  assert.ok(!triggerMatches({...when, match: {status: ['completed']}}, failed));
  assert.ok(!triggerMatches({...when, match: {project: ['api']}}, failed));
  assert.ok(!triggerMatches({...when, event: 'git.finished'}, failed));
});

test('a trigger reads as a line, naming projects and values', () => {
  assert.equal(
    describeTrigger(
      {
        source: 'loop',
        event: 'thread.finished',
        match: {status: ['failed', 'cancelled'], project: ['web']},
      },
      id => (id === 'web' ? 'Website' : undefined),
    ),
    'When a thread finishes · Failed or Stopped · Website',
  );

  // One value reads as the event itself.
  assert.equal(
    describeTrigger({
      source: 'loop',
      event: 'thread.finished',
      match: {status: ['failed']},
    }),
    'When a thread fails',
  );
});

test("a subject's actions list each event, then its narrowed forms right under it", () => {
  assert.deepEqual(
    subjectActions('thread').map(a => a.action),
    [
      'starts',
      'finishes',
      'is done',
      'fails',
      'is stopped',
      'runs out of steps',
      'needs you',
      'needs your OK',
      'asks you something',
      'is archived',
    ],
  );

  assert.deepEqual(
    subjectActions('branch').map(a => a.value),
    ['git.finished', 'git.finished:ok', 'git.finished:failed'],
  );

  assert.deepEqual(
    subjectActions('commit').map(a => ({value: a.value, action: a.action})),
    [{value: 'git.committed', action: 'is made'}],
  );

  assert.equal(
    describeTrigger(
      {source: 'loop', event: 'git.committed', match: {project: ['web']}},
      id => (id === 'web' ? 'Website' : undefined),
    ),
    'When a commit is made · Website',
  );

  const when = {source: 'loop', event: 'thread.finished'} as const;
  assert.equal(triggerAction({...when, match: {status: ['failed']}}), 'fails');
  assert.equal(
    triggerAction({...when, match: {status: ['failed', 'cancelled']}}),
    'finishes',
  );
});

test('a matching event posts the prompt and what happened into the bot, and counts the fire', async () => {
  const {bots, posted} = await makeBots();
  const bot = bots.save(null, input);
  await bots.onTrigger(failed);

  assert.equal(posted.length, 1);
  assert.equal(posted[0]!.threadId, bot.threadId);
  assert.match(posted[0]!.message.text, /^Tell me whether it needs me\./);
  assert.match(posted[0]!.message.text, /What happened: "Fix login" failed/);
  assert.match(posted[0]!.message.text, /loop:\/\/thread\/th1/);
  assert.deepEqual(posted[0]!.message.intent, {
    kind: 'trigger',
    triggerId: bot.triggers![0]!.id,
    event: 'thread.finished',
    summary: '"Fix login" failed',
  });

  const saved = bots.all()[0]!.triggers![0]!;
  assert.equal(saved.fired, 1);
  assert.equal(saved.lastFiredAt, 1000);

  await bots.onTrigger({
    ...failed,
    fields: {...failed.fields, status: 'completed'},
  });

  assert.equal(posted.length, 1, "a done thread doesn't match");
});

test("a saved trigger keeps its id and count; a switched-off one doesn't fire", async () => {
  const {bots, posted} = await makeBots();
  const bot = bots.save(null, input);
  await bots.onTrigger(failed);
  const id = bot.triggers![0]!.id;
  const again = bots.save(bot.id, {
    ...input,
    triggers: [{...input.triggers![0]!, id, enabled: false}],
  });

  assert.equal(again.triggers![0]!.id, id);
  assert.equal(again.triggers![0]!.fired, 1);
  await bots.onTrigger(failed);
  assert.equal(posted.length, 1);
});

test("a bot isn't triggered by its own conversation, or by a thread it handed work to", async () => {
  const started = (fromId: string): CoreEvent =>
    ({
      type: 'turn.started',
      at: 0,
      text: 'Fix it',
      intent: {kind: 'task', fromId, fromName: 'Watcher'},
    }) as CoreEvent;

  let botId = '';
  const {bots, posted} = await makeBots({
    events: id => (id === 'th1' ? [started(botId)] : []),
  });

  const bot = bots.save(null, input);
  botId = bot.id;
  await bots.onTrigger({...failed, threadId: bot.threadId});
  await bots.onTrigger(failed);
  assert.equal(posted.length, 0);
});

test('a burst stops queueing once enough of its triggers wait', async () => {
  const queue: OutgoingMessage[] = [];
  const {bots, posted} = await makeBots({queued: () => queue});
  bots.save(null, input);

  for (let i = 0; i < 8; i++) {
    await bots.onTrigger(failed);
    queue.push(posted.at(-1)!.message);
  }

  assert.equal(posted.length, 5);
});

test('the Loop source skips bots, reviews and cut-off turns, and the hub hands the rest on', () => {
  const got: TriggerEvent[] = [];
  const hub = new TriggerHub(e => got.push(e));
  const events: Record<string, CoreEvent[]> = {
    th1: [
      {type: 'turn.started', at: 0, text: 'Fix login'} as CoreEvent,
      {type: 'assistant.delta', text: 'Tests still fail.'} as CoreEvent,
      {
        type: 'turn.finished',
        status: 'failed',
        error: 'Provider error',
      } as CoreEvent,
    ],
    cut: [
      {type: 'turn.started', at: 0, text: 'x'} as CoreEvent,
      {type: 'turn.finished', status: 'interrupted'} as CoreEvent,
    ],
  };

  const loop = new LoopTriggerSource({
    thread: id =>
      ({
        th1: {title: 'Fix login', projectId: 'web'},
        cut: {title: 'Cut', projectId: 'web'},
        review: {title: 'Review', projectId: 'web', reviewOf: 'th1'},
        bot: {title: 'Watcher', projectId: 'p1'},
      })[id],
    projectName: id => (id === 'web' ? 'Website' : undefined),
    ofBot: id => id === 'bot',
    events: id => events[id] ?? [],
    now: () => 7,
  });

  hub.add(loop);
  loop.turnFinished('th1');
  assert.equal(got.length, 0, 'nothing before the hub starts');

  hub.start();
  for (const id of ['th1', 'cut', 'review', 'bot']) loop.turnFinished(id);

  assert.equal(got.length, 1);
  assert.deepEqual(got[0]!.fields, {status: 'failed', project: 'web'});
  assert.equal(got[0]!.summary, '"Fix login" failed');
  assert.deepEqual(
    got[0]!.details.map(d => d.label),
    ['Thread', 'Project', 'Error', 'Its last words'],
  );

  loop.threadEvent('th1', {
    type: 'approval.request',
    requestId: 'r',
    action: {kind: 'question', questions: [{prompt: 'Which branch?'}]},
  } as unknown as CoreEvent);

  assert.equal(got[1]!.type, 'thread.needs-you');
  assert.equal(got[1]!.fields.kind, 'question');

  loop.gitFinished({
    job: {
      id: 'j',
      projectId: 'web',
      worktreeId: null,
      placement: 'local',
      kind: 'pull',
      label: 'Pull',
      place: 'Local',
      running: false,
    },
    result: null,
    error: 'Conflicts',
  });

  assert.equal(got[2]!.fields.outcome, 'failed');

  hub.stop();
  loop.turnFinished('th1');
  assert.equal(got.length, 3, 'nothing after it stops');
});

test("the Loop source reports a thread's first turn as it starting, and archiving", () => {
  const got: TriggerEvent[] = [];
  const hub = new TriggerHub(e => got.push(e));
  const turn = (text: string) =>
    ({type: 'turn.started', at: 0, text}) as CoreEvent;

  const events: Record<string, CoreEvent[]> = {
    th1: [turn('Add SSO\n\nUse the Okta app')],
    old: [turn('a'), turn('b')],
  };

  const loop = new LoopTriggerSource({
    thread: id =>
      ({
        th1: {title: 'Add SSO', projectId: 'web'},
        old: {title: 'Old', projectId: 'web'},
        bot: {title: 'Watcher', projectId: 'p1'},
      })[id],
    projectName: () => 'Website',
    ofBot: id => id === 'bot',
    events: id => events[id] ?? [],
    now: () => 7,
  });

  hub.add(loop);
  hub.start();
  loop.threadEvent('th1', events.th1![0]!);
  loop.threadEvent('old', events.old![1]!);
  loop.threadEvent('bot', turn('hi'));

  assert.equal(got.length, 1, 'only a first turn, never a bot');
  assert.equal(got[0]!.type, 'thread.created');
  assert.equal(got[0]!.summary, '"Add SSO" was started');
  assert.match(
    got[0]!.details.at(-1)!.value,
    /Add SSO\nUse the Okta app/,
    'the whole first message',
  );

  loop.archived(['th1', 'bot', 'gone']);
  assert.equal(got.length, 2);
  assert.equal(got[1]!.type, 'thread.archived');
  assert.deepEqual(got[1]!.fields, {project: 'web'});
});

test('a gathering trigger holds events and sends them as one message when its window closes', async () => {
  let now = 5000;
  const posted: OutgoingMessage[] = [];
  const bots = await Bots.open({
    documents: new MemoryDocuments(),
    makePlace: () => ({projectId: 'p1', threadId: 't1'}),
    syncPlace: () => {},
    removePlace: () => {},
    busy: () => false,
    send: () => assert.fail('triggers post, never send'),
    post: (_, message) => {
      posted.push(message);
    },
    events: () => [],
    thread: () => undefined,
    changed: () => {},
    now: () => now,
  });

  const bot = bots.save(null, {
    ...input,
    triggers: [{...input.triggers![0]!, gather: 15}],
  });

  await bots.onTrigger({...failed, at: 5000});
  await bots.onTrigger({...failed, at: 6000, summary: '"Fix nav" failed'});
  bots.tick();
  assert.equal(posted.length, 0, 'nothing before the window closes');

  // A save while it gathers keeps what it holds.
  const id = bot.triggers![0]!.id;
  bots.save(bot.id, {
    ...input,
    triggers: [{...input.triggers![0]!, id, gather: 15}],
  });

  assert.equal(bots.all()[0]!.triggers![0]!.gathered?.events.length, 2);

  now = 5000 + 15 * 60_000;
  bots.tick();
  assert.equal(posted.length, 1);
  assert.match(
    posted[0]!.text,
    /What happened, 2 times:\n1\. "Fix login" failed/,
  );

  assert.match(posted[0]!.text, /2\. "Fix nav" failed/);
  assert.equal(posted[0]!.intent?.kind, 'trigger');
  assert.match(
    (posted[0]!.intent as {summary: string}).summary,
    /"Fix login" failed and 1 more/,
  );

  const saved = bots.all()[0]!.triggers![0]!;
  assert.equal(saved.gathered, undefined);
  assert.equal(saved.fired, 1);

  bots.tick();
  assert.equal(posted.length, 1, 'sent once');
});

test('the Loop source formats git.committed events with commit details and optional thread attribution', () => {
  const got: TriggerEvent[] = [];
  const hub = new TriggerHub(e => got.push(e));
  const loop = new LoopTriggerSource({
    thread: id =>
      id === 'th1' ? {title: 'Fix login', projectId: 'web'} : undefined,
    projectName: id => (id === 'web' ? 'Website' : undefined),
    ofBot: () => false,
    events: () => [],
    now: () => 42,
  });

  hub.add(loop);
  hub.start();

  loop.committed({
    projectId: 'web',
    folderPath: '/tmp/web',
    branch: 'main',
    hash: 'abcdef1234567890',
    subject: 'Fix login redirect',
    author: 'Ada',
  });

  assert.equal(got.length, 1);
  assert.equal(got[0]?.type, 'git.committed');
  assert.equal(got[0]?.threadId, undefined);
  assert.deepEqual(got[0]?.fields, {project: 'web'});
  assert.equal(got[0]?.summary, 'Committed "Fix login redirect" on main');
  assert.deepEqual(got[0]?.details, [
    {label: 'Project', value: 'Website'},
    {label: 'Folder', value: '/tmp/web'},
    {label: 'Branch', value: 'main'},
    {label: 'Commit', value: 'abcdef1 Fix login redirect'},
    {label: 'Author', value: 'Ada'},
  ]);

  loop.committed({
    projectId: 'web',
    folderPath: '/tmp/web',
    branch: 'feat/login',
    hash: '1234567890abcdef',
    subject: 'Handle OAuth state',
    author: 'Ada',
    threadId: 'th1',
  });

  assert.equal(got.length, 2);
  assert.equal(got[1]?.threadId, 'th1');
  assert.deepEqual(got[1]?.details, [
    {label: 'Thread', value: '[Fix login](loop://thread/th1)'},
    {label: 'Project', value: 'Website'},
    {label: 'Folder', value: '/tmp/web'},
    {label: 'Branch', value: 'feat/login'},
    {label: 'Commit', value: '1234567 Handle OAuth state'},
    {label: 'Author', value: 'Ada'},
  ]);
});

test('attributeCommitThread matches worktree branches and running or recent main threads, ignoring external commits', () => {
  const worktrees = [
    {id: 'wt1', branches: ['feat/login']},
    {id: 'wt-cloud', placement: 'cloud' as const, branches: ['feat/cloud']},
  ];

  const threads = [
    {
      id: 't-wt-old',
      worktreeId: 'wt1',
      placement: 'local' as const,
      updatedAt: 1000,
    },
    {
      id: 't-wt-new',
      worktreeId: 'wt1',
      placement: 'local' as const,
      updatedAt: 2000,
    },
    {
      id: 't-wt-archived',
      worktreeId: 'wt1',
      placement: 'local' as const,
      archivedAt: 3000,
      updatedAt: 3000,
    },
    {
      id: 't-main-idle',
      worktreeId: null,
      placement: 'local' as const,
      updatedAt: 1000,
    },
    {
      id: 't-main-recent',
      worktreeId: null,
      placement: 'local' as const,
      updatedAt: 95_000,
    },
  ];

  // Worktree branch prefers running thread, then active, then most recently updated.
  assert.equal(
    attributeCommitThread({
      branch: 'feat/login',
      worktrees,
      threads,
      running: id => id === 't-wt-old',
      activeThreadId: 't-wt-new',
      now: 100_000,
    }),
    't-wt-old',
  );

  assert.equal(
    attributeCommitThread({
      branch: 'feat/login',
      worktrees,
      threads,
      running: () => false,
      activeThreadId: 't-wt-old',
      now: 100_000,
    }),
    't-wt-old',
  );

  assert.equal(
    attributeCommitThread({
      branch: 'feat/login',
      worktrees,
      threads,
      running: () => false,
      now: 100_000,
    }),
    't-wt-new',
  );

  // Main checkout matches a running thread first, then a just-updated thread, else undefined.
  assert.equal(
    attributeCommitThread({
      branch: 'main',
      worktrees,
      threads,
      running: id => id === 't-main-idle',
      now: 100_000,
    }),
    't-main-idle',
  );

  assert.equal(
    attributeCommitThread({
      branch: 'main',
      worktrees,
      threads,
      running: () => false,
      now: 100_000,
    }),
    't-main-recent',
  );

  assert.equal(
    attributeCommitThread({
      branch: 'main',
      worktrees,
      threads,
      running: () => false,
      now: 200_000,
    }),
    undefined,
  );
});

async function waitFor(check: () => boolean, timeoutMs = 3000): Promise<void> {
  const deadline = Date.now() + timeoutMs;

  while (Date.now() < deadline) {
    if (check()) return;
    await new Promise(r => setTimeout(r, 25));
  }

  assert.fail('Timed out waiting for condition');
}

test('GitCommitWatcher emits on commits, amends and worktree commits, and ignores branch creation and reset', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'loop-commit-watch-'));
  const repo = join(dir, 'repo');
  const wt = join(dir, 'wt');
  const got: CommittedInfo[] = [];
  let isActive = false;

  const watcher = new GitCommitWatcher({
    listRepos: () => [{projectId: 'p1', folderPath: repo}],
    active: () => isActive,
    onCommit: info => got.push(info),
    debounceMs: 30,
  });

  try {
    await git(dir, ['init', '-b', 'main', repo]);
    await git(repo, ['config', 'user.name', 'Ada']);
    await git(repo, ['config', 'user.email', 'ada@example.com']);
    writeFileSync(join(repo, 'a.txt'), 'init\n');
    await git(repo, ['add', 'a.txt']);
    await git(repo, ['commit', '-m', 'Initial commit']);

    // Inactive watcher does not fire.
    watcher.start();
    await watcher.refresh();
    writeFileSync(join(repo, 'a.txt'), 'inactive\n');
    await git(repo, ['add', 'a.txt']);
    await git(repo, ['commit', '-m', 'While inactive']);
    await new Promise(r => setTimeout(r, 100));
    assert.equal(got.length, 0);

    // Activate watcher: baseline skips prior commits, new commit fires.
    isActive = true;
    await watcher.refresh();

    writeFileSync(join(repo, 'a.txt'), 'v1\n');
    await git(repo, ['add', 'a.txt']);
    await git(repo, ['commit', '-m', 'Add feature']);
    await waitFor(() => got.length === 1);
    assert.equal(got[0]?.branch, 'main');
    assert.equal(got[0]?.subject, 'Add feature');
    assert.equal(got[0]?.author, 'Ada');
    assert.equal(got[0]?.projectId, 'p1');

    // Creating a branch does not fire.
    await git(repo, ['checkout', '-b', 'feat/sub']);
    await new Promise(r => setTimeout(r, 120));
    assert.equal(got.length, 1);

    // Committing on the nested branch fires.
    writeFileSync(join(repo, 'b.txt'), 'v2\n');
    await git(repo, ['add', 'b.txt']);
    await git(repo, ['commit', '-m', 'On feature branch']);
    await waitFor(() => got.length === 2);
    assert.equal(got[1]?.branch, 'feat/sub');
    assert.equal(got[1]?.subject, 'On feature branch');

    // Amending a commit fires.
    writeFileSync(join(repo, 'b.txt'), 'v2-fixed\n');
    await git(repo, ['add', 'b.txt']);
    await git(repo, ['commit', '--amend', '-m', 'On feature branch (amended)']);
    await waitFor(() => got.length === 3);
    assert.equal(got[2]?.subject, 'On feature branch (amended)');

    // Resetting back does not fire.
    await git(repo, ['reset', '--hard', 'HEAD~1']);
    await new Promise(r => setTimeout(r, 120));
    assert.equal(got.length, 3);

    // Committing in a linked worktree fires via shared common dir.
    await git(repo, ['worktree', 'add', '-b', 'wt-branch', wt, 'main']);
    writeFileSync(join(wt, 'c.txt'), 'wt\n');
    await git(wt, ['add', 'c.txt']);
    await git(wt, ['commit', '-m', 'Worktree commit']);
    await waitFor(() => got.length === 4);
    assert.equal(got[3]?.branch, 'wt-branch');
    assert.equal(got[3]?.subject, 'Worktree commit');
  } finally {
    watcher.stop();
    rmSync(dir, {recursive: true, force: true});
  }
});

test('GitCommitWatcher caps native fs.watch handles and polls overflow repos', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'loop-commit-overflow-'));
  const repo1 = join(dir, 'repo1');
  const repo2 = join(dir, 'repo2');
  const got: CommittedInfo[] = [];

  const watcher = new GitCommitWatcher({
    listRepos: () => [
      {projectId: 'p1', folderPath: repo1},
      {projectId: 'p2', folderPath: repo2},
    ],
    onCommit: info => got.push(info),
    debounceMs: 30,
    maxNativeWatchedRepos: 1,
    pollIntervalMs: 40,
  });

  try {
    for (const repo of [repo1, repo2]) {
      await git(dir, ['init', '-b', 'main', repo]);
      await git(repo, ['config', 'user.name', 'Ada']);
      await git(repo, ['config', 'user.email', 'ada@example.com']);
      writeFileSync(join(repo, 'a.txt'), 'init\n');
      await git(repo, ['add', 'a.txt']);
      await git(repo, ['commit', '-m', 'Initial commit']);
    }

    watcher.start();
    await watcher.refresh();

    // Commit in both the native-watched repo and the polled overflow repo.
    writeFileSync(join(repo1, 'a.txt'), 'v1\n');
    await git(repo1, ['add', 'a.txt']);
    await git(repo1, ['commit', '-m', 'Native repo commit']);

    writeFileSync(join(repo2, 'a.txt'), 'v1\n');
    await git(repo2, ['add', 'a.txt']);
    await git(repo2, ['commit', '-m', 'Overflow repo commit']);

    await waitFor(() => got.length === 2);
    assert.deepEqual(
      got
        .map(g => ({projectId: g.projectId, subject: g.subject}))
        .sort((a, b) => a.projectId.localeCompare(b.projectId)),
      [
        {projectId: 'p1', subject: 'Native repo commit'},
        {projectId: 'p2', subject: 'Overflow repo commit'},
      ],
    );
  } finally {
    watcher.stop();
    rmSync(dir, {recursive: true, force: true});
  }
});
