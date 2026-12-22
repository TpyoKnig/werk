import assert from 'node:assert/strict';
import {mkdirSync, mkdtempSync, readFileSync, rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {after, test} from 'node:test';

import type {BotInput} from '@n8n-werk/protocol/host-api/bots';

import type {AppContext} from '../src/app-context.ts';
import {composeBots} from '../src/composition/bots.ts';
import {mergeProjectRecord} from '../src/data/host-bindings.ts';
import {MemoryDocuments} from '../src/data/memory-storage.ts';
import {SettingsStore} from '../src/stores/settings-store.ts';
import {WorkspaceStore} from '../src/stores/workspace-store.ts';
import {workspaceView} from '../src/views/workspace.ts';
import {testEnv} from './host-env.ts';

const tempDirs: string[] = [];

after(() => {
  for (const dir of tempDirs) rmSync(dir, {recursive: true, force: true});
});

function makeTempWorkspace() {
  const home = mkdtempSync(join(tmpdir(), 'werk-bot-ownership-'));
  tempDirs.push(home);
  const dataDir = join(home, 'data');
  const repoDir = join(home, 'repo');
  mkdirSync(dataDir, {recursive: true});
  mkdirSync(repoDir, {recursive: true});

  return {dataDir, repoDir};
}

function makeBotCtx(
  dataDir: string,
  store: WorkspaceStore,
  settings: SettingsStore,
  documents: MemoryDocuments,
  cloudOnly = false,
): AppContext {
  const env = {...testEnv(dataDir), cloudOnly};

  return {
    env,
    store,
    settings,
    storage: {documents},
    threads: {
      applyPolicy: () => {},
      invalidate: () => {},
      status: () => 'idle',
      lastTurnStatus: () => undefined,
      peekEvents: () => [],
      eventsVersion: () => 0,
      liveSession: () => undefined,
      discard: () => {},
    },
    queue: {
      list: () => [],
      add: () => 'q1',
      botQueueState: () => ({paused: false}),
      listBotMessages: () => [],
    },
    events: {push: () => {}},
    telemetry: {track: () => {}},
    attention: {markUnread: () => false},
    isStartingTurn: () => false,
    startTurn: async () => {},
    broadcastWorkspace: () => {},
    broadcastSession: () => {},
  } as unknown as AppContext;
}

const sampleBotInput: BotInput = {
  name: 'Ops Bot',
  job: 'Watch deploys.',
  mcpServers: [],
  access: {},
  policy: 'ask',
  routines: [],
};

test('ProjectRepo persists botId on creation, preserves it on update, and idempotently backfills with setProjectBotId', async () => {
  const {dataDir, repoDir} = makeTempWorkspace();
  const store = await WorkspaceStore.open(null, dataDir);

  const userProject = store.createProject({
    name: 'User App',
    sources: [{kind: 'folder', path: repoDir}],
  });

  const botProject = store.createProject(
    {
      name: 'Ops Bot',
      sources: [{kind: 'folder', path: repoDir}],
    },
    {botId: 'bot-1'},
  );

  assert.equal(userProject.botId, undefined);
  assert.equal(botProject.botId, 'bot-1');
  assert.equal(store.toPublicProject(botProject).botId, 'bot-1');

  // Updating name/sources must preserve botId.
  store.updateProject(botProject.id, {
    name: 'Ops Bot Renamed',
    sources: [{kind: 'folder', path: repoDir}],
  });

  assert.equal(store.project(botProject.id)?.botId, 'bot-1');

  // Backfilling an existing project without botId.
  const legacyBotProject = store.createProject({
    name: 'Legacy Bot',
    sources: [{kind: 'folder', path: repoDir}],
  });

  assert.equal(legacyBotProject.botId, undefined);
  assert.equal(store.setProjectBotId(legacyBotProject.id, 'bot-legacy'), true);
  assert.equal(store.setProjectBotId(legacyBotProject.id, 'bot-legacy'), false);
  assert.equal(store.project(legacyBotProject.id)?.botId, 'bot-legacy');

  await store.file.flush();
  const raw = JSON.parse(
    readFileSync(join(dataDir, 'workspace.json'), 'utf8'),
  ) as {projects: Array<{id: string; botId?: string}>};

  assert.equal(
    raw.projects.find(p => p.id === userProject.id)?.botId,
    undefined,
  );

  assert.equal(raw.projects.find(p => p.id === botProject.id)?.botId, 'bot-1');

  assert.equal(
    raw.projects.find(p => p.id === legacyBotProject.id)?.botId,
    'bot-legacy',
  );
});

test('composeBots stamps botId on new bots and safely backfills legacy bot projects on startup (local and cloudOnly)', async () => {
  for (const cloudOnly of [false, true]) {
    const {dataDir, repoDir} = makeTempWorkspace();
    const env = {...testEnv(dataDir), cloudOnly};
    const store = await WorkspaceStore.open(null, dataDir);
    const settings = await SettingsStore.open(env);
    const documents = new MemoryDocuments();

    const userProject = store.createProject({
      name: 'User Workspace',
      sources: [{kind: 'folder', path: repoDir}],
    });

    // Simulate a pre-upgrade bot whose backing project has no botId yet.
    const legacyProject = store.createProject({
      name: 'Pre-Upgrade Bot',
      sources: [{kind: 'folder', path: repoDir}],
    });

    const legacyThread = store.createThread(
      legacyProject.id,
      'Pre-Upgrade Bot',
    );

    await documents.write(
      'bots.json',
      JSON.stringify({
        bots: [
          {
            id: 'bot-pre-upgrade',
            name: 'Pre-Upgrade Bot',
            job: 'Monitor things.',
            projectId: legacyProject.id,
            threadId: legacyThread.id,
            mcpServers: [],
            access: {},
            policy: 'ask',
            routines: [],
            createdAt: 1,
          },
        ],
      }),
    );

    assert.equal(store.project(legacyProject.id)?.botId, undefined);

    const ctx = makeBotCtx(dataDir, store, settings, documents, cloudOnly);
    const bots = await composeBots(ctx);

    // Startup migration backfilled the legacy bot project without touching the user workspace.
    assert.equal(store.project(legacyProject.id)?.botId, 'bot-pre-upgrade');
    assert.equal(store.project(userProject.id)?.botId, undefined);

    // Creating a new bot stamps botId immediately.
    const created = bots.save(null, sampleBotInput);
    assert.equal(store.project(created.projectId)?.botId, created.id);

    // Persisted to workspace.json cleanly.
    await store.file.flush();
    const persisted = JSON.parse(
      readFileSync(join(dataDir, 'workspace.json'), 'utf8'),
    ) as {projects: Array<{id: string; botId?: string}>};

    assert.equal(
      persisted.projects.find(p => p.id === legacyProject.id)?.botId,
      'bot-pre-upgrade',
    );

    assert.equal(
      persisted.projects.find(p => p.id === created.projectId)?.botId,
      created.id,
    );

    assert.equal(
      persisted.projects.find(p => p.id === userProject.id)?.botId,
      undefined,
    );
  }
});

test('workspaceView falls back to ctx.bots when a bot project has not been stamped yet', async () => {
  const {dataDir, repoDir} = makeTempWorkspace();
  const store = await WorkspaceStore.open(null, dataDir);

  const userProject = store.createProject({
    name: 'User Project',
    sources: [{kind: 'folder', path: repoDir}],
  });

  const unstampedBotProject = store.createProject({
    name: 'Unstamped Bot',
    sources: [{kind: 'folder', path: repoDir}],
  });

  const stampedBotProject = store.createProject(
    {
      name: 'Stamped Bot',
      sources: [{kind: 'folder', path: repoDir}],
    },
    {botId: 'bot-stamped'},
  );

  const view = workspaceView({
    store,
    env: testEnv(dataDir),
    cloud: {available: false} as AppContext['cloud'],
    gitQueue: {list: () => []} as unknown as AppContext['gitQueue'],
    cloudHidden: () => false,
    threads: {
      status: () => 'idle',
      lastTurnStatus: () => undefined,
    } as unknown as AppContext['threads'],
    queue: {list: () => []} as unknown as AppContext['queue'],
    bots: {
      all: () => [
        {id: 'bot-unstamped', projectId: unstampedBotProject.id} as never,
      ],
    },
  });

  const byId = new Map(view.projects.map(p => [p.id, p]));
  assert.equal(byId.get(userProject.id)?.botId, undefined);
  assert.equal(byId.get(unstampedBotProject.id)?.botId, 'bot-unstamped');
  assert.equal(byId.get(stampedBotProject.id)?.botId, 'bot-stamped');
  await store.file.flush();
});

test('mergeProjectRecord preserves and backfills botId during multi-host sync', () => {
  const base: {
    id: string;
    sources: {id: string; kind: string; name: string; path: string}[];
    botId?: string;
  } = {
    id: 'p1',
    sources: [{id: 's1', kind: 'folder', name: 'bot', path: '/tmp/bot'}],
  };

  // Incoming has botId, existing does not -> backfills botId.
  const backfilled = mergeProjectRecord({...base, botId: 'bot-1'}, base);
  assert.ok(backfilled);
  assert.equal(backfilled.botId, 'bot-1');

  // Existing already has botId, incoming does not -> preserves existing, no change needed.
  const preserved = mergeProjectRecord(base, {...base, botId: 'bot-1'});
  assert.equal(preserved, null);
});
