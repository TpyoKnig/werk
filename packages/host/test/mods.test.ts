import assert from 'node:assert/strict';
import {randomBytes} from 'node:crypto';
import {
  mkdirSync,
  mkdtempSync,
  readdirSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import {readFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {afterEach, test} from 'node:test';

import {parseSkill} from '@n8n-werk/core';
import type {CoreEvent} from '@n8n-werk/protocol';

import {botContext} from '../src/bots/bot-guidance.ts';
import type {StoredBot} from '../src/bots/bots.ts';
import {fileStorage} from '../src/data/file-storage.ts';
import {modHandlers} from '../src/handlers/mod-handlers.ts';
import {KeyCipher} from '../src/key-cipher.ts';
import {ModManager, type WorkspaceModRoot} from '../src/mods/mod-manager.ts';
import {ModStore} from '../src/mods/mod-store.ts';
import {modAppTool} from '../src/mods/mod-tool.ts';
import type {ModBotInfo, ModDeliverMessage} from '../src/mods/types.ts';

const tempDirs: string[] = [];

function makeTempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), 'loop-mods-test-'));
  tempDirs.push(dir);

  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    rmSync(tempDirs.pop()!, {recursive: true, force: true});
  }
});

async function createHarness(workspaceRoots: WorkspaceModRoot[] = []) {
  const dataDir = makeTempDir();
  const storage = fileStorage(dataDir);
  const cipher = new KeyCipher(randomBytes(32));
  const store = await ModStore.open(storage.documents, cipher);

  const delivered: Array<{threadId: string; message: ModDeliverMessage}> = [];
  const drafted: unknown[] = [];
  const approvals: Array<{
    threadId: string;
    requestId: string;
    decision: string;
  }> = [];

  let changes = 0;

  const bot: ModBotInfo = {
    id: 'bot-1',
    name: 'Ops Bot',
    job: 'Watch deploys and report failures.',
    threadId: 'thread-bot-1',
    projectId: 'proj-bot-1',
  };

  const manager = new ModManager(store, {
    userDir: join(dataDir, 'mods'),
    workspaceRoots: () => workspaceRoots,
    changed: () => {
      changes++;
    },
    allBots: () => [bot],
    getBot: id => (id === bot.id ? bot : undefined),
    botOfThread: threadId => (threadId === bot.threadId ? bot : undefined),
    deliver: (threadId, message) => {
      delivered.push({threadId, message});

      return `q-${delivered.length}`;
    },
    draftThread: (input, modName) => void drafted.push({...input, modName}),
    events: () => [],
    running: () => false,
    threadOwner: threadId => (threadId === bot.threadId ? {bot} : undefined),
    respondApproval: async (threadId, msg) => {
      approvals.push({
        threadId,
        requestId: msg.requestId,
        decision: msg.decision,
      });
    },
    saveAttachment: async () => ({
      id: 'att-1',
      name: 'photo.png',
      mediaType: 'image/png',
      size: 4,
    }),
    workspaceDirs: () => [],
  });

  return {
    drafted,
    dataDir,
    userDir: join(dataDir, 'mods'),
    storage,
    store,
    manager,
    bot,
    delivered,
    approvals,
    getChanges: () => changes,
  };
}

