import assert from 'node:assert/strict';
import {execFileSync} from 'node:child_process';
import {existsSync, mkdtempSync, realpathSync, writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import path from 'node:path';
import {test} from 'node:test';

import type {CoreEvent} from '@n8n-werk/protocol';
import {stripHandoff} from '@n8n-werk/protocol/host-api/bots';
import {
  describeSchedule,
  nextRunAt,
} from '@n8n-werk/protocol/host-api/schedule';
import {MAX_THREAD_ROUTINES} from '@n8n-werk/protocol/host-api/thread-routines';

import type {AppContext} from '../src/app-context.ts';
import {MemoryDocuments} from '../src/data/memory-storage.ts';
import {GitLocks} from '../src/git/git-locks.ts';
import {projectHandlers} from '../src/handlers/project-handlers.ts';
import {
  projectOrchestratorContext,
  reportChildOutcome,
  reportRoundNote,
  reportRoundOpen,
} from '../src/issues/orchestrator-context.ts';
import {isPastOrchestrator} from '../src/issues/project-members.ts';
import {memorySourceThread} from '../src/memory/memory-source.ts';
import {WorkspaceStore} from '../src/stores/workspace-store.ts';
import {purgeExpiredArchivedThreads} from '../src/threads/archive-purge.ts';
import {MessageQueue} from '../src/threads/message-queue.ts';
import {ThreadRoutines} from '../src/threads/thread-routines.ts';
import {threadStarterHost} from '../src/threads/thread-starter.ts';

const git = (cwd: string, ...args: string[]) =>
  execFileSync('git', args, {cwd, encoding: 'utf8'}).trim();

/** The enabled models: the thread's own, and a stronger one with more effort levels and a bigger window. */
const MODELS = [
  {
    id: 'model-1',
    name: 'Sonnet',
    modelId: 'sonnet',
    reasoning: {via: 'effort', levels: ['low', 'medium', 'high']},
    effort: 'medium',
    contextWindow: 200_000,
  },
  {
    id: 'model-2',
    name: 'Opus',
    modelId: 'opus',
    reasoning: {via: 'effort', levels: ['low', 'medium', 'high', 'max']},
    effort: 'high',
    contextWindow: 1_000_000,
  },
  // The app's default, which a bot's hand-offs run on.
  {id: 'default', name: 'Default', modelId: 'default', contextWindow: 100_000},
];

/** A model by id; ids the test doesn't list (as older threads' models) stand in as a model with no reasoning. */
const modelOf = (id: string) =>
  MODELS.find(m => m.id === id) ?? {id, name: id, contextWindow: 100_000};

async function setup(
  opts: {
    failStart?: boolean;
    asBot?: boolean;
    /** The thread messaged is working, so the message waits in its queue. */
    busy?: boolean;
    appPolicy?: 'read-only' | 'ask' | 'auto' | 'yolo';
    appNetwork?: 'off' | 'git' | 'full';
    parentPolicy?: 'read-only' | 'ask' | 'auto' | 'yolo';
    parentNetwork?: 'off' | 'git' | 'full';
  } = {},
) {
  const dir = mkdtempSync(path.join(tmpdir(), 'loop-starter-'));
  const store = await WorkspaceStore.open(null, dir);
  // App's folder is a git checkout on main, with one commit.
  const repo = realpathSync(mkdtempSync(path.join(tmpdir(), 'a-')));
  git(repo, 'init', '-q', '-b', 'main');
  writeFileSync(path.join(repo, 'a.txt'), 'one\n');
  git(repo, 'add', '.');
  git(
    repo,
    '-c',
    'user.email=t@t',
    '-c',
    'user.name=t',
    'commit',
    '-qm',
    'init',
  );

  const app = store.createProject({
    name: 'App',
    sources: [{kind: 'folder', path: repo}],
  });

  // App is a git checkout; Docs is a plain folder.
  store.setRepoIdentities(
    app.id,
    new Map([
      [
        app.sources[0]!.id,
        {remote: 'github.com/acme/app', defaultBranch: 'main'},
      ],
    ]),
  );

  const docs = store.createProject({
    name: 'Docs',
    sources: [{kind: 'folder', path: mkdtempSync(path.join(tmpdir(), 'd-'))}],
  });

  // A bot lives in a place of its own, with its one conversation; another bot, Scout, in another.
  const place = (name: string) =>
    store.createProject({
      name,
      sources: [{kind: 'folder', path: mkdtempSync(path.join(tmpdir(), 'b-'))}],
    });

  const miraPlace = place('Mira');
  const scoutPlace = place('Scout');
  const mira = {
    id: 'bot-mira',
    name: 'Mira',
    policy: 'read-only',
    mcpServers: ['slack'],
    projectId: miraPlace.id,
    threadId: store.createThread(
      miraPlace.id,
      'Mira',
      'model-1',
      undefined,
      'local',
      {
        ...(opts.parentPolicy && {policy: opts.parentPolicy}),
        ...(opts.parentNetwork && {network: opts.parentNetwork}),
      },
    ).id,
  };

  const scout = {
    id: 'bot-scout',
    name: 'Scout',
    projectId: scoutPlace.id,
    threadId: store.createThread(scoutPlace.id, 'Scout', 'model-1').id,
  };

  const bots = [mira, scout];
  const parent = opts.asBot
    ? store.thread(mira.threadId)!
    : store.createThread(
        app.id,
        'Plan the release',
        'model-1',
        undefined,
        'local',
        {
          ...(opts.parentPolicy && {policy: opts.parentPolicy}),
          ...(opts.parentNetwork && {network: opts.parentNetwork}),
        },
      );

  const threadRoutines = await ThreadRoutines.open({
    documents: new MemoryDocuments(),
    busy: () => false,
    send: () => {},
    changed: () => {},
  });

  const started: {threadId: string; text: string}[] = [];
  const queued: {
    threadId: string;
    text: string;
    intent?: unknown;
    /** The queue it went to: the bot queue pauses while the user works or types in the thread. */
    via?: 'bot' | 'regular';
  }[] = [];

  const events = new Map<string, CoreEvent[]>();

  const ctx = {
    store,
    cloudHidden: () => false,
    env: {dataDir: path.join(dir, 'data')},
    gitLocks: new GitLocks(),
    settings: {
      featureFlag: (id: string) => id === 'projects',
      policy: opts.appPolicy ?? 'auto',
      network: opts.appNetwork ?? 'git',
      models: MODELS,
      model: (id: string) => MODELS.find(m => m.id === id),
      modelFor: (id?: string | null) => modelOf(id ?? 'default'),
      worktreeCopy: ['.env*'],
    },
    placements: () => ['local'],
    runtime: () => ({}),
    gitQueue: {holds: () => false},
    queue: {
      add: (threadId: string, m: {text: string; intent?: unknown}) => {
        queued.push({threadId, text: m.text, intent: m.intent, via: 'regular'});

        return opts.busy ? 'queued-1' : null;
      },
      addBotMessage: (
        threadId: string,
        m: {text: string; intent?: unknown},
      ) => {
        queued.push({threadId, text: m.text, intent: m.intent, via: 'bot'});

        return opts.busy ? 'bot-queued-1' : null;
      },
      botQueueState: () =>
        opts.busy ? {paused: true, reason: 'working'} : {paused: false},
      listBotMessages: () => [],
      allBotQueues: () => [],
      updateBotMessage: () => {},
      removeBotMessage: () => {},
      moveReports: () => {},
      clear: () => {},
    },
    attention: {markUnread: () => false},
    bots: {
      all: () => bots,
      ofThread: (id: string) => bots.find(b => b.threadId === id),
      ofProject: (id: string) => bots.find(b => b.projectId === id),
    },
    broadcastWorkspace: () => {},
    threadRoutines,
    startTurn: (threadId: string, m: {text: string}) => {
      if (opts.failStart) throw new Error('No key for that model.');
      started.push({threadId, text: m.text});
    },
    threads: {
      status: () => 'idle',
      peekEvents: async (id: string) => events.get(id) ?? [],
      cachedEvents: (id: string) => events.get(id) ?? [],
      discard: () => {},
    },
  } as unknown as AppContext;

  return {
    ctx,
    repo,
    store,
    app,
    docs,
    parent,
    started,
    queued,
    events,
    scout,
    threadRoutines,
    host: threadStarterHost(ctx, parent.id),
  };
}

test('a new thread runs where this one does by default, and can go to any project; checkouts go by their default branch', async () => {
  const {host, app, docs} = await setup();
  const plan = await host.plan({
    title: 'Write notes',
    prompt: 'Draft the notes.',
  });

  assert.equal(plan.projectId, app.id);
  assert.equal(plan.worktreeId, null);
  assert.equal(plan.placement, 'local');
  assert.deepEqual(
    plan.places.map(p => `${p.projectName}/${p.name}`),
    ['App/main', 'Docs/Project folder'],
  );

  const elsewhere = await host.plan({title: 't', prompt: 'p', project: 'docs'});
  assert.equal(elsewhere.projectId, docs.id);
  await assert.rejects(
    async () => host.plan({title: 't', prompt: 'p', project: 'Nope'}),
    /no workspace called Nope/,
  );
});

test('starting a thread makes it with the planned id, links it to its parent and sends the prompt', async () => {
  const {host, store, parent, started} = await setup();
  const plan = await host.plan({
    title: 'Write notes',
    prompt: 'Draft the notes.',
  });

  const text = await host.start({domain: 'thread', ...plan});

  const child = store.thread(plan.threadId);
  assert.ok(child);
  assert.equal(child.startedBy, parent.id);
  assert.equal(child.title, 'Write notes');
  assert.equal(child.modelId, 'model-1');
  assert.deepEqual(started, [
    {threadId: plan.threadId, text: 'Draft the notes.'},
  ]);

  assert.match(text, /Started the thread "Write notes"/);
  await assert.rejects(
    async () => host.start({domain: 'thread', ...plan}),
    /already been started/,
  );
});

test('a started thread is reported as the work of an agent, or of the bot that started it', async () => {
  for (const asBot of [false, true]) {
    const {host, store} = await setup({asBot});
    const sources: string[] = [];
    store.onCreated = (_, source) => sources.push(source);
    const plan = await host.plan({title: 't', prompt: 'p', project: 'App'});
    await host.start({domain: 'thread', ...plan});
    assert.deepEqual(sources, [asBot ? 'bot' : 'agent']);
  }
});

test("a new thread runs on this thread's model, effort and context window unless asked for others", async () => {
  const {host, store, parent} = await setup();
  store.updateThread(parent.id, {effort: 'low', contextLimit: 150_000});

  const same = await host.plan({title: 'Same', prompt: 'p'});
  assert.equal(same.modelId, 'model-1');
  assert.equal(same.effort, 'low');
  assert.equal(same.contextLimit, 150_000);

  // Another model keeps the effort and window it can.
  const opus = await host.plan({title: 'Opus', prompt: 'p', model: 'opus'});
  assert.equal(opus.modelId, 'model-2');
  assert.equal(opus.modelName, 'Opus');
  assert.equal(opus.effort, 'low');
  assert.equal(opus.contextLimit, 150_000);

  const asked = await host.plan({
    title: 'Opus max',
    prompt: 'p',
    model: 'Opus',
    effort: 'MAX',
    contextLimit: 600_000,
  });

  assert.equal(asked.effort, 'max');
  assert.equal(asked.contextLimit, 600_000);

  await host.start({domain: 'thread', ...asked});
  const child = store.thread(asked.threadId)!;
  assert.equal(child.modelId, 'model-2');
  assert.equal(child.effort, 'max');
  assert.equal(child.contextLimit, 600_000);

  // Sonnet has no "max", and its window is smaller.
  await assert.rejects(
    async () => host.plan({title: 't', prompt: 'p', effort: 'max'}),
    /offers low, medium, high effort/,
  );

  await assert.rejects(
    async () => host.plan({title: 't', prompt: 'p', contextLimit: 600_000}),
    /can't exceed/,
  );

  await assert.rejects(
    async () => host.plan({title: 't', prompt: 'p', model: 'gemini'}),
    /No enabled model matches/,
  );
});

test('a place that is not offered is refused', async () => {
  const {host} = await setup();
  const plan = await host.plan({title: 't', prompt: 'p'});
  await assert.rejects(
    async () => host.start({domain: 'thread', ...plan, worktreeId: 'gone'}),
    /isn't there anymore/,
  );
});

test('with a branch, the thread starts in a new worktree cut from the default branch', async () => {
  const {host, store, app, repo, started} = await setup();
  git(repo, 'switch', '-q', '-c', 'spike');

  const plan = await host.plan({
    title: 'Login fix',
    prompt: 'Fix login.',
    branch: 'fix/login',
  });

  assert.deepEqual(plan.newWorktree, {branch: 'fix/login', base: 'main'});
  assert.equal(plan.worktreeId, null);
  // Nothing is made until the user approves.
  assert.equal(store.project(app.id)!.worktrees?.length ?? 0, 0);

  const text = await host.start({domain: 'thread', ...plan});
  const [made] = store.project(app.id)!.worktrees!;
  assert.ok(made);
  assert.equal(made.repos[0]!.branch, 'fix/login');
  assert.ok(existsSync(made.repos[0]!.path));
  const child = store.thread(plan.threadId)!;
  assert.equal(child.worktreeId, made.id);
  // Spawned in a new worktree/branch: detached from the spawning thread.
  assert.equal(child.startedBy, undefined);
  assert.deepEqual(started, [{threadId: plan.threadId, text: 'Fix login.'}]);
  assert.match(text, /a new worktree on fix\/login, cut from main/);
  assert.match(text, /runs detached/);
  assert.equal(await host.check(), "This thread hasn't started any threads.");
});

test('with a branch, from picks the base; a taken or unknown branch is refused when planned', async () => {
  const {host, repo} = await setup();
  git(repo, 'branch', 'taken');

  const plan = await host.plan({
    title: 't',
    prompt: 'p',
    branch: 'fix/a',
    from: 'taken',
  });

  assert.equal(plan.newWorktree?.base, 'taken');
  await assert.rejects(
    async () => host.plan({title: 't', prompt: 'p', branch: 'taken'}),
    /a branch called taken already/,
  );

  await assert.rejects(
    async () =>
      host.plan({title: 't', prompt: 'p', branch: 'fix/b', from: 'nope'}),
    /no branch called nope/,
  );
});

test('with existing: true, the thread starts in a new worktree on an existing branch', async () => {
  const {host, store, app, repo, started} = await setup();
  git(repo, 'branch', 'stack/1-split');

  const plan = await host.plan({
    title: 'Split files',
    prompt: 'Review stack/1-split.',
    branch: 'stack/1-split',
    existing: true,
  });

  assert.deepEqual(plan.newWorktree, {
    branch: 'stack/1-split',
    base: null,
    existing: true,
  });

  assert.equal(plan.worktreeId, null);

  const text = await host.start({domain: 'thread', ...plan});
  const [made] = store.project(app.id)!.worktrees!;
  assert.ok(made);
  assert.equal(made.repos[0]!.branch, 'stack/1-split');
  assert.ok(existsSync(made.repos[0]!.path));
  const child = store.thread(plan.threadId)!;
  assert.equal(child.worktreeId, made.id);
  assert.equal(child.startedBy, undefined);
  assert.deepEqual(started, [
    {threadId: plan.threadId, text: 'Review stack/1-split.'},
  ]);

  assert.match(text, /a new worktree on stack\/1-split/);
  assert.doesNotMatch(text, /cut from/);
  assert.match(text, /runs detached/);

  await assert.rejects(
    async () =>
      host.plan({
        title: 't',
        prompt: 'p',
        branch: 'stack/missing',
        existing: true,
      }),
    /no branch called stack\/missing/,
  );
});

test('a new worktree goes again when its thread cannot start', async () => {
  const {host, store, app, repo} = await setup({failStart: true});
  const plan = await host.plan({title: 't', prompt: 'p', branch: 'fix/c'});
  await assert.rejects(
    async () => host.start({domain: 'thread', ...plan}),
    /No key/,
  );

  assert.equal(store.project(app.id)!.worktrees?.length ?? 0, 0);
  assert.equal(store.thread(plan.threadId), undefined);
  assert.equal(git(repo, 'branch', '--list', 'fix/c'), '');
});

test('rolling back a failed start on an existing branch keeps the branch intact', async () => {
  const {host, store, app, repo} = await setup({failStart: true});
  git(repo, 'branch', 'stack/keep-me');

  const plan = await host.plan({
    title: 't',
    prompt: 'p',
    branch: 'stack/keep-me',
    existing: true,
  });

  await assert.rejects(
    async () => host.start({domain: 'thread', ...plan}),
    /No key/,
  );

  assert.equal(store.project(app.id)!.worktrees?.length ?? 0, 0);
  assert.equal(store.thread(plan.threadId), undefined);
  assert.match(
    git(repo, 'branch', '--list', 'stack/keep-me'),
    /stack\/keep-me/,
  );
});

test('check reports only the threads this one started, with what they last wrote', async () => {
  const {host, store, app, events} = await setup();
  assert.equal(await host.check(), "This thread hasn't started any threads.");

  const plan = await host.plan({title: 'Write notes', prompt: 'Draft.'});
  await host.start({domain: 'thread', ...plan});
  events.set(plan.threadId, [
    {type: 'turn.started'},
    {type: 'assistant.delta', text: 'Notes are in NOTES.md.'},
    {type: 'turn.finished', status: 'completed'},
  ] as unknown as CoreEvent[]);

  assert.equal(
    await host.check(),
    `- Write notes (id ${plan.threadId}): finished. Last wrote: Notes are in NOTES.md.`,
  );

  assert.match(
    await host.check(plan.threadId),
    /What it last wrote:\nNotes are in NOTES\.md\./,
  );

  const other = store.createThread(app.id, 'Unrelated');
  await assert.rejects(
    async () => host.check(other.id),
    /didn't start a thread/,
  );
});

test('a regular thread can list and message other user threads (without reporting back), and cannot message bots or private bot threads', async () => {
  const {host, store, app, parent, queued, scout} = await setup();
  const notes = store.createThread(app.id, 'Release notes', 'model-1');
  const secret = store.createThread(
    app.id,
    'Scout scratch',
    'model-1',
    undefined,
    'local',
    {privateTo: 'bot-scout'},
  );

  const listed = host.list!();
  assert.match(listed, new RegExp(`Release notes \\(id ${notes.id}\\)`));
  // Never lists itself, bots, or a bot's private threads.
  assert.doesNotMatch(listed, new RegExp(parent.id));
  assert.doesNotMatch(listed, /Scout|Mira/);
  assert.doesNotMatch(listed, new RegExp(secret.id));

  const planned = await host.planMessage!(notes.id, 'Add the June fixes.');
  assert.equal(planned.threadId, notes.id);
  assert.equal(planned.title, 'Release notes');
  assert.equal(planned.prompt, 'Add the June fixes.');

  const text = await host.message!(notes.id, 'Add the June fixes.');
  assert.match(text, /doesn't report back/);
  // It says which thread sent it: to the agent in its text, and to the app in its intent, for a way back.
  assert.deepEqual(queued, [
    {
      threadId: notes.id,
      text: `[From the thread "${parent.title}" (id ${parent.id})] Add the June fixes.`,
      intent: {kind: 'thread', threadId: parent.id, title: parent.title},
      // Outside a project it goes in the thread's normal queue, as before.
      via: 'regular',
    },
  ]);

  assert.equal(stripHandoff(queued[0]!.text), 'Add the June fixes.');

  await assert.rejects(
    async () => host.planMessage!(scout.threadId, 'hi'),
    /bot's conversation/,
  );

  await assert.rejects(
    async () => host.planMessage!(secret.id, 'hi'),
    /no thread/,
  );

  await assert.rejects(
    async () => host.planMessage!(parent.id, 'hi'),
    /this conversation/,
  );
});

test("a message to a busy thread tells the sender it waits in that thread's queue", async () => {
  const {host, store, app} = await setup({busy: true});
  const notes = store.createThread(app.id, 'Release notes', 'model-1');

  const text = await host.message!(notes.id, 'Add the June fixes.');
  assert.match(text, /^Queued it for "Release notes"/);
  assert.match(text, /once its current turn ends/);
});

test("no thread starts in a bot's place: a bot names one of the user's projects", async () => {
  const {host, app} = await setup({asBot: true});
  await assert.rejects(
    async () => host.plan({title: 't', prompt: 'p'}),
    /Name the project to start it in\. Projects: App, Docs\./,
  );

  await assert.rejects(
    async () => host.plan({title: 't', prompt: 'p', project: 'Scout'}),
    /no workspace called Scout/,
  );

  const plan = await host.plan({title: 't', prompt: 'p', project: 'app'});
  assert.equal(plan.projectId, app.id);
  assert.deepEqual(
    plan.places.map(p => p.projectName),
    ['App', 'Docs'],
  );
});

test("a bot lists the user's threads and sends one work, whose answer comes back to it; never a bot's conversation", async () => {
  const {host, store, app, queued, scout} = await setup({asBot: true});
  const notes = store.createThread(app.id, 'Release notes', 'model-1');

  const listed = host.list!();
  assert.match(
    listed,
    new RegExp(`Release notes \\(id ${notes.id}\\), in App: idle`),
  );

  assert.doesNotMatch(listed, /Scout|Mira/);
  assert.match(host.list!('docs'), /no threads in Docs/);

  const text = await host.message!(notes.id, 'Add the June fixes.');
  assert.match(text, /answer arrives as a new message/);
  assert.deepEqual(queued, [
    {
      threadId: notes.id,
      text: 'Add the June fixes.',
      intent: {kind: 'task', fromId: 'bot-mira', fromName: 'Mira'},
      via: 'bot',
    },
  ]);

  await assert.rejects(
    async () => host.message!(scout.threadId, 'hi'),
    /message_bot/,
  );

  await assert.rejects(async () => host.message!('nope', 'hi'), /no thread/);
});

test("a bot's own thread is kept to it; one the user asked for is theirs", async () => {
  const {host, store, app} = await setup({asBot: true});
  const own = await host.plan({title: 'Scratch', prompt: 'p', project: 'app'});
  await host.start({domain: 'thread', ...own, private: true});
  assert.equal(store.thread(own.threadId)!.privateTo, 'bot-mira');

  const asked = await host.plan({title: 'Asked', prompt: 'p', project: 'app'});
  await host.start({domain: 'thread', ...asked});
  assert.equal(store.thread(asked.threadId)!.privateTo, undefined);

  // It lists its own; another bot's own threads aren't its business.
  const scouts = store.createThread(
    app.id,
    'Scout scratch',
    'model-1',
    undefined,
    'local',
    {
      privateTo: 'bot-scout',
    },
  );

  const listed = host.list!();
  assert.match(listed, /Scratch/);
  assert.match(listed, /Asked/);
  assert.doesNotMatch(listed, new RegExp(scouts.id));
});

test('only a bot keeps a thread to itself', async () => {
  const {host, store} = await setup();
  const plan = await host.plan({title: 't', prompt: 'p'});
  await host.start({domain: 'thread', ...plan, private: true});
  assert.equal(store.thread(plan.threadId)!.privateTo, undefined);
});

test("a bot's thread that appears in a project inherits the project's permissions, not the bot's", async () => {
  const {host, store} = await setup({
    asBot: true,
    appPolicy: 'yolo',
    appNetwork: 'full',
    parentPolicy: 'ask', // The bot configuration wins over a stale conversation.
    parentNetwork: 'off',
  });

  // Visible in the project (for_user: true -> not private): gets the project's/app's permissions.
  const visible = await host.plan({
    title: 'Visible',
    prompt: 'p',
    project: 'app',
  });

  await host.start({domain: 'thread', ...visible});
  assert.equal(store.thread(visible.threadId)!.policy, 'yolo');
  assert.equal(store.thread(visible.threadId)!.network, 'full');
  assert.equal(store.thread(visible.threadId)?.mcpServers, undefined);

  // Private bot working thread: keeps the bot's own permissions.
  const scratch = await host.plan({
    title: 'Scratch',
    prompt: 'p',
    project: 'app',
  });

  await host.start({domain: 'thread', ...scratch, private: true});
  assert.equal(store.thread(scratch.threadId)!.policy, 'read-only');
  assert.equal(store.thread(scratch.threadId)!.network, 'off');
  assert.deepEqual(store.thread(scratch.threadId)?.mcpServers, ['slack']);
});

test('spawning a thread in another existing worktree or project leaves it detached, while a bot stays linked', async () => {
  const {host, store, app, docs, repo} = await setup();
  // Add an existing worktree to app.
  store.addWorktree(app.id, {
    id: 'wt-other',
    createdAt: Date.now(),
    repos: [
      {repoRoot: repo, path: repo, branch: 'feat/other', baseBranch: 'main'},
    ],
  });

  const plan = await host.plan({title: 'Other WT', prompt: 'p'});
  const wtText = await host.start({
    domain: 'thread',
    ...plan,
    worktreeId: 'wt-other',
  });

  assert.equal(store.thread(plan.threadId)!.worktreeId, 'wt-other');
  assert.equal(store.thread(plan.threadId)!.startedBy, undefined);
  assert.match(wtText, /runs detached/);

  const otherProjPlan = await host.plan({
    title: 'Docs task',
    prompt: 'p',
    project: docs.name,
  });

  await host.start({domain: 'thread', ...otherProjPlan});
  assert.equal(store.thread(otherProjPlan.threadId)!.projectId, docs.id);
  assert.equal(store.thread(otherProjPlan.threadId)!.startedBy, undefined);

  // A bot lives in its own place, so threads it hands off into a project/worktree stay linked to it.
  const botSetup = await setup({asBot: true});
  const botPlan = await botSetup.host.plan({
    title: 'Bot fix',
    prompt: 'p',
    project: 'app',
    branch: 'fix/bot',
  });

  await botSetup.host.start({domain: 'thread', ...botPlan});
  assert.equal(
    botSetup.store.thread(botPlan.threadId)!.startedBy,
    botSetup.parent.id,
  );
});

test('a non-bot thread still passes its own permissions to threads it starts', async () => {
  const {host, store} = await setup({
    appPolicy: 'yolo',
    appNetwork: 'full',
    parentPolicy: 'ask',
    parentNetwork: 'off',
  });

  const plan = await host.plan({title: 'Child', prompt: 'p'});
  await host.start({domain: 'thread', ...plan});
  assert.equal(store.thread(plan.threadId)!.policy, 'ask');
  assert.equal(store.thread(plan.threadId)!.network, 'off');
});

test("a thread started during a bot's work remembers it, even detached in another project", async () => {
  const {host, store, parent, events, docs} = await setup();

  const start = async (title: string) => {
    const plan = await host.plan({title, prompt: 'p', project: docs.name});
    await host.start({domain: 'thread', ...plan});

    return store.thread(plan.threadId)!;
  };

  assert.equal((await start('Mine')).fromBot, undefined);

  events.set(parent.id, [
    {
      type: 'turn.started',
      intent: {kind: 'task', fromId: 'bot-mira', fromName: 'Mira'},
    } as CoreEvent,
  ]);

  const child = await start('For Mira');
  assert.equal(child.startedBy, undefined);
  assert.equal(child.fromBot, true);

  // And so do the ones a thread like that starts.
  events.clear();
  store.updateThread(parent.id, {privateTo: 'bot-mira'});
  assert.equal((await start('Nested')).fromBot, true);
});

test('planUpdate and update rename and archive/unarchive a thread', async () => {
  const {host, store, app} = await setup();
  const peer = store.createThread(app.id, 'Old title', 'model-1');

  // Rename + archive peer
  const plan = await host.planUpdate!({
    threadId: peer.id,
    title: 'New title',
    archived: true,
  });

  assert.equal(plan.title, 'New title');
  assert.equal(plan.archived, true);
  assert.equal(plan.changes?.length, 2);

  const out = await host.update!({
    domain: 'thread',
    action: 'update',
    ...plan,
  });

  assert.match(out, /Updated thread "New title"/);
  assert.equal(store.thread(peer.id)?.title, 'New title');
  assert.ok(store.thread(peer.id)?.archivedAt);

  // No-op is refused
  assert.throws(
    () =>
      host.planUpdate!({threadId: peer.id, title: 'New title', archived: true}),
    /Nothing would change/,
  );

  // Unarchive peer
  const restore = await host.planUpdate!({threadId: peer.id, archived: false});
  await host.update!({domain: 'thread', action: 'update', ...restore});
  assert.equal(store.thread(peer.id)?.archivedAt, undefined);
});

test('update archiving a thread also archives its subthreads', async () => {
  const {host, store, app} = await setup();
  const root = store.createThread(app.id, 'Root', 'model-1');
  const child = store.createThread(
    app.id,
    'Child',
    'model-1',
    undefined,
    'local',
    {
      startedBy: root.id,
    },
  );

  const grandchild = store.createThread(
    app.id,
    'Grandchild',
    'model-1',
    undefined,
    'local',
    {startedBy: child.id},
  );

  const unrelated = store.createThread(app.id, 'Unrelated', 'model-1');

  const plan = await host.planUpdate!({threadId: root.id, archived: true});
  await host.update!({domain: 'thread', action: 'update', ...plan});

  assert.ok(store.thread(root.id)?.archivedAt);
  assert.ok(store.thread(child.id)?.archivedAt);
  assert.ok(store.thread(grandchild.id)?.archivedAt);
  assert.equal(store.thread(unrelated.id)?.archivedAt, undefined);
});

test('a reminder in minutes on another thread is fixed to a time on the card, and that is what is approved', async () => {
  const {host, store, app} = await setup();
  const notes = store.createThread(app.id, 'Release notes', 'model-1');
  const before = Date.now();
  const plan = host.planSchedule!({
    threadId: notes.id,
    prompt: 'Look again',
    schedule: {kind: 'once', inMinutes: 2},
  });

  assert.ok(plan);
  assert.equal(plan.schedule?.kind, 'once');
  // The card's line and the proposal's schedule are the same minute, two from now (rounded up).
  assert.equal(plan.changes?.[0]?.after, describeSchedule(plan.schedule!));
  const at = nextRunAt(plan.schedule!, before - 60_000)!;
  assert.ok(at >= before + 2 * 60_000 && at <= before + 3 * 60_000);
  // This thread's own needs no card.
  assert.equal(
    host.planSchedule!({prompt: 'x', schedule: {kind: 'once', inMinutes: 2}}),
    null,
  );
});

test('a full thread is refused when a schedule on it is planned, before any card; changing or removing one still asks', async () => {
  const {host, store, app, threadRoutines} = await setup();
  const full = store.createThread(app.id, 'Latency spike', 'model-1');
  for (let i = 0; i < MAX_THREAD_ROUTINES; i++)
    threadRoutines.save(full.id, {
      prompt: `n${i}`,
      schedule: {kind: 'hourly', minute: i},
    });

  assert.throws(
    () =>
      host.planSchedule!({
        threadId: full.id,
        prompt: 'One more',
        schedule: {kind: 'daily', time: '10:00'},
      }),
    /at most 20 schedules/,
  );

  const [first] = threadRoutines.list(full.id);
  const change = host.planSchedule!({
    threadId: full.id,
    id: first!.id,
    prompt: 'Changed',
  });

  assert.equal(change?.changes?.[0]?.label, 'Change schedule');
  const remove = host.planSchedule!({
    threadId: full.id,
    id: first!.id,
    remove: true,
  });

  assert.equal(remove?.changes?.[0]?.label, 'Remove schedule');
});

async function coordinator(workspace: 'app' | 'docs' = 'app') {
  const fixture = await setup();
  const {store, ctx} = fixture;
  const app = fixture[workspace];
  const group = {
    id: 'release',
    name: 'Release',
    description: '',
    notes: '',
    worktreeIds: [],
    issueIds: [],
    linearProjectIds: [],
  };

  store.saveWorkspaceGroup(app.id, group);
  const parent = store.createThread(
    app.id,
    'Coordinate',
    'model-1',
    undefined,
    'local',
    {orchestratorGroupId: group.id},
  );

  return {...fixture, group, parent, host: threadStarterHost(ctx, parent.id)};
}

test('an orchestrator can check and message existing project threads without delegation privileges', async () => {
  const {host, store, ctx, docs, app, parent, group, queued, scout} =
    await coordinator('docs');

  const member = {workspaceGroupId: group.id};
  const {id} = store.createThread(
    docs.id,
    'Notes',
    'model-1',
    undefined,
    'local',
    member,
  );

  assert.match(await host.check(id), /Notes/);
  assert.doesNotMatch(await host.check(), /Notes/);
  const plan = await host.planMessage!(id, 'Update notes');
  assert.equal(plan.orchestratorGroupId, undefined);
  assert.equal(host.autoReplyGroup?.(id), undefined);
  await host.message!(id, plan.prompt, plan.orchestratorGroupId);
  assert.equal(queued[0]?.threadId, id);
  // An orchestrator's message waits for the user like a bot's, and still says which thread sent it.
  assert.equal(queued[0]?.via, 'bot');
  assert.deepEqual(queued[0]?.intent, {
    kind: 'thread',
    threadId: parent.id,
    title: 'Coordinate',
  });

  const peer = threadStarterHost(ctx, id);
  await assert.rejects(
    async () => peer.planMessage!(parent.id, 'reply'),
    /not an active/,
  );

  const checking = host.check(id);
  store.moveThreadToGroup(docs.id, 'default', id);
  await assert.rejects(async () => checking, /not an active/);
  store.saveWorkspaceGroup(app.id, group);
  const other = store.createThread(
    app.id,
    'Other',
    'model-1',
    undefined,
    'local',
    member,
  );

  const hidden = [
    {automationId: 'run'},
    {privateTo: scout.id},
    {fromBot: true},
    {reviewOf: id},
    {},
  ].map(
    opts =>
      store.createThread(docs.id, 'Hidden', 'model-1', undefined, 'local', {
        ...member,
        ...opts,
      }).id,
  );

  store.updateThreads([hidden.at(-1)!], {archivedAt: Date.now()});

  for (const target of [id, parent.id, other.id, scout.threadId, ...hidden]) {
    await assert.rejects(async () => host.check(target), /not an active/);
    await assert.rejects(
      async () => host.planMessage!(target, plan.prompt),
      /not an active/,
    );

    await assert.rejects(
      async () => host.message!(target, plan.prompt),
      /not an active/,
    );
  }

  assert.equal(queued.length, 1);
});

test('plain folder delegates without Git and stops sharing after the child moves', async () => {
  const {host, ctx, docs, parent, group, store, events, queued} =
    await coordinator('docs');

  const input = {title: 'Draft notes', prompt: 'Write notes.'};
  const plan = {domain: 'thread' as const, ...(await host.plan(input))};
  assert.equal(plan.newWorktree, undefined);
  assert.equal(plan.worktreeId, null);
  assert.equal(plan.places.length, 1);
  await assert.rejects(async () => host.start(plan, true), /no longer allowed/);
  await assert.rejects(
    async () =>
      host.start({...plan, newWorktree: {branch: 'redirect', base: null}}),
    /no longer allowed/,
  );

  store.setProjectOrchestration(docs.id, group.id, {
    askBeforeStart: false,
    autoReplies: true,
  });

  await host.start(plan, true);
  const id = plan.threadId;
  assert.equal(store.thread(id)?.workspaceGroupId, group.id);
  assert.equal(store.thread(id)?.worktreeId, null);
  assert.equal(host.autoReplyGroup?.(id), group.id);
  assert.match(
    await projectOrchestratorContext(ctx, parent.id),
    new RegExp(id),
  );

  events.set(id, [
    {
      type: 'turn.started',
      intent: {kind: 'thread', threadId: parent.id, title: 'Orchestrator'},
    },
    {type: 'assistant.delta', text: 'Notes ready.'},
    {type: 'turn.finished', status: 'completed'},
  ] as unknown as CoreEvent[]);

  await reportChildOutcome(ctx, id);
  assert.equal(queued[0]?.threadId, parent.id);
  assert.match(queued[0]!.text, /Notes ready/);
  assert.equal(queued[0]?.via, 'bot');
  const child = threadStarterHost(ctx, id);
  const reply = await child.planMessage!(parent.id, 'More notes');
  store.moveThreadToGroup(docs.id, 'default', id);
  assert.equal(host.autoReplyGroup?.(id), undefined);
  assert.doesNotMatch(
    await projectOrchestratorContext(ctx, parent.id),
    new RegExp(id),
  );

  await assert.rejects(async () => host.check(id), /not an active/);
  await assert.rejects(
    async () =>
      child.message!(parent.id, reply.prompt, reply.orchestratorGroupId),
    /not an active/,
  );

  await reportChildOutcome(ctx, id);
  assert.equal(queued.length, 1);
});

test('orchestrator starts each child linked in a separate group worktree before the first turn', async () => {
  const {host, ctx, store, app, group, parent, started} = await coordinator();
  const start = ctx.startTurn;

  ctx.startTurn = (...args) => {
    const t = store.thread(args[0])!;
    assert.equal(t.startedBy, parent.id);
    assert.ok(
      store
        .project(app.id)
        ?.groups?.find(g => g.id === group.id)
        ?.worktreeIds.includes(t.worktreeId!),
    );

    return start(...args);
  };

  const input = {title: 'Check', prompt: 'Run checks.'};
  await assert.rejects(
    async () => host.plan({...input, project: 'Docs'}),
    /own workspace/,
  );

  await assert.rejects(
    async () => host.plan({...input, branch: 'main', existing: true}),
    /new branch/,
  );

  const a = await host.plan({...input, branch: 'check/a'});
  const b = await host.plan({...input, branch: 'check/b'});
  assert.ok(a.newWorktree);
  assert.deepEqual(a.places, []);
  await host.start({domain: 'thread', ...a});
  await host.start({domain: 'thread', ...b});
  assert.notEqual(
    store.thread(a.threadId)?.worktreeId,
    store.thread(b.threadId)?.worktreeId,
  );

  assert.match(started[0]!.text, new RegExp(parent.id));
  const worktree = store.thread(a.threadId)!.worktreeId!;
  const existing = store.createThread(app.id, 'Existing', 'model-1', worktree);
  const message = await host.planMessage!(existing.id, 'Update');
  assert.equal(message.orchestratorGroupId, undefined);
  assert.equal(host.autoReplyGroup?.(existing.id), undefined);
  assert.match(await host.check(existing.id), /Existing/);
  const child = threadStarterHost(ctx, a.threadId);
  assert.equal(host.autoReplyGroup?.(a.threadId), group.id);
  assert.equal(child.autoReplyGroup?.(parent.id), group.id);
  assert.equal(child.autoReplyGroup?.(b.threadId), undefined);
  store.saveWorkspaceGroup(app.id, {
    ...group,
    orchestration: {askBeforeStart: true, autoReplies: false},
  });

  assert.equal(child.autoReplyGroup?.(parent.id), undefined);
  store.saveWorkspaceGroup(app.id, {
    ...group,
    orchestration: {askBeforeStart: true, autoReplies: true},
  });

  store.moveWorktreesToGroup(app.id, 'default', [
    store.thread(a.threadId)!.worktreeId!,
  ]);

  await assert.rejects(async () => host.check(existing.id), /not an active/);
  await assert.rejects(
    async () => host.message!(existing.id, message.prompt),
    /not an active/,
  );

  await assert.rejects(async () => host.check(a.threadId), /not an active/);
  await assert.rejects(
    async () => host.message?.(a.threadId, 'Status?'),
    /not an active/,
  );

  assert.equal(host.autoReplyGroup?.(a.threadId), undefined);
  assert.equal(child.autoReplyGroup?.(parent.id), undefined);
});

const finishedTurn = (parentId: string, answer: string, status = 'completed') =>
  [
    {
      type: 'turn.started',
      intent: {kind: 'thread', threadId: parentId, title: 'Orchestrator'},
    },
    {type: 'assistant.delta', text: answer},
    {type: 'turn.finished', status},
  ] as unknown as CoreEvent[];

test('in a Git workspace an orchestrator starts a child without a branch on the main checkout, in its project', async () => {
  const {host, ctx, store, app, repo, group, parent, started, events, queued} =
    await coordinator();

  const plan = await host.plan({title: 'Research', prompt: 'Read the code.'});
  assert.equal(plan.newWorktree, undefined);
  assert.equal(plan.worktreeId, null);
  assert.equal(plan.orchestratorGroupId, group.id);
  // The one place offered is the main checkout, by its default branch: what the card names.
  assert.deepEqual(
    plan.places.map(p => [p.worktreeId, p.name]),
    [[null, 'main']],
  );

  const said = await host.start({domain: 'thread', ...plan});
  assert.match(said, /in main \(no worktree\)/);
  const id = plan.threadId;
  const child = store.thread(id)!;
  assert.equal(child.worktreeId, null);
  assert.equal(child.workspaceGroupId, group.id);
  assert.equal(child.startedBy, parent.id);
  assert.match(started[0]!.text, new RegExp(parent.id));
  // No worktree and no branch were made for it.
  assert.equal(store.project(app.id)?.worktrees?.length ?? 0, 0);
  assert.equal(git(repo, 'branch', '--format=%(refname:short)'), 'main');
  assert.equal(git(repo, 'worktree', 'list').split('\n').length, 1);

  // It is a member of the project: listed, checked, messaged, and its replies are automatic.
  const context = await projectOrchestratorContext(ctx, parent.id);
  assert.match(context, new RegExp(id));
  assert.match(
    context,
    /Do not start children in the main checkout unless the user explicitly asks/,
  );

  assert.match(await host.check(id), /Research/);
  assert.equal(host.autoReplyGroup?.(id), group.id);
  assert.match(
    await host.message!(id, 'Also read the tests.'),
    /Sent the message to Research/,
  );

  assert.equal(queued.at(-1)?.via, 'bot');

  // A thread the user keeps in the same checkout, outside the project, is not.
  const outside = store.createThread(app.id, 'Mine', 'model-1');
  await assert.rejects(async () => host.check(outside.id), /not an active/);

  // Its report reaches the orchestrator, through the queue that waits for the user, with a link to the child.
  queued.length = 0;
  events.set(id, finishedTurn(parent.id, 'The parser is in src/parse.ts.'));
  await reportChildOutcome(ctx, id);
  assert.equal(queued.length, 1);
  assert.equal(queued[0]?.threadId, parent.id);
  assert.equal(queued[0]?.via, 'bot');
  assert.deepEqual(queued[0]?.intent, {
    kind: 'thread',
    threadId: id,
    title: 'Research',
  });

  assert.equal(
    stripHandoff(queued[0]!.text),
    'The parser is in src/parse.ts.\n\n' +
      `Continue in the child thread: [Research](werk://thread/${id})`,
  );

  // A long answer is cut at the cap, and still ends with the link. A failed turn says so, with the link.
  events.set(id, finishedTurn(parent.id, 'x'.repeat(5000)));
  await reportChildOutcome(ctx, id);
  const long = stripHandoff(queued[1]!.text);
  assert.ok(long.startsWith('x'.repeat(4000) + '…\n\n'));
  assert.ok(long.endsWith(`[Research](werk://thread/${id})`));
  events.set(id, finishedTurn(parent.id, 'Half done', 'failed'));
  await reportChildOutcome(ctx, id);
  assert.match(queued[2]!.text, /The delegated turn failed/);
  assert.match(queued[2]!.text, new RegExp(`werk://thread/${id}\\)$`));

  // The user's own follow-up there, a turn they stopped, and one with automatic replies off report nothing.
  for (const turn of [
    [
      {type: 'turn.started'},
      {type: 'assistant.delta', text: 'Private'},
      {type: 'turn.finished', status: 'completed'},
    ] as unknown as CoreEvent[],
    finishedTurn(parent.id, 'Stopped', 'cancelled'),
  ]) {
    events.set(id, turn);
    await reportChildOutcome(ctx, id);
  }

  store.setProjectOrchestration(app.id, group.id, {
    askBeforeStart: true,
    autoReplies: false,
  });

  events.set(id, finishedTurn(parent.id, 'Quiet'));
  await reportChildOutcome(ctx, id);
  assert.equal(queued.length, 3);
  store.setProjectOrchestration(app.id, group.id, {
    askBeforeStart: true,
    autoReplies: true,
  });

  // Next to it, a child that changes code gets its worktree: exactly one is made, and it joins the project.
  const fix = await host.plan({
    title: 'Fix',
    prompt: 'Fix it.',
    branch: 'fix/it',
  });

  await host.start({domain: 'thread', ...fix});
  const tree = store.thread(fix.threadId)!.worktreeId!;
  assert.deepEqual(
    store.project(app.id)?.worktrees?.map(w => w.id),
    [tree],
  );

  assert.deepEqual(
    store.project(app.id)?.groups?.find(g => g.id === group.id)?.worktreeIds,
    [tree],
  );

  assert.equal(store.thread(fix.threadId)?.workspaceGroupId, undefined);
  assert.equal(git(repo, 'worktree', 'list').split('\n').length, 2);
  assert.match(
    await projectOrchestratorContext(ctx, parent.id),
    new RegExp(fix.threadId),
  );

  // Moved out of the project, the branchless child is no longer the orchestrator's to reach.
  store.moveThreadToGroup(app.id, 'default', id);
  await assert.rejects(async () => host.check(id), /not an active/);
  assert.equal(host.autoReplyGroup?.(id), undefined);
  events.set(id, finishedTurn(parent.id, 'Late'));
  await reportChildOutcome(ctx, id);
  assert.equal(queued.length, 3);
});

test('a new Orchestrator conversation archives the old one, keeps its settings and takes over its children', async () => {
  const {host, ctx, store, app, group, parent, events, queued} =
    await coordinator();

  store.updateThread(parent.id, {effort: 'high'});
  const plan = await host.plan({title: 'Research', prompt: 'Read the code.'});
  await host.start({domain: 'thread', ...plan});
  const child = plan.threadId;
  // A child archived before the switch stays with the conversation that started it.
  const done = await host.plan({title: 'Done', prompt: 'Finished long ago.'});
  await host.start({domain: 'thread', ...done});
  store.updateThread(done.threadId, {archivedAt: 1});

  let status = 'running';
  let starting = false;
  const cleared: string[] = [];
  Object.assign(ctx, {
    activate: store.setActive.bind(store),
    isStartingTurn: () => starting,
    queue: {...ctx.queue, clear: (id: string) => cleared.push(id)},
    threads: {
      ...ctx.threads,
      status: (id: string) => (id === parent.id ? status : 'idle'),
      stopJobs() {},
    },
  });

  const api = projectHandlers(ctx);

  // Refused while the Orchestrator works, waits on a card or is starting a turn: nothing changes.
  for (const busy of ['running', 'waiting', 'starting']) {
    status = busy === 'starting' ? 'idle' : busy;
    starting = busy === 'starting';
    await assert.rejects(
      async () => api.newProjectOrchestrator(app.id, group.id),
      /still working or waiting/,
    );
  }

  assert.equal(store.thread(parent.id)?.archivedAt, undefined);
  assert.equal(store.thread(child)?.startedBy, parent.id);
  status = 'idle';
  starting = false;

  const fresh = await api.newProjectOrchestrator(app.id, group.id);
  assert.notEqual(fresh, parent.id);
  // The old conversation is archived, not deleted, and its queue is cleared.
  assert.ok(store.thread(parent.id)?.archivedAt);
  assert.equal(store.thread(parent.id)?.orchestratorGroupId, group.id);
  assert.deepEqual(cleared, [parent.id]);
  assert.ok(isPastOrchestrator(store, store.thread(parent.id)));
  // The new one is the project's Orchestrator, with the old one's own model and effort, and is the one opened.
  const now = store.thread(fresh)!;
  assert.equal(now.orchestratorGroupId, group.id);
  assert.equal(now.archivedAt, undefined);
  assert.equal(now.title, 'Release orchestrator');
  assert.equal(now.modelId, 'model-1');
  assert.equal(now.effort, 'high');
  assert.equal(store.activeThreadId, fresh);
  assert.equal(await api.openProjectOrchestrator(app.id, group.id), fresh);
  assert.ok(store.thread(parent.id)?.archivedAt);

  // Live children go with the Orchestrator; the archived one stays where it was.
  assert.equal(store.thread(child)?.startedBy, fresh);
  assert.equal(store.thread(done.threadId)?.startedBy, parent.id);
  // A live child whose initial prompt still names the archived Orchestrator id routes questions to the new one.
  const childHost = threadStarterHost(ctx, child);
  assert.equal(childHost.autoReplyGroup?.(parent.id), group.id);
  const plannedToOld = await childHost.planMessage!(
    parent.id,
    'Need a decision.',
  );

  assert.equal(plannedToOld.threadId, fresh);
  assert.match(
    await childHost.message!(parent.id, 'Need a decision.', group.id),
    /Sent the message to Release orchestrator/,
  );

  assert.equal(queued.at(-1)?.threadId, fresh);
  const next = threadStarterHost(ctx, fresh);
  assert.match(await next.check(child), /Research/);
  assert.match(await next.check(), /Research/);
  assert.equal(next.autoReplyGroup?.(child), group.id);
  assert.match(
    await next.message!(child, 'Also read the tests.'),
    /Sent the message to Research/,
  );

  // A child finishing work the old conversation asked for reports to the new one, with its link.
  queued.length = 0;
  events.set(child, finishedTurn(parent.id, 'The parser is in src/parse.ts.'));
  await reportChildOutcome(ctx, child);
  assert.equal(queued.length, 1);
  assert.equal(queued[0]?.threadId, fresh);
  assert.match(
    queued[0]!.text,
    new RegExp(`\\[Research\\]\\(werk://thread/${child}\\)$`),
  );

  // So does work the new conversation asks for; a thread outside the Orchestrator's conversations still doesn't count.
  events.set(child, finishedTurn(fresh, 'Tests read.'));
  await reportChildOutcome(ctx, child);
  assert.equal(queued.at(-1)?.threadId, fresh);
  assert.equal(queued.length, 2);
  events.set(child, finishedTurn(done.threadId, 'Not asked by it.'));
  await reportChildOutcome(ctx, child);
  assert.equal(queued.length, 2);

  // The archived conversation is history: it is not the project's Orchestrator and cannot delegate or reach threads.
  assert.equal(host.orchestration?.(), undefined);
  assert.equal(host.autoReplyGroup?.(child), undefined);
  await assert.rejects(async () => host.check(child), /not an active/);
  await assert.rejects(
    async () => host.message!(child, 'Status?'),
    /not an active/,
  );

  await assert.rejects(async () =>
    host.plan({title: 'More', prompt: 'More work.'}),
  );

  assert.match(
    await projectOrchestratorContext(ctx, parent.id),
    /no longer active\. Do not delegate/,
  );

  // What it remembered in the project still names it as its source, and it is kept past the archive's retention.
  assert.equal(
    memorySourceThread(
      store,
      {kind: 'group', projectId: app.id, groupId: group.id},
      'thread:' + parent.id,
      true,
    ),
    parent.id,
  );

  store.updateThread(done.threadId, {archivedAt: undefined});
  Object.assign(ctx.settings, {archiveRetentionDays: 3});
  assert.deepEqual(
    (
      await purgeExpiredArchivedThreads(ctx, {
        now: Date.now() + 30 * 24 * 60 * 60 * 1000,
      })
    ).deletedThreads.includes(parent.id),
    false,
  );

  assert.ok(store.thread(parent.id));

  // A second new conversation leaves two archived ones and one current.
  const third = await api.newProjectOrchestrator(app.id, group.id);
  assert.equal(await api.openProjectOrchestrator(app.id, group.id), third);
  assert.equal(store.thread(child)?.startedBy, third);
  assert.deepEqual(
    store.threads
      .filter(t => t.orchestratorGroupId === group.id && !t.archivedAt)
      .map(t => t.id),
    [third],
  );
});

test("a child's report waits while the user is typing in the orchestrator, and goes out once they stop", async () => {
  const {host, ctx, store, parent, events} = await coordinator();
  const sent: {threadId: string; text: string}[] = [];
  const queue = new MessageQueue({
    running: () => false,
    held: () => false,
    start: (threadId, m) => sent.push({threadId, text: m.text}),
    steer: () => false,
    unsteer: () => false,
    cancel: () => {},
    onChanged: () => {},
    stallMs: 20,
  });

  (ctx as {queue: MessageQueue}).queue = queue;
  const plan = await host.plan({title: 'Research', prompt: 'Read the code.'});
  await host.start({domain: 'thread', ...plan});
  const id = plan.threadId;
  assert.equal(store.thread(id)?.workspaceGroupId, 'release');

  // The user has a draft in the orchestrator's input box when the child finishes.
  queue.setComposing(parent.id, true);
  events.set(id, finishedTurn(parent.id, 'Found it.'));
  await reportChildOutcome(ctx, id);
  assert.equal(sent.length, 0);
  assert.deepEqual(queue.botQueueState(parent.id), {
    paused: true,
    reason: 'typing',
  });

  assert.equal(queue.list(parent.id).length, 1);
  await new Promise(resolve => setTimeout(resolve, 60));
  assert.equal(sent.length, 0);

  // The box is empty again: the report goes out.
  queue.setComposing(parent.id, false);
  await new Promise(resolve => setTimeout(resolve, 80));
  assert.equal(sent.length, 1);
  assert.equal(sent[0]?.threadId, parent.id);
  assert.match(sent[0]!.text, /Found it\./);
  assert.match(sent[0]!.text, new RegExp(`werk://thread/${id}`));

  // The same holds the other way: the orchestrator's message waits while the user types in the child.
  queue.setComposing(id, true);
  assert.match(
    await host.message!(id, 'Status?'),
    /Queued the message to Research\. The queue is paused while the user is typing/,
  );

  assert.equal(sent.length, 1);
  queue.setComposing(id, false);
  await new Promise(resolve => setTimeout(resolve, 80));
  assert.deepEqual(
    sent.map(m => m.threadId),
    [parent.id, id],
  );

  // Deleting the project clears the orchestrator's queue first: a report still waiting there is dropped with it.
  queue.setComposing(parent.id, true);
  events.set(id, finishedTurn(parent.id, 'Too late.'));
  await reportChildOutcome(ctx, id);
  assert.equal(queue.list(parent.id).length, 1);
  queue.clear(parent.id);
  queue.setComposing(parent.id, false);
  await new Promise(resolve => setTimeout(resolve, 80));
  assert.equal(sent.length, 2);
  queue.dispose();
});

/** An Orchestrator on a real queue wired as the app wires it, with children whose turns the test runs by hand. */
async function round() {
  const fixture = await coordinator();
  const {host, ctx, store, parent, events} = fixture;
  const sent: {threadId: string; text: string}[] = [];
  const running = new Set<string>();
  const waiting = new Set<string>();
  /** How a child's last turn ended, where the test says. */
  const lastStatus = new Map<string, string>();

  /** The child is in a turn the Orchestrator asked for, or with `asked` false one the user started there. */
  const work = (id: string, asked = true) => {
    running.add(id);
    events.set(id, [
      {
        type: 'turn.started',
        ...(asked && {
          intent: {kind: 'thread', threadId: parent.id, title: 'Coordinate'},
        }),
      },
    ] as unknown as CoreEvent[]);
  };

  const queue: MessageQueue = new MessageQueue({
    running: id => running.has(id),
    held: () => false,
    roundOpen: id => reportRoundOpen(ctx, id),
    roundNote: id => reportRoundNote(ctx, id),
    // A child is in its turn from the moment the Orchestrator's message goes out.
    start: (threadId, m) => {
      if (threadId !== parent.id) work(threadId);
      sent.push({threadId, text: m.text});
    },
    steer: () => false,
    unsteer: () => false,
    cancel: () => {},
    // As the app does: a child's queue changing may settle its Orchestrator's round.
    onChanged: id => {
      const by = store.thread(id)?.startedBy;
      if (by) queue.recheckReports(by);
    },
    stallMs: 0,
  });

  Object.assign(ctx, {
    queue,
    isStartingTurn: () => false,
    threads: {
      ...ctx.threads,
      running: (id: string) => running.has(id),
      lastTurnStatus: (id: string) => lastStatus.get(id),
      status: (id: string) =>
        waiting.has(id) ? 'waiting' : running.has(id) ? 'running' : 'idle',
    },
  });

  const start = async (title: string) => {
    const plan = await host.plan({title, prompt: 'Do it.'});
    await host.start({domain: 'thread', ...plan});
    work(plan.threadId);

    return plan.threadId;
  };

  /** The child's turn ends with this answer, and its outcome is reported. */
  const finish = async (id: string, answer: string) => {
    running.delete(id);
    waiting.delete(id);
    events.set(id, finishedTurn(parent.id, answer));
    await reportChildOutcome(ctx, id);
  };

  const toParent = () => sent.filter(m => m.threadId === parent.id);

  return {
    ...fixture,
    queue,
    sent,
    running,
    waiting,
    lastStatus,
    work,
    start,
    finish,
    toParent,
  };
}

test("children's reports wait for the round to settle and reach the orchestrator as one turn", async () => {
  const {
    host,
    ctx,
    store,
    app,
    group,
    parent,
    queue,
    sent,
    running,
    start,
    finish,
  } = await round();

  const [a, b] = [await start('Parser'), await start('Tests')];

  // Parser finishes while Tests still works: its report is held, and says why.
  await finish(a, 'Parser done.');
  assert.equal(reportRoundOpen(ctx, parent.id), true);
  assert.equal(sent.length, 0);
  assert.deepEqual(queue.botQueueState(parent.id), {
    paused: true,
    reason: 'children',
  });

  // The Orchestrator's message waiting in Parser's queue keeps the round open after Tests finishes too.
  queue.setComposing(a, true);
  await host.message!(a, 'Also handle tabs.');
  await finish(b, 'Tests done.');
  assert.equal(reportRoundOpen(ctx, parent.id), true);
  assert.equal(sent.length, 0);

  // Parser takes the message, works and reports again. Now nobody is busy: one turn, with both, Parser's latest only.
  queue.setComposing(a, false);
  assert.deepEqual(
    sent.map(m => m.threadId),
    [a],
  );

  assert.equal(running.has(a), true);
  await finish(a, 'Tabs handled.');
  assert.equal(sent.length, 2);
  assert.equal(sent[1]?.threadId, parent.id);
  const text = sent[1]!.text;
  assert.match(text, /^Child outcomes from 2 threads/);
  assert.match(text, new RegExp(`from the thread "Tests" \\(id ${b}\\)`));
  assert.match(text, new RegExp(`\\[Tests\\]\\(werk://thread/${b}\\)`));
  assert.match(text, new RegExp(`\\[Parser\\]\\(werk://thread/${a}\\)`));
  assert.match(text, /Tabs handled\.[\s\S]*This replaces 1 earlier report/);
  assert.doesNotMatch(text, /Parser done/);
  assert.deepEqual(queue.list(parent.id), []);

  // With automatic replies off, nothing is reported at all.
  store.setProjectOrchestration(app.id, group.id, {
    askBeforeStart: true,
    autoReplies: false,
  });

  await finish(b, 'Quiet.');
  assert.equal(sent.length, 2);
  assert.deepEqual(queue.list(parent.id), []);
  queue.dispose();
});

test('a child waiting on the user, a private turn or a hand-paused queue does not hold the round', async () => {
  const {
    host,
    ctx,
    parent,
    queue,
    running,
    waiting,
    work,
    start,
    finish,
    toParent,
  } = await round();

  const [a, b, c] = [
    await start('Parser'),
    await start('Tests'),
    await start('Docs'),
  ];

  // Tests finished its work, and the user now has a turn of their own running there: only Docs holds the round.
  await finish(a, 'Parser done.');
  running.delete(b);
  work(b, false);
  assert.equal(reportRoundOpen(ctx, parent.id), true);
  assert.equal(toParent().length, 0);

  // Docs asks the user something in its own chat: the round is settled, and the message says who is still out.
  waiting.add(c);
  assert.equal(reportRoundOpen(ctx, parent.id), false);
  queue.recheckReports(parent.id);
  assert.equal(toParent().length, 1);
  assert.match(toParent()[0]!.text, /Parser done\./);
  assert.ok(
    toParent()[0]!.text.endsWith(
      `\n\nStill out: the thread "Docs" (id ${c}) is waiting for the user in its own chat.`,
    ),
  );

  assert.doesNotMatch(toParent()[0]!.text, /Tests/);

  // Answered, Docs finishes: its report is the next round, which nothing holds.
  await finish(c, 'Docs done.');
  assert.equal(toParent().length, 2);
  assert.doesNotMatch(toParent()[1]!.text, /Still out/);

  // The Orchestrator's message waits in Parser's queue while the user types there: that holds a report.
  running.delete(b);
  queue.setComposing(a, true);
  await host.message!(a, 'Also handle tabs.');
  work(c);
  await finish(c, 'Docs again.');
  assert.equal(reportRoundOpen(ctx, parent.id), true);
  assert.equal(toParent().length, 2);

  // Paused by hand, that message goes nowhere until the user acts: the report no longer waits for it.
  queue.setBotQueuePaused(a, true);
  assert.equal(reportRoundOpen(ctx, parent.id), false);
  assert.equal(toParent().length, 3);
  assert.match(toParent()[2]!.text, /Docs again\./);
  queue.dispose();
});

test('a queued message for a child that cannot take it, or that is archived or moved out, does not hold the round', async () => {
  const {
    host,
    ctx,
    store,
    app,
    parent,
    queue,
    waiting,
    lastStatus,
    work,
    start,
    finish,
    toParent,
  } = await round();

  const [a, b] = [await start('Parser'), await start('Tests')];

  /** Tests reports while a message from the Orchestrator waits in Parser's queue, and the report is held for it. */
  const held = async (n: number) => {
    await host.message!(a, 'Also handle tabs.');
    work(b);
    await finish(b, `Tests done ${n}.`);
    assert.equal(reportRoundOpen(ctx, parent.id), true);
    assert.equal(toParent().length, n - 1);
  };

  // Parser's turn asks the user something: the message queued behind it no longer holds Tests' report.
  await finish(b, 'Tests done 0.');
  assert.equal(toParent().length, 0);
  await held(1);
  waiting.add(a);
  assert.equal(reportRoundOpen(ctx, parent.id), false);
  queue.recheckReports(parent.id);
  assert.equal(toParent().length, 1);
  assert.match(
    toParent()[0]!.text,
    /Tests done 1\.[\s\S]*Still out: the thread "Parser"/,
  );

  // Parser ran out of context, so the queue keeps the message from it.
  await finish(a, 'Parser done.');
  queue.clear(a);
  queue.setComposing(a, true);
  const before = toParent().length;
  await held(before + 1);
  lastStatus.set(a, 'context-full');
  assert.equal(reportRoundOpen(ctx, parent.id), false);
  queue.recheckReports(parent.id);
  assert.equal(toParent().length, before + 1);
  lastStatus.clear();

  // Parser is archived with the message still queued: clearing its queue lets the report go.
  await held(before + 2);
  queue.clear(a);
  store.updateThread(a, {archivedAt: Date.now()});
  assert.equal(toParent().length, before + 2);

  // Moved out of the project while at work, Tests holds nothing either.
  const c = await start('Docs');
  work(b);
  await finish(c, 'Docs done.');
  assert.equal(toParent().length, before + 2);
  store.moveThreadToGroup(app.id, 'default', b);
  assert.equal(reportRoundOpen(ctx, parent.id), false);
  queue.dispose();
});

test('stale or redirected orchestrator starts fail before creating any worktree', async () => {
  const {host, store, app, docs, group, started} = await coordinator();
  const p = {
    domain: 'thread' as const,
    ...(await host.plan({title: 'Fix', prompt: 'Fix it.', branch: 'fix'})),
  };

  await assert.rejects(
    async () => host.start({...p, projectId: docs.id}),
    /no longer allowed/,
  );

  // A start redirected to an existing branch, or to another machine's main checkout, is not what was planned.
  await assert.rejects(
    async () =>
      host.start({...p, newWorktree: {...p.newWorktree!, existing: true}}),
    /no longer allowed/,
  );

  await assert.rejects(
    async () => host.start({...p, newWorktree: undefined, placement: 'cloud'}),
    /no longer allowed/,
  );

  await assert.rejects(async () => host.start(p, true), /no longer allowed/);
  store.deleteWorkspaceGroup(app.id, group.id);
  await assert.rejects(async () => host.start(p), /no longer allowed/);
  assert.equal(store.project(app.id)?.worktrees?.length ?? 0, 0);
  assert.equal(started.length, 0);
});

test('a deleted project cannot be restored through a stale thread update', async () => {
  const {store, app, parent, host, group} = await coordinator();
  store.updateThread(parent.id, {archivedAt: Date.now()});
  const request = {threadId: parent.id, title: 'Renamed', archived: false};
  const update = await host.planUpdate!(request);
  store.deleteWorkspaceGroup(app.id, group.id);
  await assert.rejects(
    async () => host.update!({domain: 'thread', action: 'update', ...update}),
    /no longer exists/,
  );

  await assert.rejects(
    async () => host.planUpdate!(request),
    /no longer exists/,
  );

  assert.ok(store.thread(parent.id)?.archivedAt);
  assert.equal(store.thread(parent.id)?.title, 'Coordinate');
});

const RELEASE = {
  id: 'release',
  name: 'Release',
  description: '',
  notes: '',
  worktreeIds: [],
  issueIds: [],
  linearProjectIds: [],
};

/** The project a thread is in: its worktree's, else its own mark. */
function projectOf(store: WorkspaceStore, threadId: string) {
  const t = store.thread(threadId)!;
  if (!t.worktreeId) return t.workspaceGroupId;

  return store
    .project(t.projectId)!
    .groups?.find(g => g.worktreeIds.includes(t.worktreeId!))?.id;
}

test('a thread in a named project starts its children there, unless in_project says otherwise', async () => {
  const {host, ctx, store, app, docs, parent} = await setup();
  store.saveWorkspaceGroup(app.id, RELEASE);
  store.saveWorkspaceGroup(app.id, {...RELEASE, id: 'spike', name: 'Spike'});
  store.saveWorkspaceGroup(docs.id, {...RELEASE, id: 'guides', name: 'Guides'});
  store.moveThreadToGroup(app.id, 'release', parent.id);
  const input = {title: 'Child', prompt: 'Go.'};

  const start = async (extra: Partial<Parameters<typeof host.plan>[0]>) => {
    const plan = await host.plan({...input, ...extra});
    // Never the Orchestrator's link: a normal thread's child doesn't report to it.
    assert.equal(plan.orchestratorGroupId, undefined);
    const text = await host.start({domain: 'thread', ...plan});

    return {plan, text, id: plan.threadId};
  };

  // Inherited: a new worktree joins the project; without one the thread is marked with it.
  const branched = await start({branch: 'feat/a'});
  // The card names it, also when it is only inherited.
  assert.equal(branched.plan.groupId, 'release');
  assert.equal(branched.plan.groupName, 'Release');
  assert.equal(projectOf(store, branched.id), 'release');
  assert.match(branched.text, /in the project Release/);
  const plain = await start({});
  assert.equal(projectOf(store, plain.id), 'release');
  assert.equal(store.thread(plain.id)!.orchestratorGroupId, undefined);

  // Asked for: by name or id, and 'default' for No project.
  const named = await start({branch: 'feat/b', inProject: 'spike'});
  assert.equal(named.plan.groupId, 'spike');
  assert.equal(named.plan.groupName, 'Spike');
  assert.equal(projectOf(store, named.id), 'spike');
  assert.match(named.text, /in the project Spike/);
  assert.equal(
    projectOf(store, (await start({inProject: 'Spike'})).id),
    'spike',
  );

  const none = await start({branch: 'feat/c', inProject: 'default'});
  assert.equal(projectOf(store, none.id), undefined);
  assert.equal(none.plan.groupName, undefined);
  assert.doesNotMatch(none.text, /in the project/);
  assert.equal(
    projectOf(store, (await start({inProject: 'default'})).id),
    undefined,
  );

  await assert.rejects(
    async () => host.plan({...input, inProject: 'Nope'}),
    /No project matches "Nope"/,
  );

  // Another workspace: nothing is inherited, and in_project names one of its projects.
  assert.equal(
    projectOf(store, (await start({project: 'Docs'})).id),
    undefined,
  );

  await assert.rejects(
    async () => host.plan({...input, project: 'Docs', inProject: 'Release'}),
    /No project matches/,
  );

  assert.equal(
    projectOf(store, (await start({project: 'Docs', inProject: 'Guides'})).id),
    'guides',
  );

  // A child in this thread's worktree keeps that worktree's project; from there a new worktree still inherits.
  const inTree = threadStarterHost(ctx, branched.id);
  await assert.rejects(
    async () => inTree.plan({...input, inProject: 'Spike'}),
    /which is in Release/,
  );

  assert.equal((await inTree.plan(input)).groupName, 'Release');
  const sibling = await inTree.plan({...input, branch: 'feat/d'});
  await inTree.start({domain: 'thread', ...sibling});
  assert.equal(projectOf(store, sibling.threadId), 'release');

  // A project deleted after the plan leaves the child in No project, and says so.
  const late = await host.plan({
    ...input,
    branch: 'feat/e',
    inProject: 'Spike',
  });

  store.deleteWorkspaceGroup(app.id, 'spike');
  const text = await host.start({domain: 'thread', ...late});
  assert.equal(projectOf(store, late.threadId), undefined);
  assert.match(text, /is gone, so it is in No project/);

  // A proposal that lost its project on the card (another place was picked) starts in none: nothing is inherited
  // behind the card's back.
  const {groupId: _, groupName: __, ...bare} = await host.plan(input);
  await host.start({domain: 'thread', ...bare});
  assert.equal(projectOf(store, bare.threadId), undefined);
});

test("a bot's thread in a user workspace joins no project unless asked", async () => {
  const {host, store, app} = await setup({asBot: true});
  store.saveWorkspaceGroup(app.id, RELEASE);
  const input = {title: 'Task', prompt: 'Go.', project: 'App'};
  const plan = await host.plan(input);
  await host.start({domain: 'thread', ...plan});
  assert.equal(projectOf(store, plan.threadId), undefined);
  const asked = await host.plan({...input, inProject: 'Release'});
  await host.start({domain: 'thread', ...asked});
  assert.equal(projectOf(store, asked.threadId), 'release');
});

test("an Orchestrator's children stay in its project whatever in_project says", async () => {
  const {host, store, app, group} = await coordinator();
  store.saveWorkspaceGroup(app.id, {...RELEASE, id: 'spike', name: 'Spike'});
  const input = {title: 'Check', prompt: 'Run checks.', branch: 'check/a'};
  await assert.rejects(
    async () => host.plan({...input, inProject: 'Spike'}),
    /own project/,
  );

  const plan = await host.plan({...input, inProject: 'Release'});
  assert.equal(plan.orchestratorGroupId, group.id);
  assert.equal(plan.groupId, undefined);
  assert.equal(plan.groupName, 'Release');
  await host.start({domain: 'thread', ...plan});
  assert.equal(projectOf(store, plan.threadId), group.id);
});
