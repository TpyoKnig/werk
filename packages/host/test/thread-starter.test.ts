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
import {WorkspaceStore} from '../src/stores/workspace-store.ts';
import {
  reportChildOutcome,
  reportRoundNote,
  reportRoundOpen,
} from '../src/threads/child-reports.ts';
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
  /** Who each started thread's first message says it is from. */
  const intents = new Map<string, unknown>();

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
    startTurn: (threadId: string, m: {text: string; intent?: unknown}) => {
      if (opts.failStart) throw new Error('No key for that model.');
      started.push({threadId, text: m.text});
      intents.set(threadId, m.intent);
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
    intents,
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
  const {host, store, parent, started, intents} = await setup();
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
  // The prompt, then who started it and that its last answer goes back there by itself.
  assert.deepEqual(started, [
    {
      threadId: plan.threadId,
      text: `Draft the notes.\n\nThe thread "Plan the release" (id ${parent.id}) started this one. What you write last when you finish is reported to it by itself: don't message it to say you are done or to acknowledge a message.`,
    },
  ]);

  // Marked as this thread's message, never as one the user typed.
  assert.deepEqual(intents.get(plan.threadId), {
    kind: 'thread',
    threadId: parent.id,
    title: 'Plan the release',
  });

  assert.match(text, /Started the thread "Write notes"/);
  assert.match(text, /its outcome arrives here as a new message/);
  assert.doesNotMatch(text, /doesn't report back/);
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
  const {host, store, app, repo, started, parent} = await setup();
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
  // In a worktree of its own it still knows which thread started it, and reports back there.
  assert.equal(child.startedBy, parent.id);
  assert.equal(started.length, 1);
  assert.equal(started[0]?.threadId, plan.threadId);
  assert.match(
    started[0]!.text,
    /^Fix login\.\n\nThe thread "Plan the release"/,
  );

  assert.match(text, /a new worktree on fix\/login, cut from main/);
  assert.match(text, /its outcome arrives here as a new message/);
  // So check finds it too.
  assert.match(await host.check(), /^- Login fix \(id /);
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
  const {host, store, app, repo, started, parent} = await setup();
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
  assert.equal(child.startedBy, parent.id);
  assert.equal(started.length, 1);
  assert.match(started[0]!.text, /^Review stack\/1-split\.\n\nThe thread/);

  assert.match(text, /a new worktree on stack\/1-split/);
  assert.doesNotMatch(text, /cut from/);
  assert.match(text, /its outcome arrives here as a new message/);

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

test("a thread started in another worktree or workspace stays linked to the one that started it, as a bot's does", async () => {
  const {host, store, app, docs, repo, parent} = await setup();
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
  assert.equal(store.thread(plan.threadId)!.startedBy, parent.id);
  assert.match(wtText, /its outcome arrives here as a new message/);

  const otherProjPlan = await host.plan({
    title: 'Docs task',
    prompt: 'p',
    project: docs.name,
  });

  await host.start({domain: 'thread', ...otherProjPlan});
  assert.equal(store.thread(otherProjPlan.threadId)!.projectId, docs.id);
  assert.equal(store.thread(otherProjPlan.threadId)!.startedBy, parent.id);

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

test("a thread started during a bot's work remembers it, also in another workspace", async () => {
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
  assert.equal(child.startedBy, parent.id);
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

/** A turn that `fromId`'s message started, ended with `answer`. */
const finishedTurn = (fromId: string, answer: string, status = 'completed') =>
  [
    {
      type: 'turn.started',
      intent: {kind: 'thread', threadId: fromId, title: 'Parent'},
    },
    {type: 'assistant.delta', text: answer},
    {type: 'turn.finished', status},
  ] as unknown as CoreEvent[];

test('a child in another worktree reports the turns its parent asked for, with a link, and no others', async () => {
  const {host, ctx, store, app, parent, queued, events} = await setup();
  const plan = await host.plan({
    title: 'Research',
    prompt: 'Read the code.',
    branch: 'research/code',
  });

  await host.start({domain: 'thread', ...plan});
  const id = plan.threadId;
  assert.ok(store.thread(id)?.worktreeId);
  assert.equal(store.thread(id)?.startedBy, parent.id);
  // No project is involved: the two are in "No project".
  assert.equal(store.thread(id)?.workspaceGroupId, undefined);

  events.set(id, finishedTurn(parent.id, 'Found it.'));
  reportChildOutcome(ctx, id);
  assert.equal(queued.length, 1);
  assert.equal(queued[0]?.threadId, parent.id);
  // In the queue that waits while the user works or types in the parent.
  assert.equal(queued[0]?.via, 'bot');
  assert.deepEqual(queued[0]?.intent, {
    kind: 'thread',
    threadId: id,
    title: 'Research',
  });

  assert.match(queued[0]!.text, /Child outcome \(information only/);
  assert.match(queued[0]!.text, /Found it\./);
  assert.match(
    queued[0]!.text,
    new RegExp(`\\[Research\\]\\(werk://thread/${id}\\)`),
  );

  // A failed turn says so; one the user stopped, or started there themselves, reports nothing.
  events.set(id, finishedTurn(parent.id, 'Half done.', 'failed'));
  reportChildOutcome(ctx, id);
  assert.match(queued[1]!.text, /The delegated turn failed/);
  events.set(id, finishedTurn(parent.id, 'Stopped.', 'cancelled'));
  reportChildOutcome(ctx, id);
  events.set(id, [
    {type: 'turn.started', text: 'One more thing'},
    {type: 'assistant.delta', text: 'Done too.'},
    {type: 'turn.finished', status: 'completed'},
  ] as unknown as CoreEvent[]);

  reportChildOutcome(ctx, id);
  // Nor a turn some other thread's message started.
  const other = store.createThread(app.id, 'Unrelated');
  events.set(id, finishedTurn(other.id, 'For someone else.'));
  reportChildOutcome(ctx, id);
  assert.equal(queued.length, 2);

  // An archived parent hears nothing more.
  store.updateThread(parent.id, {archivedAt: Date.now()});
  events.set(id, finishedTurn(parent.id, 'Too late.'));
  reportChildOutcome(ctx, id);
  assert.equal(queued.length, 2);
});

test("a bot's thread answers it on the bot's own path, not as a child report", async () => {
  const {host, ctx, queued, events} = await setup({asBot: true});
  const plan = await host.plan({title: 'Task', prompt: 'Go.', project: 'App'});
  await host.start({domain: 'thread', ...plan});
  events.set(plan.threadId, [
    {
      type: 'turn.started',
      intent: {kind: 'task', fromId: 'bot-mira', fromName: 'Mira'},
    },
    {type: 'assistant.delta', text: 'Done.'},
    {type: 'turn.finished', status: 'completed'},
  ] as unknown as CoreEvent[]);

  reportChildOutcome(ctx, plan.threadId);
  assert.deepEqual(queued, []);
});

test('a message to a thread this one started says its outcome comes back', async () => {
  const {host, queued, parent} = await setup();
  const plan = await host.plan({title: 'Research', prompt: 'Read the code.'});
  await host.start({domain: 'thread', ...plan});
  const text = await host.message!(plan.threadId, 'Also the tests.');
  assert.match(text, /its outcome arrives here as a new message/);
  // As from any thread: the normal queue, with a card first (see the thread tool).
  assert.equal(queued[0]?.via, 'regular');
  assert.deepEqual(queued[0]?.intent, {
    kind: 'thread',
    threadId: parent.id,
    title: parent.title,
  });
});

/** A thread on a real queue wired as the app wires it, with children whose turns the test runs by hand. */
async function round() {
  const fixture = await setup();
  const {host, ctx, store, parent, events} = fixture;
  const sent: {threadId: string; text: string; intent?: unknown}[] = [];
  const running = new Set<string>();
  const waiting = new Set<string>();
  /** How a child's last turn ended, where the test says. */
  const lastStatus = new Map<string, string>();

  /** The thread is in a turn `from`'s message started, or with `from` null one the user started there. */
  const work = (id: string, from: string | null = parent.id) => {
    running.add(id);
    events.set(id, [
      {
        type: 'turn.started',
        ...(from !== null && {
          intent: {kind: 'thread', threadId: from, title: 'Sender'},
        }),
      },
    ] as unknown as CoreEvent[]);
  };

  const queue: MessageQueue = new MessageQueue({
    running: id => running.has(id),
    held: () => false,
    roundOpen: id => reportRoundOpen(ctx, id),
    roundNote: id => reportRoundNote(ctx, id),
    // A thread is in its turn from the moment a message goes out to it.
    start: (threadId, m) => {
      const from = m.intent?.kind === 'thread' ? m.intent.threadId : null;
      work(threadId, from);
      sent.push({threadId, text: m.text, intent: m.intent});
    },
    steer: () => false,
    unsteer: () => false,
    cancel: () => {},
    // As the app does: a thread's queue changing may settle the round of whoever started it, and so on up.
    onChanged: id => {
      for (let by = store.thread(id)?.startedBy; by;) {
        queue.recheckReports(by);
        by = store.thread(by)?.startedBy;
      }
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

  const start = async (title: string, from = host, by = parent.id) => {
    const plan = await from.plan({title, prompt: 'Do it.'});
    await from.start({domain: 'thread', ...plan});
    work(plan.threadId, by);

    return plan.threadId;
  };

  /** The thread's turn ends with this answer, and its outcome is reported; the queue hears the turn is over. */
  const finish = (id: string, answer: string) => {
    const [started] = events.get(id) ?? [];
    running.delete(id);
    waiting.delete(id);
    events.set(id, [
      started!,
      {type: 'assistant.delta', text: answer},
      {type: 'turn.finished', status: 'completed'},
    ] as unknown as CoreEvent[]);

    reportChildOutcome(ctx, id);
    queue.onEvent({
      type: 'turn.finished',
      sessionId: id,
      status: 'completed',
    } as CoreEvent);
  };

  const to = (id: string) => sent.filter(m => m.threadId === id);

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
    toParent: () => to(parent.id),
    to,
  };
}

test("children's reports wait for the round to settle and reach the thread that started them as one turn", async () => {
  const {host, ctx, parent, queue, sent, running, start, finish, toParent} =
    await round();

  const [a, b] = [await start('Parser'), await start('Tests')];

  // Parser finishes while Tests still works: its report is held, and says why.
  finish(a, 'Parser done.');
  assert.equal(reportRoundOpen(ctx, parent.id), true);
  assert.equal(sent.length, 0);
  assert.deepEqual(queue.botQueueState(parent.id), {
    paused: true,
    reason: 'children',
  });

  // The parent sends Parser more work: it is at work again, which keeps the round open after Tests finishes too.
  await host.message!(a, 'Also handle tabs.');
  assert.deepEqual(
    sent.map(m => m.threadId),
    [a],
  );

  assert.equal(running.has(a), true);
  finish(b, 'Tests done.');
  assert.equal(reportRoundOpen(ctx, parent.id), true);
  assert.equal(toParent().length, 0);

  // Parser reports again. Now nobody is busy: one turn, with both, Parser's latest only.
  finish(a, 'Tabs handled.');
  assert.equal(toParent().length, 1);
  const {text, intent} = toParent()[0]!;
  assert.match(text, /^Child outcomes from 2 threads/);
  assert.match(text, new RegExp(`from the thread "Tests" \\(id ${b}\\)`));
  assert.match(text, new RegExp(`\\[Tests\\]\\(werk://thread/${b}\\)`));
  assert.match(text, new RegExp(`\\[Parser\\]\\(werk://thread/${a}\\)`));
  assert.match(text, /Tabs handled\.[\s\S]*This replaces 1 earlier report/);
  assert.doesNotMatch(text, /Parser done/);
  assert.deepEqual(intent, {kind: 'thread', threadId: '', title: '2 threads'});
  assert.deepEqual(queue.list(parent.id), []);

  // A single report goes out as it was written, at once: nothing else is out.
  running.delete(parent.id);
  await host.message!(b, 'Run them again.');
  finish(b, 'Green.');
  assert.equal(toParent().length, 2);
  assert.match(toParent()[1]!.text, /Child outcome \(information only/);
  queue.dispose();
});

test('a message queued for a busy child holds the round until that child has answered it', async () => {
  const {host, ctx, parent, queue, running, work, start, finish, toParent, to} =
    await round();

  const [a, b] = [await start('Parser'), await start('Tests')];
  finish(a, 'Parser done.');
  finish(b, 'Tests done.');
  assert.equal(toParent().length, 1);
  running.delete(parent.id);

  // The user has a turn of their own running in Parser when the parent's next message arrives: it waits there.
  work(a, null);
  assert.match(await host.message!(a, 'Also handle tabs.'), /^Queued it for/);
  await host.message!(b, 'Run them again.');
  finish(b, 'Green.');
  assert.equal(reportRoundOpen(ctx, parent.id), true);
  assert.equal(toParent().length, 1);

  // The user's turn ends and reports nothing; the queued message goes out, and its answer closes the round.
  finish(a, 'For the user.');
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(to(a).length, 1);
  assert.equal(toParent().length, 1);
  finish(a, 'Tabs handled.');
  assert.equal(toParent().length, 2);
  assert.match(toParent()[1]!.text, /^Child outcomes from 2 threads/);
  assert.doesNotMatch(toParent()[1]!.text, /For the user/);
  queue.dispose();
});

test('a child waiting on the user, in a private turn, out of context or archived does not hold the round', async () => {
  const {
    ctx,
    store,
    parent,
    queue,
    running,
    waiting,
    lastStatus,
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
  finish(a, 'Parser done.');
  running.delete(b);
  work(b, null);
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
  running.delete(parent.id);

  // Answered, Docs finishes: its report is the next round, which nothing holds.
  finish(c, 'Docs done.');
  assert.equal(toParent().length, 2);
  assert.doesNotMatch(toParent()[1]!.text, /Still out/);
  running.delete(parent.id);
  running.delete(b);

  // A message for Parser waits in its queue, but Parser is out of context: the queue keeps it, so nothing waits for it.
  work(c);
  queue.add(
    a,
    {
      text: 'Also handle tabs.',
      attachments: [],
      intent: {kind: 'thread', threadId: parent.id, title: 'Parent'},
    },
    {hold: true},
  );

  finish(c, 'Docs again.');
  assert.equal(reportRoundOpen(ctx, parent.id), true);
  assert.equal(toParent().length, 2);
  lastStatus.set(a, 'context-full');
  assert.equal(reportRoundOpen(ctx, parent.id), false);
  queue.recheckReports(parent.id);
  assert.equal(toParent().length, 3);
  assert.match(toParent()[2]!.text, /Docs again\./);
  lastStatus.clear();
  queue.clear(a);
  running.delete(parent.id);

  // Archived while at work, Tests holds nothing either; moving it to another project changes nothing.
  work(b);
  work(c);
  finish(c, 'Docs once more.');
  assert.equal(reportRoundOpen(ctx, parent.id), true);
  store.saveWorkspaceGroup(parent.projectId, RELEASE);
  store.moveThreadToGroup(parent.projectId, 'release', b);
  assert.equal(reportRoundOpen(ctx, parent.id), true);
  store.updateThread(b, {archivedAt: Date.now()});
  assert.equal(reportRoundOpen(ctx, parent.id), false);
  queue.recheckReports(parent.id);
  assert.equal(toParent().length, 4);
  queue.dispose();
});

test('reports go up the chain of who started whom, once per round, and never back down', async () => {
  const {ctx, parent, queue, sent, running, start, finish, toParent, to} =
    await round();

  // The parent starts Middle, which starts Leaf and ends its turn to wait for it.
  const middle = await start('Middle');
  const leaf = await start('Leaf', threadStarterHost(ctx, middle), middle);
  finish(middle, 'Started Leaf; waiting.');
  // Middle's own round is open, so the parent's is too: its interim report is held.
  assert.equal(reportRoundOpen(ctx, middle), true);
  assert.equal(reportRoundOpen(ctx, parent.id), true);
  assert.equal(sent.length, 0);

  // Leaf reports to Middle, whose turn on that report is still the work the parent asked for.
  finish(leaf, 'Leaf done.');
  assert.equal(to(middle).length, 1);
  assert.match(to(middle)[0]!.text, /Leaf done\./);
  assert.equal(running.has(middle), true);
  assert.equal(toParent().length, 0);

  // Middle's answer goes up as one report, in place of the interim one.
  finish(middle, 'All done.');
  assert.equal(toParent().length, 1);
  assert.match(toParent()[0]!.text, /All done\.[\s\S]*This replaces 1 earlier/);
  assert.doesNotMatch(toParent()[0]!.text, /waiting/);

  // The parent answers that report and has nobody above it. Nothing goes back down: no thread got a new turn.
  finish(parent.id, 'Noted.');
  assert.deepEqual(
    sent.map(m => m.threadId),
    [middle, parent.id],
  );

  assert.deepEqual(queue.list(middle), []);
  assert.deepEqual(queue.list(leaf), []);
  queue.dispose();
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