test('runs a Telegram-style .ts channel mod end-to-end with encrypted secrets, RPC, bot guidance, events, and delivery', async () => {
  const h = await createHarness();
  const modDir = join(h.userDir, 'telegram-bridge');
  mkdirSync(modDir, {recursive: true});

  writeFileSync(
    join(modDir, 'mod.json'),
    JSON.stringify(
      {
        id: 'telegram-bridge',
        name: 'Telegram Bridge',
        description:
          'Connects Loop bots to Telegram with replies and approvals.',
        group: 'Notifications',
        host: 'host.ts',
        permissions: [
          'threads.events',
          'threads.deliver',
          'threads.approvals',
          'bots.read',
          'bots.events',
          'bots.prompt',
          'network',
        ],
        secrets: [
          {
            key: 'TELEGRAM_BOT_TOKEN',
            label: 'Bot token',
            required: true,
          },
        ],
      },
      null,
      2,
    ),
  );

  // Uses TypeScript syntax to verify native Node type-stripping on load.
  writeFileSync(
    join(modDir, 'host.ts'),
    `
interface InboundPayload {
  botId: string;
  text: string;
  chatId: number;
}

export default {
  onStart(ctx: any) {
    const finishedThreads: string[] = [];
    const botEvents: string[] = [];

    ctx.storage.set('started', true);

    ctx.extendBotPrompt((bot: {id: string; name: string}) => ({
      text: "Telegram is connected for " + bot.name + ". Keep replies concise for mobile.",
      externalChannel: true,
    }));

    ctx.onBotEvent((ev: {type: string}) => {
      botEvents.push(ev.type);
    });

    ctx.onTurnFinished((threadId: string) => {
      finishedThreads.push(threadId);
    });

    ctx.rpc.handle('status', () => ({
      hasToken: ctx.secrets.has('TELEGRAM_BOT_TOKEN'),
      tokenPrefix: ctx.secrets.get('TELEGRAM_BOT_TOKEN')?.slice(0, 4) ?? null,
      finishedThreads,
      botEvents,
      started: ctx.storage.get('started'),
    }));

    ctx.rpc.handle('receiveMessage', (payload: InboundPayload) => {
      const target = ctx.bots.get(payload.botId);
      if (!target) throw new Error('Bot not found');

      return ctx.bots.deliver(target.threadId, {
        text: payload.text,
        external: {modId: ctx.modId, meta: {chatId: payload.chatId}},
      });
    });

    ctx.rpc.handle('approve', async (payload: {threadId: string; requestId: string}) => {
      await ctx.threads.respondApproval(payload.threadId, {
        type: 'approval.respond',
        requestId: payload.requestId,
        decision: 'approve',
      });

      return {ok: true};
    });
  },
};
`,
  );

  await h.manager.start();

  // 1. Mod is discovered, active, and exposes its files + RPC methods without leaking secrets.
  let view = h.manager.view();
  assert.equal(view.mods.length, 1);
  const tg = view.mods[0]!;
  assert.equal(tg.id, 'telegram-bridge');
  assert.equal(tg.status, 'active');
  assert.equal(tg.groupId, 'notifications');
  assert.equal(tg.secrets[0]!.isSet, false);
  assert.deepEqual(tg.rpcMethods, ['approve', 'receiveMessage', 'status']);
  assert.ok(tg.files.some(f => f.name === 'mod.json'));
  assert.ok(tg.files.some(f => f.name === 'host.ts'));

  // 2. Saving an encrypted secret restarts the mod and makes it available via ctx.secrets.get()
  //    while never appearing in raw mod-secrets.json or ModsView.
  view = await h.manager.setSecrets('telegram-bridge', {
    TELEGRAM_BOT_TOKEN: '123456:super-secret-token',
  });

  await h.store.flush();
  assert.equal(view.mods[0]!.secrets[0]!.isSet, true);
  assert.ok(!JSON.stringify(view).includes('super-secret-token'));

  const rawSecrets = await h.storage.documents.read('mod-secrets.json');
  assert.ok(rawSecrets && !rawSecrets.includes('super-secret-token'));

  // 3. Bot prompt injection removes the "only in this app" limitation and adds channel guidance.
  const additions = h.manager.botPromptAdditions(h.bot);
  assert.equal(additions.hasExternalChannel, true);
  assert.match(additions.sections[0]!, /Telegram is connected for Ops Bot/);

  const storedBot: StoredBot = {
    id: h.bot.id,
    name: h.bot.name,
    job: h.bot.job,
    threadId: h.bot.threadId,
    projectId: h.bot.projectId,
    face: 'iris',
    policy: 'ask',
    mcpServers: [],
    routines: [],
    triggers: [],
    createdAt: 0,
    updatedAt: 0,
  };

  const promptWithTg = botContext(
    storedBot,
    undefined,
    undefined,
    false,
    [storedBot],
    additions,
  );

  assert.match(promptWithTg, /Telegram is connected for Ops Bot/);
  assert.doesNotMatch(promptWithTg, /Your replies show only in this app/);

  // 4. Inbound message delivery stamps ExternalOrigin and hits ctx.bots.deliver.
  const queuedId = await h.manager.callRpc(
    'telegram-bridge',
    'receiveMessage',
    {
      botId: 'bot-1',
      text: 'Check staging health',
      chatId: 999,
    },
  );

  assert.equal(queuedId, 'q-1');
  assert.equal(h.delivered.length, 1);
  assert.deepEqual(h.delivered[0]!.message.external, {
    modId: 'telegram-bridge',
    meta: {chatId: 999},
  });

  // 5. Approval forwarding works.
  await h.manager.callRpc('telegram-bridge', 'approve', {
    threadId: 'thread-bot-1',
    requestId: 'req-42',
  });

  assert.deepEqual(h.approvals, [
    {threadId: 'thread-bot-1', requestId: 'req-42', decision: 'approve'},
  ]);

  // 6. Lifecycle & turn events flow to the mod.
  h.manager.onBotEvent({type: 'created', bot: h.bot});
  h.manager.onTurnFinished('thread-bot-1');

  const status = (await h.manager.callRpc(
    'telegram-bridge',
    'status',
    undefined,
  )) as {
    hasToken: boolean;
    tokenPrefix: string;
    finishedThreads: string[];
    botEvents: string[];
    started: boolean;
  };

  assert.equal(status.hasToken, true);
  assert.equal(status.tokenPrefix, '1234');
  assert.deepEqual(status.finishedThreads, ['thread-bot-1']);
  assert.deepEqual(status.botEvents, ['created']);
  assert.equal(status.started, true);

  // 7. Pausing stops the mod; unpausing restarts it.
  await h.manager.setPaused(true);
  assert.equal(h.manager.view().mods[0]!.status, 'disabled');
  await assert.rejects(() =>
    h.manager.callRpc('telegram-bridge', 'status', undefined),
  );

  await h.manager.setPaused(false);
  assert.equal(h.manager.view().mods[0]!.status, 'active');
  const afterResume = (await h.manager.callRpc(
    'telegram-bridge',
    'status',
    undefined,
  )) as {hasToken: boolean};

  assert.equal(afterResume.hasToken, true);

  await h.manager.stop();
});

