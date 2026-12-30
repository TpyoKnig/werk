import assert from 'node:assert/strict';
import {mkdirSync, mkdtempSync, realpathSync, writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import path from 'node:path';
import {test} from 'node:test';

import {MAX_WORKSPACE_IMAGE_CHARS} from '@n8n-werk/protocol/host-api/types';

import type {AppContext} from '../src/app-context.ts';
import {WorkspaceStore} from '../src/stores/workspace-store.ts';
import {threadWorkspaceHost} from '../src/worktrees/thread-workspace.ts';

async function setup() {
  const dir = mkdtempSync(path.join(tmpdir(), 'loop-project-'));
  const store = await WorkspaceStore.open(null, dir);

  const folder = (name: string) => {
    const p = realpathSync(mkdtempSync(path.join(tmpdir(), `${name}-`)));

    return p;
  };

  const dataDir = folder('data');
  const rokuraDir = folder('rokura');
  const fixDir = path.join(rokuraDir, '.worktrees', 'fix');
  mkdirSync(fixDir, {recursive: true});

  const data = store.createWorkspace({
    name: 'Data Exploration',
    sources: [{kind: 'folder', path: dataDir}],
  });

  const rokura = store.createWorkspace({
    name: 'rokura',
    sources: [{kind: 'folder', path: rokuraDir}],
  });

  // A worktree kept inside its repository, as some setups do.
  store.addWorktree(rokura.id, {
    id: 'wt-fix',
    createdAt: Date.now(),
    repos: [{repoRoot: rokuraDir, path: fixDir, branch: 'fix'}],
  } as never);

  const thread = store.createThread(data.id, 'Look at events', 'model-1');
  store.setActive(data.id, thread.id);
  const calls: string[] = [];

  const ctx = {
    store,
    env: {},
    threads: {
      retarget: (id: string, mounts: {path: string}[], opts: unknown) => {
        calls.push(
          `retarget ${id} ${mounts.map(m => m.path).join(',')} ${JSON.stringify(opts)}`,
        );

        return true;
      },
      invalidate: (id: string) => calls.push(`invalidate ${id}`),
    },
    activate: (workspaceId: string, threadId: string) => {
      store.setActive(workspaceId, threadId);
      calls.push(`activate ${workspaceId} ${threadId}`);
    },
    broadcastWorkspace: () => calls.push('workspace'),
    broadcastSession: () => calls.push('session'),
  } as unknown as AppContext;

  return {store, ctx, data, rokura, thread, dataDir, rokuraDir, fixDir, calls};
}

test("a path in another project names it; the thread's own and unknown ones don't", async () => {
  const {ctx, thread, dataDir, rokuraDir} = await setup();
  const host = threadWorkspaceHost(ctx, thread.id);

  assert.deepEqual(host.placeOf(path.join(rokuraDir, 'src/new-file.ts')), {
    kind: 'workspace',
    path: path.join(rokuraDir, 'src/new-file.ts'),
    name: 'rokura',
    here: 'the Data Exploration workspace',
  });

  assert.equal(host.placeOf(path.join(dataDir, 'a.sql')), undefined);
  assert.equal(host.placeOf('notebooks/a.sql'), undefined);
  assert.equal(host.placeOf('/definitely/not/a/project/x'), undefined);
});

test('the deepest folder wins: a worktree inside its repository is that worktree', async () => {
  const {store, ctx, rokura, fixDir, rokuraDir} = await setup();
  const t = store.createThread(rokura.id, 'Fix login', 'model-1');
  const host = threadWorkspaceHost(ctx, t.id);

  assert.deepEqual(host.placeOf(path.join(fixDir, 'a.ts')), {
    kind: 'worktree',
    path: path.join(fixDir, 'a.ts'),
    name: 'the fix worktree',
    to: 'fix',
    here: 'your main checkout',
  });

  assert.equal(host.placeOf(path.join(rokuraDir, 'a.ts')), undefined);
});

test('plan names both projects and refuses the one the thread is in', async () => {
  const {ctx, thread, rokuraDir} = await setup();
  const host = threadWorkspaceHost(ctx, thread.id);

  assert.deepEqual(
    {...(await host.plan({action: 'move', to: 'ROKURA'})), workspaceId: '…'},
    {
      action: 'move',
      workspaceId: '…',
      from: 'Data Exploration',
      to: 'rokura',
      folders: [rokuraDir],
    },
  );

  await assert.rejects(
    async () => host.plan({action: 'move', to: 'Data Exploration'}),
    /already in/,
  );

  await assert.rejects(
    async () => host.plan({action: 'move', to: 'nope'}),
    /No workspace is called "nope"/,
  );
});

test('moving points the thread, its sandbox and the open view at the new project', async () => {
  const {store, ctx, thread, rokura, rokuraDir, calls} = await setup();
  const host = threadWorkspaceHost(ctx, thread.id);

  const text = await host.apply({
    domain: 'workspace',
    ...(await host.plan({action: 'move', to: 'rokura'})),
  });

  assert.equal(store.thread(thread.id)?.workspaceId, rokura.id);
  assert.equal(store.thread(thread.id)?.worktreeId, null);
  assert.equal(store.activeThreadId, thread.id);
  assert.deepEqual(calls, [
    `retarget ${thread.id} ${rokuraDir} {"unrelated":true}`,
    `invalidate ${thread.id}`,
    `activate ${rokura.id} ${thread.id}`,
  ]);

  assert.match(text, /now in the rokura workspace/);
  // Once moved, rokura is home and Data Exploration is elsewhere.
  assert.equal(host.placeOf(path.join(rokuraDir, 'a.ts')), undefined);
});

test("a thread that isn't open moves without opening it", async () => {
  const {store, ctx, data, thread, calls} = await setup();
  const other = store.createThread(data.id, 'Other', 'model-1');
  store.setActive(data.id, other.id);
  const host = threadWorkspaceHost(ctx, thread.id);

  await host.apply({
    domain: 'workspace',
    ...(await host.plan({action: 'move', to: 'rokura'})),
  });

  assert.equal(store.activeThreadId, other.id);
  assert.deepEqual(calls.slice(-1), ['workspace']);
  assert.ok(!calls.includes('session'));
});

test('a failed sandbox move leaves the thread where it was', async () => {
  const {store, ctx, data, thread} = await setup();

  (ctx.threads as {retarget: unknown}).retarget = () => {
    throw new Error('bad folder');
  };

  const host = threadWorkspaceHost(ctx, thread.id);

  await assert.rejects(
    host.apply({
      domain: 'workspace',
      ...(await host.plan({action: 'move', to: 'rokura'})),
    }),
    /Couldn't move this thread: bad folder/,
  );

  assert.equal(store.thread(thread.id)?.workspaceId, data.id);
});

test('create plans a new local project, validates paths, and defaults the name', async () => {
  const {ctx, thread, rokuraDir} = await setup();
  const newDir = realpathSync(mkdtempSync(path.join(tmpdir(), 'new-proj-')));
  const host = threadWorkspaceHost(ctx, thread.id);

  assert.deepEqual(await host.plan({action: 'create', dirs: [newDir]}), {
    action: 'create',
    from: 'Data Exploration',
    to: path.basename(newDir),
    folders: [newDir],
    move: false,
    canMove: true,
  });

  assert.deepEqual(
    await host.plan({
      action: 'create',
      name: 'My App',
      dirs: [newDir],
      move: true,
    }),
    {
      action: 'create',
      from: 'Data Exploration',
      to: 'My App',
      folders: [newDir],
      move: true,
      canMove: true,
    },
  );

  await assert.rejects(
    async () => host.plan({action: 'create'}),
    /needs at least one folder/,
  );

  await assert.rejects(
    async () => host.plan({action: 'create', dirs: ['relative/path']}),
    /must be absolute/,
  );

  await assert.rejects(
    async () =>
      host.plan({action: 'create', dirs: ['/definitely/not/existing/dir']}),
    /does not exist/,
  );

  await assert.rejects(
    async () => host.plan({action: 'create', dirs: [rokuraDir]}),
    /already exists: "rokura"/,
  );
});

test('create registers a project without moving, or with moving when requested', async () => {
  const {store, ctx, data, thread, calls} = await setup();
  const dirA = realpathSync(mkdtempSync(path.join(tmpdir(), 'alpha-')));
  const dirB = realpathSync(mkdtempSync(path.join(tmpdir(), 'beta-')));
  const host = threadWorkspaceHost(ctx, thread.id);

  const stayText = await host.apply({
    domain: 'workspace',
    ...(await host.plan({action: 'create', name: 'Alpha', dirs: [dirA]})),
  });

  const alpha = store.workspaces.find(p => p.name === 'Alpha');
  assert.ok(alpha);
  assert.equal(store.thread(thread.id)?.workspaceId, data.id);
  assert.match(stayText, /Added the Alpha workspace/);
  assert.match(stayText, /stays in Data Exploration/);
  assert.ok(calls.includes('workspace'));

  const moveText = await host.apply({
    domain: 'workspace',
    ...(await host.plan({
      action: 'create',
      name: 'Beta',
      dirs: [dirB],
      move: true,
    })),
  });

  const beta = store.workspaces.find(p => p.name === 'Beta');
  assert.ok(beta);
  assert.equal(store.thread(thread.id)?.workspaceId, beta.id);
  assert.match(moveText, /Added the Beta workspace/);
  assert.match(moveText, /now in the Beta workspace/);
});

test('create respects cloud-only mode and supports git repos', async () => {
  const {store, ctx, thread} = await setup();
  (ctx as {env?: {cloudOnly?: boolean}}).env = {cloudOnly: true};
  const newDir = realpathSync(mkdtempSync(path.join(tmpdir(), 'cloud-deny-')));
  const host = threadWorkspaceHost(ctx, thread.id);

  await assert.rejects(
    async () => host.plan({action: 'create', dirs: [newDir]}),
    /in the cloud/,
  );

  await assert.rejects(
    async () => host.plan({action: 'create', repos: [{url: 'not-a-url'}]}),
    /https or ssh URL/,
  );

  const plan = await host.plan({
    action: 'create',
    repos: [{url: 'https://github.com/n8n-io/n8n.git', branch: 'main'}],
    move: true,
  });

  assert.deepEqual(plan, {
    action: 'create',
    from: 'Data Exploration',
    to: 'n8n',
    folders: [],
    repos: [{url: 'https://github.com/n8n-io/n8n.git', branch: 'main'}],
    move: false,
    canMove: false,
  });

  const text = await host.apply({domain: 'workspace', ...plan});
  const created = store.workspaces.find(p => p.name === 'n8n');
  assert.ok(created);
  assert.equal(created.sources[0]?.kind, 'repo');
  assert.match(text, /Added the n8n workspace/);
});

test('show includes current workspace settings and update applies changes', async () => {
  const {store, ctx, data, thread} = await setup();
  const extraDir = realpathSync(mkdtempSync(path.join(tmpdir(), 'extra-')));
  const host = threadWorkspaceHost(ctx, thread.id);

  const shown = host.show();
  assert.match(shown, /Data Exploration workspace/);
  assert.match(shown, /Long-term memory: On/);
  assert.match(shown, /Warn about shared commits: Off/);

  const plan = await host.plan({
    action: 'update',
    name: 'Analytics',
    icon: {glyph: 'rocket', color: 'blue', background: false},
    add_dirs: [extraDir],
    warn_shared_commits: true,
    memory: false,
    worktree_copy: {mode: 'add', patterns: ['.env.local']},
    default_placement: 'cloud',
    machine_size: 'large',
  });

  assert.equal(plan.action, 'update');
  assert.equal(plan.from, 'Data Exploration');
  assert.equal(plan.to, 'Analytics');
  assert.equal(plan.changes?.length, 8);

  const result = await host.apply({domain: 'workspace', ...plan});
  assert.match(result, /Updated Analytics's settings/);

  const updated = store.workspace(data.id)!;
  assert.equal(updated.name, 'Analytics');
  assert.deepEqual(updated.icon, {
    glyph: 'rocket',
    color: 'blue',
    background: false,
  });

  assert.equal(updated.sources.length, 2);
  assert.equal(updated.warnSharedCommits, true);
  assert.equal(updated.memoryOff, true);
  assert.deepEqual(updated.worktreeCopy, {
    mode: 'add',
    patterns: ['.env.local'],
  });

  assert.equal(updated.defaultPlacement, 'cloud');
  assert.equal(updated.machineSize, 'large');

  // Re-applying identical values fails as a no-op.
  await assert.rejects(
    async () => host.plan({action: 'update', name: 'Analytics', memory: false}),
    /Nothing would change/,
  );

  // A case-only rename is preserved rather than forced back to capitalized.
  const recasePlan = await host.plan({action: 'update', name: 'analytics'});
  assert.equal(recasePlan.action, 'update');
  assert.deepEqual(recasePlan.changes, [
    {label: 'Name', before: 'Analytics', after: 'analytics'},
  ]);

  // Invalid icon glyph/color and removing the last folder are refused.
  await assert.rejects(
    async () => host.plan({action: 'update', icon: {glyph: 'not-a-glyph'}}),
    /Unknown icon glyph/,
  );

  // Any Lucide icon name (case-insensitively) and an emoji are accepted.
  const lucidePlan = await host.plan({
    action: 'update',
    icon: {glyph: 'Git-Branch'},
  });

  assert.equal(lucidePlan.update?.icon?.glyph, 'git-branch');
  const emojiPlan = await host.plan({action: 'update', icon: {glyph: '🐇'}});
  assert.equal(emojiPlan.update?.icon?.glyph, '🐇');

  // An older Lucide name works, and a saved name Lucide dropped becomes the stack on a color-only change.
  const aliasPlan = await host.plan({action: 'update', icon: {glyph: 'home'}});
  assert.equal(aliasPlan.update?.icon?.glyph, 'home');
  const current = store.workspace(data.id)!;
  store.updateWorkspace(data.id, {
    name: current.name,
    sources: current.sources,
    icon: {glyph: 'dropped-icon', color: 'blue'},
  });

  const droppedPlan = await host.plan({
    action: 'update',
    icon: {color: 'red'},
  });

  assert.equal(droppedPlan.update?.icon?.glyph, 'stack');

  // A saved name in another case is the same icon, so a color-only change keeps it.
  store.updateWorkspace(data.id, {
    name: current.name,
    sources: current.sources,
    icon: {glyph: 'Rocket', color: 'blue'},
  });

  const casedPlan = await host.plan({action: 'update', icon: {color: 'red'}});
  assert.equal(casedPlan.update?.icon?.glyph, 'rocket');

  await assert.rejects(
    async () => host.plan({action: 'update', icon: {color: 'not-a-color'}}),
    /Unknown icon color/,
  );

  await assert.rejects(
    async () =>
      host.plan({
        action: 'update',
        remove_dirs: updated.sources
          .filter(s => s.kind === 'folder')
          .map(s => s.path),
      }),
    /must keep at least one/,
  );
});

const TINY_PNG = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=',
  'base64',
);

const TINY_SVG =
  '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 16 16"><circle cx="8" cy="8" r="6"/></svg>';

test('update supports custom image icons from relative/absolute paths and data URLs, and switches cleanly to glyph or null', async () => {
  const {store, ctx, data, thread, dataDir} = await setup();
  mkdirSync(path.join(dataDir, 'public'), {recursive: true});
  const svgRel = 'public/logo.svg';
  const svgAbs = path.join(dataDir, svgRel);
  writeFileSync(svgAbs, TINY_SVG);
  const pngAbs = path.join(dataDir, 'public', 'icon.png');
  writeFileSync(pngAbs, TINY_PNG);

  // Track downscale requests through ctx.env.images.
  const scaledCalls: Array<{file: string; edge?: number}> = [];
  (ctx as {env?: unknown}).env = {
    images: {
      downscale: async (
        bytes: Buffer,
        mediaType: 'image/png' | 'image/jpeg',
      ) => ({
        bytes,
        mediaType,
      }),
      dataUrl: async (file: string, edge?: number) => {
        scaledCalls.push({file, edge});

        return `data:image/png;base64,${TINY_PNG.toString('base64')}`;
      },
    },
  };

  const host = threadWorkspaceHost(ctx, thread.id);

  // 1. Relative SVG path inside workspace.
  const svgPlan = await host.plan({action: 'update', icon: {image: svgRel}});
  assert.equal(svgPlan.action, 'update');
  assert.equal(svgPlan.changes?.[0]?.label, 'Icon');
  assert.equal(svgPlan.changes?.[0]?.after, 'Custom image (logo.svg)');
  assert.match(
    svgPlan.update?.icon?.image ?? '',
    /^data:image\/svg\+xml;base64,/,
  );

  assert.equal(svgPlan.update?.icon?.background, undefined);

  await host.apply({domain: 'workspace', ...svgPlan});
  assert.match(
    store.workspace(data.id)?.icon?.image ?? '',
    /^data:image\/svg\+xml;base64,/,
  );

  assert.match(host.show(), /Icon: Custom image/);

  // Re-applying the exact same image is a no-op.
  await assert.rejects(
    async () => host.plan({action: 'update', icon: {image: svgRel}}),
    /Nothing would change/,
  );

  // 2. Absolute PNG path goes through env.images.dataUrl with edge 128.
  const pngPlan = await host.plan({action: 'update', icon: {image: pngAbs}});
  assert.equal(scaledCalls.length, 1);
  assert.equal(scaledCalls[0]?.file, pngAbs);
  assert.equal(scaledCalls[0]?.edge, 128);
  assert.equal(pngPlan.changes?.[0]?.after, 'Custom image (icon.png)');
  assert.match(pngPlan.update?.icon?.image ?? '', /^data:image\/png;base64,/);

  await host.apply({domain: 'workspace', ...pngPlan});
  assert.match(
    store.workspace(data.id)?.icon?.image ?? '',
    /^data:image\/png;base64,/,
  );

  // 3. Base64 data URL directly.
  const dataUrl = `data:image/svg+xml;base64,${Buffer.from(TINY_SVG).toString('base64')}`;
  const urlPlan = await host.plan({action: 'update', icon: {image: dataUrl}});
  assert.equal(urlPlan.changes?.[0]?.after, 'Custom image (data URL)');
  assert.equal(urlPlan.update?.icon?.image, dataUrl);
  await host.apply({domain: 'workspace', ...urlPlan});
  assert.equal(store.workspace(data.id)?.icon?.image, dataUrl);

  // 4. Switching back to a glyph clears the stale image field cleanly.
  const glyphPlan = await host.plan({
    action: 'update',
    icon: {glyph: 'rocket', color: 'teal'},
  });

  assert.equal(glyphPlan.update?.icon?.image, undefined);
  assert.equal(glyphPlan.update?.icon?.glyph, 'rocket');
  assert.equal(glyphPlan.update?.icon?.color, 'teal');
  assert.equal(glyphPlan.changes?.[0]?.before, 'Custom image');
  assert.equal(glyphPlan.changes?.[0]?.after, 'rocket (teal)');
  await host.apply({domain: 'workspace', ...glyphPlan});
  assert.equal(store.workspace(data.id)?.icon?.image, undefined);
  assert.equal(store.workspace(data.id)?.icon?.glyph, 'rocket');

  // 5. Explicitly removing image with image: null restores glyph/color.
  await host.apply({
    domain: 'workspace',
    ...(await host.plan({action: 'update', icon: {image: pngAbs}})),
  });

  assert.ok(store.workspace(data.id)?.icon?.image);
  const removeImgPlan = await host.plan({
    action: 'update',
    icon: {image: null},
  });

  assert.equal(removeImgPlan.update?.icon?.image, undefined);
  assert.equal(removeImgPlan.update?.icon?.glyph, 'rocket');
  await host.apply({domain: 'workspace', ...removeImgPlan});
  assert.equal(store.workspace(data.id)?.icon?.image, undefined);

  // 6. Resetting to null clears icon completely.
  const resetPlan = await host.plan({action: 'update', icon: null});
  assert.equal(resetPlan.update?.icon, null);
  await host.apply({domain: 'workspace', ...resetPlan});
  assert.equal(store.workspace(data.id)?.icon, undefined);

  // 7. Validation errors: missing file, unsupported format, bad data URL, oversized SVG.
  await assert.rejects(
    async () =>
      host.plan({action: 'update', icon: {image: 'public/missing.png'}}),
    /not found/,
  );

  const txtFile = path.join(dataDir, 'notes.txt');
  writeFileSync(txtFile, 'hello world');
  await assert.rejects(
    async () => host.plan({action: 'update', icon: {image: txtFile}}),
    /Unsupported image format/,
  );

  await assert.rejects(
    async () =>
      host.plan({
        action: 'update',
        icon: {image: 'data:text/plain;base64,SGk='},
      }),
    /Unsupported image data URL/,
  );

  const hugeSvg = `<svg xmlns="http://www.w3.org/2000/svg">${'a'.repeat(MAX_WORKSPACE_IMAGE_CHARS)}</svg>`;
  const hugeSvgPath = path.join(dataDir, 'huge.svg');
  writeFileSync(hugeSvgPath, hugeSvg);
  await assert.rejects(
    async () => host.plan({action: 'update', icon: {image: hugeSvgPath}}),
    /too large/,
  );
});

test('update adds, updates, removes, and validates workspace scripts and hooks', async () => {
  const {store, ctx, data, thread} = await setup();
  const removedItems: Array<{workspaceId: string; id: string}> = [];
  const pushedEvents: Array<{type: string; payload: unknown}> = [];
  let commitRefreshes = 0;

  (ctx as unknown as Record<string, unknown>).scripts = {
    removeItem: (workspaceId: string, id: string) =>
      removedItems.push({workspaceId, id}),
  };

  (ctx as unknown as Record<string, unknown>).events = {
    push: (type: string, payload: unknown) =>
      pushedEvents.push({type, payload}),
  };

  (ctx as unknown as Record<string, unknown>).commitWatch = {
    refresh: async () => {
      commitRefreshes += 1;
    },
  };

  const host = threadWorkspaceHost(ctx, thread.id);
  assert.match(host.show(), /- Scripts: \(none\)/);
  assert.match(host.show(), /- Hooks: \(none\)/);

  // 1. Add scripts and a hook.
  const addPlan = await host.plan({
    action: 'update',
    scripts: [
      {name: 'Dev', command: 'pnpm dev'},
      {name: 'Test', command: 'pnpm test'},
    ],
    hooks: [{trigger: 'worktree:create', command: 'pnpm install'}],
  });

  assert.equal(addPlan.action, 'update');
  assert.deepEqual(addPlan.changes, [
    {label: 'Scripts', after: 'Dev: pnpm dev\nTest: pnpm test'},
    {label: 'Hooks', after: 'On worktree create: pnpm install'},
  ]);

  await host.apply({domain: 'workspace', ...addPlan});
  const savedScripts = store.workspace(data.id)?.scripts ?? [];
  const savedHooks = store.workspace(data.id)?.hooks ?? [];
  assert.equal(savedScripts.length, 2);
  assert.equal(savedHooks.length, 1);
  assert.equal(savedHooks[0]?.enabled, true);
  assert.equal(commitRefreshes, 1);
  assert.deepEqual(pushedEvents, [
    {type: 'scriptsChanged', payload: {workspaceId: data.id}},
  ]);

  const shown = host.show();
  assert.match(
    shown,
    new RegExp(`Dev: \`pnpm dev\` \\(id: ${savedScripts[0]!.id}\\)`),
  );

  assert.match(
    shown,
    new RegExp(
      `worktree:create: \`pnpm install\` \\(id: ${savedHooks[0]!.id}\\)`,
    ),
  );

  // 2. Re-applying identical scripts/hooks with their ids is a no-op.
  await assert.rejects(
    async () =>
      host.plan({
        action: 'update',
        scripts: savedScripts.map(s => ({
          id: s.id,
          name: s.name,
          command: s.command,
        })),
        hooks: savedHooks.map(h => ({
          id: h.id,
          trigger: h.trigger,
          command: h.command,
          enabled: h.enabled,
        })),
      }),
    /Nothing would change/,
  );

  // 3. Update one script in place, remove the second, and disable the hook.
  const devId = savedScripts[0]!.id;
  const testId = savedScripts[1]!.id;
  const hookId = savedHooks[0]!.id;

  const editPlan = await host.plan({
    action: 'update',
    scripts: [{id: devId, name: 'Dev', command: 'pnpm desktop'}],
    hooks: [
      {
        id: hookId,
        trigger: 'worktree:create',
        command: 'pnpm install',
        enabled: false,
      },
    ],
  });

  assert.equal(editPlan.changes?.[0]?.before, 'Dev: pnpm dev\nTest: pnpm test');
  assert.equal(editPlan.changes?.[0]?.after, 'Dev: pnpm desktop');
  assert.equal(
    editPlan.changes?.[1]?.after,
    'On worktree create: pnpm install (disabled)',
  );

  await host.apply({domain: 'workspace', ...editPlan});
  const afterEditScripts = store.workspace(data.id)?.scripts ?? [];
  const afterEditHooks = store.workspace(data.id)?.hooks ?? [];
  assert.equal(afterEditScripts.length, 1);
  assert.equal(afterEditScripts[0]?.id, devId);
  assert.equal(afterEditScripts[0]?.command, 'pnpm desktop');
  assert.equal(afterEditHooks[0]?.id, hookId);
  assert.equal(afterEditHooks[0]?.enabled, false);
  assert.deepEqual(removedItems, [{workspaceId: data.id, id: testId}]);
  assert.equal(commitRefreshes, 2);

  // 4. Validation errors.
  await assert.rejects(
    async () =>
      host.plan({
        action: 'update',
        scripts: [{id: 'nope', name: 'X', command: 'echo x'}],
      }),
    /No script with id "nope"/,
  );

  await assert.rejects(
    async () =>
      host.plan({
        action: 'update',
        scripts: [
          {id: devId, name: 'A', command: 'echo a'},
          {id: devId, name: 'B', command: 'echo b'},
        ],
      }),
    /Duplicate script id/,
  );

  await assert.rejects(
    async () =>
      host.plan({
        action: 'update',
        hooks: [{id: 'bad-hook', trigger: 'git:commit', command: 'pnpm lint'}],
      }),
    /No hook with id "bad-hook"/,
  );

  await assert.rejects(
    async () =>
      host.plan({
        action: 'update',
        scripts: [{name: '   ', command: 'pnpm test'}],
      }),
    /Script name cannot be empty/,
  );

  // 5. Clearing both lists removes scripts and hooks cleanly.
  const clearPlan = await host.plan({action: 'update', scripts: [], hooks: []});
  await host.apply({domain: 'workspace', ...clearPlan});
  assert.equal(store.workspace(data.id)?.scripts, undefined);
  assert.equal(store.workspace(data.id)?.hooks, undefined);
  assert.deepEqual(removedItems, [
    {workspaceId: data.id, id: testId},
    {workspaceId: data.id, id: devId},
    {workspaceId: data.id, id: hookId},
  ]);
});

test('blank workspace names preserve remote repo casing and trim folder basenames', async () => {
  const {ctx, store, thread} = await setup();
  const host = threadWorkspaceHost(ctx, thread.id);

  // Remote repo with uppercase letters keeps its exact casing when name is blank.
  const repoWs = store.createWorkspace({
    name: '',
    sources: [{kind: 'repo', url: 'https://github.com/acme/DemoRepo.git'}],
  });

  assert.equal(repoWs.name, 'DemoRepo');
  assert.equal(store.toPublicWorkspace(repoWs).name, 'DemoRepo');

  // Updating with a blank name also preserves the repo's casing.
  store.updateWorkspace(repoWs.id, {
    name: '',
    sources: [{kind: 'repo', url: 'https://github.com/acme/DemoRepo.git'}],
  });

  assert.equal(store.workspace(repoWs.id)?.name, 'DemoRepo');

  // Folder with leading spaces gets a trimmed default name so name lookups succeed.
  const parent = mkdtempSync(path.join(tmpdir(), 'loop-padded-'));
  const paddedDir = path.join(parent, ' demo-pad ');
  mkdirSync(paddedDir, {recursive: true});
  const paddedWs = store.createWorkspace({
    name: '',
    sources: [{kind: 'folder', path: paddedDir}],
  });

  assert.equal(paddedWs.name, 'demo-pad');

  const movePlan = await host.plan({action: 'move', to: 'demo-pad'});
  assert.equal(movePlan.action, 'move');
  assert.equal(movePlan.to, 'demo-pad');
});
