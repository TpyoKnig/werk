import assert from 'node:assert/strict';
import {execFileSync} from 'node:child_process';
import {
  mkdirSync,
  mkdtempSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {test} from 'node:test';

import {listProviders} from '@n8n-werk/core';
import {
  createTelemetryClient,
  type TelemetryAdapter,
} from '@n8n-werk/telemetry';

import {createHost} from '../src/index.ts';
import {threadStarterHost} from '../src/threads/thread-starter.ts';
import {threadWorktreeHost} from '../src/worktrees/thread-move.ts';
import {testEnv} from './host-env.ts';

const git = (cwd: string, ...args: string[]) =>
  execFileSync('git', args, {cwd, encoding: 'utf8'}).trim();

test('every new worktree is reported once with its kind and source across all creation paths', async () => {
  const created: Record<string, unknown>[] = [];
  const adapter: TelemetryAdapter = {
    name: 'recorder',
    capture(event, properties) {
      if (event === 'worktree_created') created.push(properties);
    },
    identify() {},
    reset() {},
    captureException() {},
    setSuperProperties() {},
    setEnabled() {},
    async flush() {},
    async shutdown() {},
  };

  const base = realpathSync(mkdtempSync(join(tmpdir(), 'loop-wt-telemetry-')));
  const repo = join(base, 'repo');
  mkdirSync(repo);
  git(repo, 'init', '-q', '-b', 'main');
  writeFileSync(join(repo, 'README.md'), 'hello\n');
  git(repo, 'add', '.');
  git(
    repo,
    '-c',
    'user.name=Test',
    '-c',
    'user.email=test@example.com',
    'commit',
    '-q',
    '-m',
    'init',
  );

  // Two outside worktrees on disk to test importWorktrees and createWorktree({adopt}).
  const outside1 = join(base, 'outside-1');
  const outside2 = join(base, 'outside-2');
  git(repo, 'worktree', 'add', '-q', '-b', 'ext/one', outside1);
  git(repo, 'worktree', 'add', '-q', '-b', 'ext/two', outside2);

  const host = await createHost({
    env: {
      ...testEnv(join(base, 'data')),
      telemetry: createTelemetryClient({adapter, enabled: true}),
    },
    loadCatalog: false,
  });

  const drain = () =>
    created.splice(0).map(({kind, source}) => ({kind, source}));

  try {
    const {store} = host.context;
    const project = store.createProject({
      name: 'demo',
      sources: [{kind: 'folder', path: repo}],
    });

    // 1. Manual worktree creation by user.
    const manual = await host.handlers.createWorktree(project.id, {
      branch: 'feat/manual',
      placement: 'local',
    });

    assert.ok(manual.worktreeId);
    assert.deepEqual(drain(), [{kind: 'local', source: 'user'}]);

    // Failed createWorktree (branch already exists) must not emit.
    await assert.rejects(async () =>
      host.handlers.createWorktree(project.id, {
        branch: 'feat/manual',
        placement: 'local',
      }),
    );

    assert.deepEqual(drain(), []);

    // 2. Import an outside worktree via importWorktrees.
    const imported = await host.handlers.importWorktrees(project.id, [
      outside1,
    ]);
    assert.match(imported.message, /Added 1 worktree/);
    assert.deepEqual(drain(), [{kind: 'local', source: 'import'}]);

    // 3. Adopt an outside worktree via createWorktree({adopt}).
    const adopted = await host.handlers.createWorktree(project.id, {
      adopt: outside2,
      placement: 'local',
    });

    assert.ok(adopted.worktreeId);
    assert.deepEqual(drain(), [{kind: 'local', source: 'import'}]);

    // 4. Board creates a managed worktree.
    await host.handlers.updateSettings({featureFlags: {board: true}});
    await host.handlers.sendToBoard({projectId: project.id, title: 'Ship fix'});
    assert.deepEqual(drain(), [{kind: 'local', source: 'board'}]);

    // 5. Agent moves a thread into a new worktree (werk_worktree).
    const userThread = store.createThread(project.id, 'Main task');
    const mover = threadWorktreeHost(host.context, userThread.id);
    const moveProposal = await mover.plan({
      action: 'create',
      branch: 'feat/agent-move',
    });

    assert.equal(moveProposal.action, 'create');
    await mover.apply({domain: 'worktree', ...moveProposal, carry: false});
    assert.deepEqual(drain(), [{kind: 'local', source: 'agent'}]);

    // 6. Agent starts a child thread in a new worktree (werk_threads).
    // Add a dummy model and stub runtime/startTurn so no external LLM call is made.
    const credId = host.context.settings.addCredential(
      {
        name: 'Anthropic',
        providerId: 'anthropic',
        adapter: 'anthropic',
        apiKey: 'sk-ant-test',
      },
      listProviders(host.context.catalog),
    );

    host.context.settings.addModels(
      [
        {
          kind: 'custom',
          name: 'Test Model',
          modelId: 'test-model',
          contextWindow: 200_000,
          reasoning: [],
          credentialId: credId,
        },
      ],
      host.context.catalog,
    );

    host.context.runtime = (() => ({})) as never;
    host.context.startTurn = (async () => {}) as never;
    const starter = threadStarterHost(host.context, userThread.id);
    const agentPlan = await starter.plan({
      title: 'Subtask',
      prompt: 'Do the work',
      branch: 'feat/agent-child',
    });

    await starter.start({domain: 'thread', ...agentPlan}, false);
    assert.deepEqual(drain(), [{kind: 'local', source: 'agent'}]);

    // 7. Bot starts a child thread in a new worktree (werk_threads).
    const savedBot = await host.handlers.saveBot(null, {
      name: 'Helper',
      job: 'Assist with tasks',
      mcpServers: [],
      policy: 'ask',
      routines: [],
    });

    const botStarter = threadStarterHost(host.context, savedBot.threadId);
    const botPlan = await botStarter.plan({
      title: 'Bot subtask',
      prompt: 'Do the bot work',
      project: project.name,
      branch: 'feat/bot-child',
    });

    await botStarter.start({domain: 'thread', ...botPlan}, false);
    assert.deepEqual(drain(), [{kind: 'local', source: 'bot'}]);

    // 8. Cloud placement worktree reports kind: 'cloud'.
    store.addWorktree(project.id, {
      id: 'cloud-wt-1',
      createdAt: Date.now(),
      repos: [],
      placement: 'cloud',
    });

    assert.deepEqual(drain(), [{kind: 'cloud', source: 'user'}]);
  } finally {
    await host.dispose(100);
    rmSync(base, {recursive: true, force: true});
  }
});