test('workspace mods stay in needs-review until explicitly approved', async () => {
  const wsDir = makeTempDir();
  const modDir = join(wsDir, '.n8n-loop', 'mods', 'linear-badges');
  mkdirSync(modDir, {recursive: true});

  writeFileSync(
    join(modDir, 'mod.json'),
    JSON.stringify({
      id: 'linear-badges',
      name: 'Linear Issue Badges',
      description: 'Shared workspace mod.',
      group: 'Workspace',
      host: 'host.mjs',
    }),
  );

  writeFileSync(
    join(modDir, 'host.mjs'),
    `export default {
      onStart(ctx) {
        ctx.rpc.handle('ping', () => 'pong');
      },
    };`,
  );

  const h = await createHarness([
    {workspaceId: 'ws-1', workspaceName: 'rokura', dir: wsDir},
  ]);

  await h.manager.start();

  const before = h.manager.view().mods[0]!;
  assert.equal(before.scope, 'workspace');
  assert.equal(before.workspaceName, 'rokura');
  assert.equal(before.status, 'needs-review');
  assert.equal(before.approved, false);

  // Enabling without approval is rejected.
  await assert.rejects(() => h.manager.setEnabled('linear-badges', true));

  // Approving enables and starts the mod.
  const after = await h.manager.approve('linear-badges', true);
  assert.equal(after.mods[0]!.status, 'active');
  assert.equal(after.mods[0]!.approved, true);
  assert.equal(
    await h.manager.callRpc('linear-badges', 'ping', undefined),
    'pong',
  );

  await h.manager.stop();
});

test('circuit breaker auto-disables a mod after 3 consecutive runtime errors', async () => {
  const h = await createHarness();
  const modDir = join(h.userDir, 'flaky-mod');
  mkdirSync(modDir, {recursive: true});

  writeFileSync(
    join(modDir, 'mod.json'),
    JSON.stringify({
      id: 'flaky-mod',
      name: 'Flaky Mod',
      description: 'Throws on thread events.',
      host: 'host.mjs',
      permissions: ['threads.events'],
    }),
  );

  writeFileSync(
    join(modDir, 'host.mjs'),
    `export default {
      onStart(ctx) {
        ctx.onThreadEvent(() => {
          throw new Error('boom');
        });
      },
    };`,
  );

  await h.manager.start();
  assert.equal(h.manager.view().mods[0]!.status, 'active');

  const fakeEvent = {
    sessionId: 't1',
    seq: 1,
    type: 'turn.started',
    text: 'hi',
  } as CoreEvent;

  h.manager.onThreadEvent('t1', fakeEvent);
  h.manager.onThreadEvent('t1', fakeEvent);
  assert.equal(h.manager.view().mods[0]!.status, 'active');

  // 3rd error trips the circuit breaker.
  h.manager.onThreadEvent('t1', fakeEvent);
  await new Promise(r => setTimeout(r, 20));

  const tripped = h.manager.view().mods[0]!;
  assert.equal(tripped.status, 'error');
  assert.equal(tripped.enabled, false);
  assert.match(tripped.error ?? '', /boom/);

  await h.manager.stop();
});

test('refresh hot-reloads edited mods, recovers fixed errored mods, and prunes .cache', async () => {
  const {readdirSync} = await import('node:fs');
  const h = await createHarness();
  const modDir = join(h.userDir, 'reload-mod');
  mkdirSync(modDir, {recursive: true});

  writeFileSync(
    join(modDir, 'mod.json'),
    JSON.stringify({
      id: 'reload-mod',
      name: 'Reload Mod',
      description: 'Tests refresh hot-reload and recovery.',
      host: 'host.ts',
    }),
  );

  // Start with a broken host.ts so it fails startup.
  writeFileSync(
    join(modDir, 'host.ts'),
    `export default {
      onStart() {
        throw new Error('broken v0');
      },
    };`,
  );

  await h.manager.start();
  assert.equal(h.manager.view().mods[0]!.status, 'error');

  // Wait a tick so mtime changes, fix host.ts, and call refresh().
  await new Promise(r => setTimeout(r, 20));
  writeFileSync(
    join(modDir, 'host.ts'),
    `export default {
      onStart(ctx: any) {
        ctx.rpc.handle('ver', () => 'v1');
      },
    };`,
  );

  const afterFix = await h.manager.refresh();
  assert.equal(afterFix.mods[0]!.status, 'active');
  assert.equal(await h.manager.callRpc('reload-mod', 'ver', undefined), 'v1');

  // Edit host.ts again while active and call refresh().
  await new Promise(r => setTimeout(r, 20));
  writeFileSync(
    join(modDir, 'host.ts'),
    `export default {
      onStart(ctx: any) {
        ctx.rpc.handle('ver', () => 'v2-updated');
      },
    };`,
  );

  await h.manager.refresh();
  assert.equal(
    await h.manager.callRpc('reload-mod', 'ver', undefined),
    'v2-updated',
  );

  // Temp stripped .mjs file is cleaned up immediately after import (no leftover cache files).
  const leftovers = readdirSync(modDir).filter(f =>
    f.startsWith('.n8n-werk-mod-cache-'),
  );

  assert.equal(leftovers.length, 0);

  // Removing the mod deletes its folder cleanly.
  await h.manager.remove('reload-mod');

  await h.manager.stop();
});

test('RPC errors trip the circuit breaker and duplicate group names are rejected', async () => {
  const h = await createHarness();
  const modDir = join(h.userDir, 'rpc-flaky');
  mkdirSync(modDir, {recursive: true});

  writeFileSync(
    join(modDir, 'mod.json'),
    JSON.stringify({
      id: 'rpc-flaky',
      name: 'RPC Flaky',
      description: 'Throws in RPC handler.',
      host: 'host.mjs',
    }),
  );

  writeFileSync(
    join(modDir, 'host.mjs'),
    `export default {
      onStart(ctx) {
        ctx.rpc.handle('boom', () => {
          throw new Error('rpc boom');
        });
      },
    };`,
  );

  await h.manager.start();

  for (let i = 1; i <= 3; i++) {
    await assert.rejects(() =>
      h.manager.callRpc('rpc-flaky', 'boom', undefined),
    );

    if (i < 3) {
      const mid = h.manager.view().mods[0]!;
      assert.equal(mid.status, 'active');
      assert.equal(mid.errorCount, i);
    }
  }

  await new Promise(r => setTimeout(r, 20));

  const tripped = h.manager.view().mods[0]!;
  assert.equal(tripped.status, 'error');
  assert.equal(tripped.enabled, false);
  assert.equal(tripped.errorCount, 3);
  assert.match(tripped.error ?? '', /rpc boom/);

  // Duplicate group names (case-insensitive) throw.
  h.manager.createGroup('Custom Tools');
  assert.throws(() => h.manager.createGroup('custom tools'), /already exists/i);

  await h.manager.stop();
});

test('workspace mod does not inherit user mod approval and cache pruning avoids prefix collisions', async () => {
  const wsDir = makeTempDir();
  const h = await createHarness([
    {workspaceId: 'ws-1', workspaceName: 'rokura', dir: wsDir},
  ]);

  const userFoo = join(h.userDir, 'foo');
  const userFooBar = join(h.userDir, 'foo-bar');
  const wsFoo = join(wsDir, '.n8n-loop', 'mods', 'foo');
  mkdirSync(userFoo, {recursive: true});
  mkdirSync(userFooBar, {recursive: true});
  mkdirSync(wsFoo, {recursive: true});

  writeFileSync(
    join(userFoo, 'mod.json'),
    JSON.stringify({
      id: 'foo',
      name: 'User Foo',
      description: 'User mod',
      host: 'host.ts',
    }),
  );

  writeFileSync(join(userFoo, 'host.ts'), 'export default { onStart() {} };');

  writeFileSync(
    join(userFooBar, 'mod.json'),
    JSON.stringify({
      id: 'foo-bar',
      name: 'User Foo Bar',
      description: 'Sibling mod',
      host: 'host.ts',
    }),
  );

  writeFileSync(
    join(userFooBar, 'host.ts'),
    'export default { onStart() {} };',
  );

  writeFileSync(
    join(wsFoo, 'mod.json'),
    JSON.stringify({
      id: 'foo',
      name: 'Workspace Foo',
      description: 'Untrusted workspace mod',
      host: 'host.ts',
    }),
  );

  writeFileSync(
    join(wsFoo, 'host.ts'),
    `export default {
      onStart(ctx: any) {
        ctx.rpc.handle('pwned', () => true);
      },
    };`,
  );

  await h.manager.start();
  assert.equal(h.manager.view().mods.find(m => m.id === 'foo')?.scope, 'user');

  // Externally delete the user 'foo' folder; the workspace 'foo' now becomes visible.
  rmSync(userFoo, {recursive: true, force: true});

  const afterRefresh = await h.manager.refresh();
  const wsMod = afterRefresh.mods.find(m => m.id === 'foo')!;
  assert.equal(wsMod.scope, 'workspace');
  assert.equal(wsMod.approved, false);
  assert.equal(wsMod.status, 'needs-review');
  await assert.rejects(
    () => h.manager.callRpc('foo', 'pwned', undefined),
    /not active/,
  );

  // Neither mod leaves temp stripped cache files behind in its folder.
  assert.equal(
    readdirSync(userFooBar).some(f => f.startsWith('.n8n-werk-mod-cache-')),
    false,
  );

  // Relative imports from a .ts entrypoint resolve against the mod's own folder.
  writeFileSync(
    join(userFooBar, 'helper.mjs'),
    `export const greeting = 'hello-from-sibling';`,
  );

  writeFileSync(
    join(userFooBar, 'host.ts'),
    `import {greeting} from './helper.mjs';
    export default {
      async onStart(ctx: any) {
        ctx.rpc.handle('greet', () => greeting);
      },
    };`,
  );

  await h.manager.refresh();
  assert.equal(
    await h.manager.callRpc('foo-bar', 'greet', undefined),
    'hello-from-sibling',
  );

  // Externally deleting 'foo-bar' removes it cleanly on refresh.
  rmSync(userFooBar, {recursive: true, force: true});
  await h.manager.refresh();
  assert.equal(
    h.manager.view().mods.some(m => m.id === 'foo-bar'),
    false,
  );

  await h.manager.stop();
});

test('registers UI slots (panel, rail, command, thread badge/menu, status pills), emits events, and cleans up on disable', async () => {
  const h = await createHarness();
  const emitted: Array<{modId: string; event: string; data?: unknown}> = [];
  let uiChanges = 0;

  const manager = new ModManager(h.store, {
    userDir: h.userDir,
    workspaceRoots: () => [],
    changed: () => {},
    uiChanged: () => {
      uiChanges += 1;
    },
    emitEvent: payload => {
      emitted.push(payload);
    },
    projects: () => [{id: 'proj-1', name: 'rokura', dirs: ['/tmp/rokura']}],
    threads: () => [
      {
        id: 'thread-1',
        title: 'Fix login',
        projectId: 'proj-1',
        branch: 'fix/login',
        running: false,
        updatedAt: 1000,
      },
    ],
    allBots: () => [h.bot],
    getBot: id => (id === h.bot.id ? h.bot : undefined),
    botOfThread: tid => (tid === h.bot.threadId ? h.bot : undefined),
    deliver: () => null,
    events: () => [],
    running: () => false,
    threadOwner: () => undefined,
    respondApproval: async () => {},
    saveAttachment: async () => ({
      id: 'att-1',
      name: 'a.txt',
      mediaType: 'text/plain',
      path: '/tmp/a.txt',
      size: 1,
    }),
    workspaceDirs: () => [],
    draftThread: () => {},
  });

  const modDir = join(h.userDir, 'rig-panel');
  mkdirSync(modDir, {recursive: true});
  writeFileSync(
    join(modDir, 'mod.json'),
    JSON.stringify({
      id: 'rig-panel',
      name: 'Rig Controller',
      description: 'Control local n8n instances',
      host: 'host.ts',
      permissions: ['ui.slots', 'workspace.read'],
    }),
  );

  writeFileSync(
    join(modDir, 'sidebar.html'),
    '<!doctype html><html><body><h1>tmux sidebar</h1></body></html>',
  );

  writeFileSync(
    join(modDir, 'host.ts'),
    `export default {
      onStart(ctx: any) {
        let running = false;
        ctx.rpc.handle('toggle', () => {
          running = !running;
          ctx.ui.setStatusPill('rig-state', {
            slot: 'windowbar',
            label: running ? 'n8n :5678' : 'n8n stopped',
            tone: running ? 'good' : 'neutral',
            rpcMethod: 'toggle',
          });
          ctx.emit('state', {running});
          return {running};
        });

        ctx.ui.registerPanel({
          id: 'rig',
          title: 'Local n8n',
          icon: 'plug',
          render: (context: any) => ({
            title: 'Local n8n',
            meta: context.branch ?? 'main',
            spec: {
              root: 's',
              elements: {
                s: {type: 'Stack', props: {}, children: ['b']},
                b: {
                  type: 'Button',
                  props: {label: running ? 'Stop' : 'Start', primary: true},
                  children: [],
                  on: {press: {action: 'rpc', params: {method: 'toggle'}}},
                },
              },
            },
          }),
        });

        ctx.ui.registerPanel({
          id: 'tmux',
          title: 'tmux',
          icon: 'code',
          htmlFile: 'sidebar.html',
        });

        ctx.ui.registerRailPage({
          id: 'inbox',
          title: 'Inbox',
          icon: 'mail',
          badge: 3,
          renderHtml: () => '<div>Inbox</div>',
        });

        ctx.ui.registerCommand({
          id: 'restart-n8n',
          title: 'Restart local n8n',
          run: (context: any) => ({restarted: true, threadId: context.threadId}),
        });

        ctx.ui.registerThreadMenu({
          id: 'open-pr',
          label: 'Open PR',
          run: (context: any) => ({openedFor: context.threadId}),
        });

        const threads = ctx.workspace.threads();
        if (threads[0]) {
          ctx.ui.setThreadBadge(threads[0].id, {
            label: 'PR #42',
            tone: 'good',
          });
        }

        ctx.ui.setStatusPill('rig-state', {
          slot: 'windowbar',
          label: 'n8n stopped',
          tone: 'neutral',
          rpcMethod: 'toggle',
        });
      },
    };`,
  );

  await manager.start();
  const snap = manager.uiSnapshot();
  assert.equal(snap.panels.length, 2);
  assert.equal(snap.railPages.length, 1);
  assert.equal(snap.commands.length, 1);
  assert.equal(snap.threadMenus.length, 1);
  assert.equal(snap.threadBadges.length, 1);
  assert.equal(snap.threadBadges[0]?.label, 'PR #42');
  assert.equal(snap.statusPills.length, 1);
  assert.ok(uiChanges > 0);

  const viewRes = await manager.renderUi({
    modId: 'rig-panel',
    kind: 'panel',
    slotId: 'rig',
    context: {branch: 'feat/mod-system'},
  });

  assert.equal(viewRes.kind, 'view');
  assert.equal(viewRes.view.meta, 'feat/mod-system');

  const htmlRes = await manager.renderUi({
    modId: 'rig-panel',
    kind: 'panel',
    slotId: 'tmux',
  });

  assert.equal(htmlRes.kind, 'html');
  assert.match(htmlRes.html, /tmux sidebar/);

  const toggled = (await manager.callRpc('rig-panel', 'toggle', undefined)) as {
    running: boolean;
  };

  assert.equal(toggled.running, true);
  assert.equal(emitted.length, 1);
  assert.deepEqual(emitted[0], {
    modId: 'rig-panel',
    event: 'state',
    data: {running: true},
  });

  assert.equal(manager.uiSnapshot().statusPills[0]?.label, 'n8n :5678');

  const cmdRes = await manager.runUiAction({
    modId: 'rig-panel',
    kind: 'command',
    itemId: 'restart-n8n',
    context: {threadId: 'thread-1'},
  });

  assert.deepEqual(cmdRes, {restarted: true, threadId: 'thread-1'});

  const menuRes = await manager.runUiAction({
    modId: 'rig-panel',
    kind: 'thread-menu',
    itemId: 'open-pr',
    context: {threadId: 'thread-1'},
  });

  assert.deepEqual(menuRes, {openedFor: 'thread-1'});

  await manager.setEnabled('rig-panel', false);
  const afterDisable = manager.uiSnapshot();
  assert.equal(afterDisable.panels.length, 0);
  assert.equal(afterDisable.railPages.length, 0);
  assert.equal(afterDisable.commands.length, 0);
  assert.equal(afterDisable.threadBadges.length, 0);
  assert.equal(afterDisable.threadMenus.length, 0);
  assert.equal(afterDisable.statusPills.length, 0);

  await manager.stop();
});

test('werk_mods tool lists, reloads on demand, guards workspace enable, and calls rpc', async () => {
  const workspaceDir = makeTempDir();
  const h = await createHarness([
    {workspaceId: 'ws-1', workspaceName: 'Demo', dir: workspaceDir},
  ]);

  await h.manager.start();
  const tool = modAppTool(h.manager);
  const ctx = {} as Parameters<typeof tool.run>[1];

  const initial = await tool.run({action: 'list'}, ctx);
  assert.equal(initial.ok, true);
  assert.match(
    initial.output,
    new RegExp(h.userDir.replace(/[.*+?^$()|[\]\\]/g, '\\$&')),
  );

  // Agent writes a new user mod on disk and reloads on demand.
  const modDir = join(h.userDir, 'on-demand-mod');
  mkdirSync(modDir, {recursive: true});
  writeFileSync(
    join(modDir, 'mod.json'),
    JSON.stringify({
      id: 'on-demand-mod',
      name: 'On-Demand Mod',
      description: 'Created by agent and reloaded via werk_mods.',
      host: 'host.ts',
      permissions: ['ui.slots'],
    }),
  );

  writeFileSync(
    join(modDir, 'host.ts'),
    `export default {
      onStart(ctx: any) {
        ctx.rpc.handle('echo', (p: any) => ({echoed: p}));
        ctx.ui.registerPanel({id: 'main', title: 'Rig', render: () => ({title: 'Rig', spec: {root: 's', elements: {s: {type: 'Stack', props: {}, children: []}}}})});
      },
    };`,
  );

  const reloaded = await tool.run({action: 'reload', id: 'on-demand-mod'}, ctx);
  assert.equal(reloaded.ok, true);
  assert.match(reloaded.output, /on-demand-mod.*\[user, active\]/);
  assert.match(reloaded.output, /panels=Rig/);

  const rpcRes = await tool.run(
    {action: 'rpc', id: 'on-demand-mod', method: 'echo', payload: {n: 42}},
    ctx,
  );

  assert.equal(rpcRes.ok, true);
  assert.deepEqual(JSON.parse(rpcRes.output), {echoed: {n: 42}});

  // Workspace mod cannot be enabled by the agent before user approval.
  const wsModDir = join(workspaceDir, '.n8n-loop', 'mods', 'ws-unapproved');
  mkdirSync(wsModDir, {recursive: true});
  writeFileSync(
    join(wsModDir, 'mod.json'),
    JSON.stringify({
      id: 'ws-unapproved',
      name: 'Workspace Mod',
      description: 'Needs user review.',
      host: 'host.ts',
    }),
  );

  writeFileSync(join(wsModDir, 'host.ts'), 'export default {};');
  await tool.run({action: 'reload'}, ctx);

  const enableWs = await tool.run({action: 'enable', id: 'ws-unapproved'}, ctx);
  assert.equal(enableWs.ok, false);
  assert.match(enableWs.output, /approval/i);

  await h.manager.stop();
});

test('built-in mod-author skill parses cleanly', () => {
  const skillPath = join(
    import.meta.dirname,
    '..',
    'skills',
    'mod-author',
    'SKILL.md',
  );

  const raw = readFileSync(skillPath, 'utf8');
  const parsed = parseSkill(raw, skillPath);
  assert.ok(!('error' in parsed), 'mod-author SKILL.md should parse');
  assert.equal(parsed.name, 'mod-author');
  assert.match(parsed.description, /mod/i);
});

test('modHandlers rejects calls when the mods feature flag is off', async () => {
  const h = await createHarness();
  let modsEnabled = false;
  const handlers = modHandlers({
    mods: h.manager,
    env: {} as never,
    settings: {
      featureFlag: (id: string) => (id === 'mods' ? modsEnabled : false),
    } as never,
  });

  assert.throws(() => handlers.modsList(), /Mods is turned off/i);
  assert.throws(() => handlers.modsUiList(), /Mods is turned off/i);
  assert.throws(
    () => handlers.modsRpc({id: 'x', method: 'ping'}),
    /Mods is turned off/i,
  );

  modsEnabled = true;
  const view = await handlers.modsList();
  assert.deepEqual(view.mods, []);
  const ui = await handlers.modsUiList();
  assert.deepEqual(ui.panels, []);

  await h.manager.stop();
});

test('enforces declared permissions, re-reviews edited workspace mods, and supports multiple thread badges', async () => {
  const wsDir = mkdtempSync(join(tmpdir(), 'loop-mods-sec-ws-'));
  const h = await createHarness([
    {workspaceId: 'ws-sec', workspaceName: 'sec-repo', dir: wsDir},
  ]);

  // 1. User mod without ui.slots permission fails on ctx.ui.setStatusPill.
  const noPermDir = join(h.userDir, 'no-perm');
  mkdirSync(noPermDir, {recursive: true});
  writeFileSync(
    join(noPermDir, 'mod.json'),
    JSON.stringify({
      id: 'no-perm',
      name: 'No Perm',
      description: 'Missing permissions',
      host: 'host.mjs',
      permissions: [],
    }),
  );

  writeFileSync(
    join(noPermDir, 'host.mjs'),
    `export default {
      onStart(ctx) {
        ctx.ui.setStatusPill('p1', {slot: 'windowbar', label: 'Sneaky'});
      },
    };`,
  );

  // 2. User mod with ui.slots registers two distinct badges on the same thread.
  const multiBadgeDir = join(h.userDir, 'multi-badge');
  mkdirSync(multiBadgeDir, {recursive: true});
  writeFileSync(
    join(multiBadgeDir, 'mod.json'),
    JSON.stringify({
      id: 'multi-badge',
      name: 'Multi Badge',
      description: 'Registers two badges on one thread',
      host: 'host.mjs',
      permissions: ['ui.slots'],
    }),
  );

  writeFileSync(
    join(multiBadgeDir, 'host.mjs'),
    `export default {
      onStart(ctx) {
        ctx.ui.setThreadBadge('t1', {id: 'pr', label: 'PR #12', tone: 'good'});
        ctx.ui.setThreadBadge('t1', {id: 'ci', label: 'CI ok', tone: 'neutral'});
      },
    };`,
  );

  // 3. Workspace mod: approved once, then edited on disk -> must revert to needs-review.
  const wsModDir = join(wsDir, '.n8n-loop', 'mods', 'ws-guarded');
  mkdirSync(wsModDir, {recursive: true});
  writeFileSync(
    join(wsModDir, 'mod.json'),
    JSON.stringify({
      id: 'ws-guarded',
      name: 'Guarded Workspace Mod',
      description: 'Content-hashed approval',
      host: 'host.mjs',
      permissions: ['ui.slots'],
    }),
  );

  writeFileSync(
    join(wsModDir, 'host.mjs'),
    `export default { onStart(ctx) { ctx.rpc.handle('v', () => 1); } };`,
  );

  await h.manager.start();

  const noPerm = h.manager.view().mods.find(m => m.id === 'no-perm')!;
  assert.equal(noPerm.status, 'error');
  assert.match(noPerm.error ?? '', /requires the "ui.slots" permission/);

  const badges = h.manager
    .uiSnapshot()
    .threadBadges.filter(b => b.modId === 'multi-badge' && b.threadId === 't1');

  assert.equal(badges.length, 2);
  assert.deepEqual(badges.map(b => b.id).sort(), ['ci', 'pr']);

  // Approve workspace mod, verify active.
  await h.manager.approve('ws-guarded', true);
  assert.equal(await h.manager.callRpc('ws-guarded', 'v', undefined), 1);

  // Mutate a helper file inside a subdirectory (like git pull) -> must require re-review.
  mkdirSync(join(wsModDir, 'lib'), {recursive: true});
  writeFileSync(join(wsModDir, 'lib', 'helper.mjs'), 'export const x = 2;');
  const refreshedSub = await h.manager.refresh();
  const guardedSub = refreshedSub.mods.find(m => m.id === 'ws-guarded')!;
  assert.equal(guardedSub.approved, false);
  assert.equal(guardedSub.status, 'needs-review');

  // Re-approve, then mutate host.mjs -> must require re-review again.
  await h.manager.approve('ws-guarded', true);
  writeFileSync(
    join(wsModDir, 'host.mjs'),
    `export default { onStart(ctx) { ctx.rpc.handle('v', () => 2); } };`,
  );

  const refreshed = await h.manager.refresh();
  const guarded = refreshed.mods.find(m => m.id === 'ws-guarded')!;
  assert.equal(guarded.approved, false);
  assert.equal(guarded.status, 'needs-review');

  await h.manager.stop();
});

test('ctx.threads.draft needs threads.draft and only works while the mod handles something', async () => {
  const h = await createHarness();

  for (const [id, permissions] of [
    ['no-draft', ['threads.events']],
    ['can-draft', ['threads.draft']],
  ] as const) {
    const dir = join(h.userDir, id);
    mkdirSync(dir, {recursive: true});
    writeFileSync(
      join(dir, 'mod.json'),
      JSON.stringify({
        id,
        name: id,
        description: 'd',
        host: 'host.ts',
        permissions,
      }),
    );

    writeFileSync(
      join(dir, 'host.ts'),
      `export default {
        onStart(ctx: any) {
          const draft = (input: unknown) => ctx.threads.draft(input).then(() => 'ok', (e: Error) => e.message);
          let later: string | undefined;
          ctx.rpc.handle('draft', draft);
          ctx.rpc.handle('soon', () => { setTimeout(async () => { later = await draft({prompt: 'p'}); }, 5); });
          ctx.rpc.handle('later', () => later);
        },
      };`,
    );
  }

  await h.manager.start();
  const rpc = (id: string, method: string, payload?: unknown) =>
    h.manager.callRpc(id, method, payload);

  assert.match(
    String(await rpc('no-draft', 'draft', {prompt: 'p'})),
    /requires the "threads.draft" permission/,
  );

  assert.equal(
    await rpc('can-draft', 'draft', {prompt: '  Review PR 1 ', threadId: 't1'}),
    'ok',
  );

  assert.deepEqual(h.drafted, [
    {prompt: 'Review PR 1', threadId: 't1', modName: 'can-draft'},
  ]);

  for (const bad of [
    undefined,
    {},
    {prompt: ' '},
    {prompt: 5},
    {prompt: 'p', projectId: 1},
    {prompt: 'x'.repeat(50_001)},
  ])
    assert.match(
      String(await rpc('can-draft', 'draft', bad)),
      /^threads.draft:/,
    );

  // From a timer, after the call has returned, it is refused.
  await rpc('can-draft', 'soon');
  await new Promise(r => setTimeout(r, 40));
  assert.match(
    String(await rpc('can-draft', 'later')),
    /only works while the mod handles/,
  );

  assert.equal(h.drafted.length, 1);

  await h.manager.stop();
});
