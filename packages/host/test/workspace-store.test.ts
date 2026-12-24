import assert from 'node:assert/strict';
import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  renameSync,
  statSync,
  symlinkSync,
  utimesSync,
  writeFileSync,
} from 'node:fs';
import fsPromises from 'node:fs/promises';
import {syncBuiltinESMExports} from 'node:module';
import {tmpdir} from 'node:os';
import path from 'node:path';
import {test} from 'node:test';

import type {AppContext} from '../src/app-context';
import {fileStorage} from '../src/data/file-storage';
import {MemoryBackend} from '../src/data/memory-backend';
import {LOCAL_ACCOUNT} from '../src/data/record';
import {projectHandlers} from '../src/handlers/workspace-handlers';
import {fileStamp} from '../src/stores/file-version';
import {WorkspaceStore} from '../src/stores/workspace-store.ts';
import {
  migrateWorkspace,
  threadFromDisk,
  threadToDisk,
  WORKSPACE_VERSION,
} from '../src/stores/workspace/migrations.ts';
import {WorkspaceRecords} from '../src/stores/workspace/workspace-records';

const fresh = () => {
  const dataDir = mkdtempSync(path.join(tmpdir(), 'loop-ws-'));
  const folder = path.join(dataDir, 'repo');
  mkdirSync(folder);

  return {dataDir, folder};
};

const onDisk = (dataDir: string) =>
  JSON.parse(readFileSync(path.join(dataDir, 'workspace.json'), 'utf8')) as {
    version: number;
    threads: Record<string, unknown>[];
    workspaces: Record<string, unknown>[];
  };

test('threads are read with where they work filled in, and written without Local and this computer', () => {
  const local = threadFromDisk({
    id: 'a',
    workspaceId: 'p',
    title: 'a',
    createdAt: 1,
    updatedAt: 1,
  });

  assert.equal(local.worktreeId, null);
  assert.equal(local.placement, 'local');
  assert.ok(!('worktreeId' in threadToDisk(local)));
  assert.ok(!('placement' in threadToDisk(local)));

  const cloud = threadFromDisk({
    id: 'b',
    workspaceId: 'p',
    title: 'b',
    createdAt: 1,
    updatedAt: 1,
    worktreeId: 'w',
    placement: 'cloud',
  });

  assert.deepEqual(
    {worktreeId: cloud.worktreeId, placement: cloud.placement},
    {worktreeId: 'w', placement: 'cloud'},
  );

  assert.equal(threadToDisk(cloud).placement, 'cloud');
  assert.equal(threadToDisk(cloud).worktreeId, 'w');
});

test('an old workspace file is migrated: folders become sources, threads lose their branch', () => {
  const migrated = migrateWorkspace({
    version: 1,
    workspaces: [
      {
        id: 'p',
        name: 'p',
        createdAt: 1,
        folders: [{name: 'repo', path: '/tmp/repo'}],
      } as never,
    ],
    threads: [
      {
        id: 't',
        workspaceId: 'p',
        title: 't',
        createdAt: 1,
        updatedAt: 1,
        branch: 'x',
      } as never,
    ],
    activeWorkspaceId: 'p',
    activeThreadId: null,
  });

  assert.equal(migrated.version, WORKSPACE_VERSION);
  assert.ok(!('folders' in migrated.workspaces[0]!));
  assert.equal(migrated.workspaces[0]!.sources.length, 1);
  assert.ok(!('branch' in migrated.threads[0]!));
});

test('the store creates, reloads and deletes threads with normalized places', async () => {
  const {dataDir, folder} = fresh();
  const store = await WorkspaceStore.open(folder, dataDir);
  const workspaceId = store.workspaces[0]!.id;
  const local = store.createThread(workspaceId, 'local');
  const cloud = store.createThread(
    workspaceId,
    'cloud',
    undefined,
    undefined,
    'cloud',
  );

  assert.equal(local.worktreeId, null);
  assert.equal(local.placement, 'local');
  assert.equal(store.placement(cloud.id), 'cloud');

  await store.flush();
  const disk = onDisk(dataDir);
  assert.ok(!('placement' in disk.threads[0]!));
  assert.equal(disk.threads[1]!.placement, 'cloud');

  const again = await WorkspaceStore.open(null, dataDir);
  assert.equal(again.thread(local.id)!.placement, 'local');
  assert.equal(again.thread(cloud.id)!.placement, 'cloud');

  store.setActive(workspaceId, cloud.id);
  store.deleteThread(cloud.id);
  assert.equal(store.activeThreadId, null);
  assert.equal(store.thread(cloud.id), undefined);
});

test('a project saved before Linear links existed opens with empty links', async () => {
  const {dataDir, folder} = fresh();
  const store = await WorkspaceStore.open(folder, dataDir);
  const workspaceId = store.workspaces[0]?.id;
  assert.ok(workspaceId);
  store.saveWorkspaceGroup(workspaceId, {
    id: 'group',
    name: 'Group',
    description: '',
    notes: '',
    issueIds: [],
    linearProjectIds: [],
    worktreeIds: [],
  });

  await store.flush();
  const file = path.join(dataDir, 'workspace.json');
  const saved = onDisk(dataDir);

  for (const project of saved.workspaces) {
    for (const group of project.groups as Record<string, unknown>[]) {
      delete group.issueIds;
      delete group.linearProjectIds;
    }
  }

  writeFileSync(file, JSON.stringify(saved));
  const group = (await WorkspaceStore.open(folder, dataDir)).workspace(
    workspaceId,
  )?.groups?.[0];

  assert.deepEqual(group?.issueIds, []);
  assert.deepEqual(group?.linearProjectIds, []);
});

test('a project another backend kept from before Linear links existed loads and reloads with empty links', async () => {
  const group = {
    id: 'group',
    name: 'Group',
    description: '',
    notes: '',
    worktreeIds: [],
  };

  const project = {
    id: 'p',
    accountId: LOCAL_ACCOUNT,
    name: 'P',
    sources: [],
    createdAt: 1,
  };

  const old = {...project, groups: [group]};
  const backend = new MemoryBackend({workspaces: [old]});

  const records = await WorkspaceRecords.open(backend, 'host');

  const links = () => {
    const g = records.data.workspaces[0]?.groups?.[0];

    return [g?.name, g?.issueIds, g?.linearProjectIds];
  };

  assert.deepEqual(links(), ['Group', [], []]);

  // Another host, or a sync import, writes the row as an older copy shaped it.
  await backend.write({
    workspaces: {
      put: [{...project, rev: 1, groups: [{...group, name: 'Renamed'}]}],
      delete: [],
    },
  });

  await records.refreshAsync();
  assert.deepEqual(links(), ['Renamed', [], []]);

  // Filling the lists in is not a change to save.
  const writes = backend.writes;
  records.save();
  await records.flush();
  assert.equal(backend.writes, writes);
});

test('workspace groups persist, move worktrees exclusively and prune removed worktrees', async () => {
  const {dataDir, folder} = fresh();
  const store = await WorkspaceStore.open(folder, dataDir);
  const workspaceId = store.workspaces[0]?.id;
  assert.ok(workspaceId);
  store.addWorktree(workspaceId, {id: 'w', repos: [], createdAt: 1});
  assert.equal(store.workspace(workspaceId)?.groups, undefined);
  const group = {
    id: 'group',
    name: 'Group',
    description: 'Description',
    notes: 'Notes',
    issueIds: ['CET-1'],
    linearProjectIds: ['p'],
    worktreeIds: ['w'],
  };

  store.saveWorkspaceGroup(workspaceId, {
    ...group,
    taskIds: ['local:a', 'local:a'],
  });

  store.saveWorkspaceGroup(workspaceId, group); // Older client without taskIds.
  const home = {...group, id: 'default', name: 'Home'};
  store.saveWorkspaceGroup(workspaceId, {...home, worktreeIds: ['w', 'w']});
  assert.throws(
    () =>
      store.saveWorkspaceGroup(workspaceId, {
        ...group,
        id: 'other',
        worktreeIds: ['foreign'],
      }),
    /Worktree not found/,
  );

  await store.flush();
  const reopened = await WorkspaceStore.open(folder, dataDir);
  const project = reopened.workspace(workspaceId);
  assert.ok(project);
  assert.deepEqual(reopened.toPublicWorkspace(project).groups, [
    {...group, taskIds: ['local:a'], worktreeIds: []},
    home,
  ]);

  assert.throws(
    () => reopened.moveWorktreesToGroup(workspaceId, 'missing', ['w']),
    /not found/,
  );

  assert.throws(
    () =>
      reopened.moveWorktreesToGroup(workspaceId, group.id, ['w', 'foreign']),
    /not found/,
  );

  assert.deepEqual(reopened.workspace(workspaceId)?.groups?.[1], home);
  reopened.saveWorkspaceGroup(workspaceId, {...group, taskIds: []});
  reopened.moveWorktreesToGroup(workspaceId, group.id, ['w']);
  reopened.saveWorkspaceGroup(workspaceId, home); // A stale save must not move w back.
  assert.deepEqual(reopened.workspace(workspaceId)?.groups, [
    {...group, taskIds: []},
    {...home, worktreeIds: []},
  ]);

  reopened.saveWorkspaceGroup(workspaceId, {...group, name: 'Renamed'});
  reopened.removeWorktree(workspaceId, 'w');
  assert.deepEqual(reopened.workspace(workspaceId)?.groups, [
    {...group, name: 'Renamed', taskIds: [], worktreeIds: []},
    {...home, worktreeIds: []},
  ]);
});

test('deleting a group rejects stale confirmation and keeps the original worktree and thread after reload', async () => {
  const {dataDir, folder} = fresh();
  const store = await WorkspaceStore.open(folder, dataDir);
  const id = store.workspaces[0]!.id;
  const handlers = projectHandlers({
    store,
    storage: fileStorage(dataDir),
    memory: {scopes: async () => [], deleteGroupMemory: async () => 0},
    bots: {ofWorkspace: () => undefined},
    settings: {
      featureFlag: (id: string) => id === 'projects',
      modelFor: () => ({id: 'm'}),
    },
    env: {},
    placements: () => ['local'],
    isStartingTurn: () => false,
    // The thread made with the project has been written in, so it stays when the project goes.
    threads: {
      seedEmpty() {},
      status: () => 'idle',
      peekEvents: async () => [{type: 'turn.started'}],
    },
    queue: {list: () => []},
    activate() {},
    broadcastWorkspace() {},
  } as unknown as AppContext);

  const group = {
    id: 'g',
    name: 'Launch',
    description: '',
    notes: 'note',
    issueIds: ['DEV-1'],
    taskIds: ['local:a'],
    linearProjectIds: [],
    worktreeIds: [],
  };

  await handlers.saveWorkspaceGroup(id, group, 'create');
  store.addWorktree(id, {id: 'w', repos: [], createdAt: 1});
  store.moveWorktreesToGroup(id, 'g', ['w']);
  const t = store.createThread(id, 'Keep this', undefined, 'w');
  // A new project starts with one pinned thread of its own; saving it again makes no other.
  const pinned = store.threads.filter(x => x.pinned);
  assert.deepEqual(
    pinned.map(x => [x.workspaceGroupId, x.worktreeId, x.title]),
    [['g', null, 'New thread']],
  );

  const before = await handlers.workspaceGroupImpact(id, 'g');
  assert.equal(before.links, 2);
  assert.equal(before.threads, 2);
  assert.equal(before.worktrees, 1);

  await handlers.saveWorkspaceGroup(id, {...group, name: 'Renamed'}, 'edit');
  assert.equal(store.threads.filter(x => x.pinned).length, 1);

  await handlers.saveWorkspaceGroup(id, {
    ...group,
    name: 'Renamed',
    notes: 'Updated notes',
  });

  await assert.rejects(
    async () => handlers.deleteWorkspaceGroup(id, 'g', before.revision),
    /changed/,
  );

  await assert.rejects(
    async () => handlers.deleteWorkspaceGroup(id, 'default', before.revision),
    /Default/,
  );

  assert.throws(() => store.moveThreadToGroup(id, 'g', t.id), /worktree/);
  const archived = store.createThread(id, 'Archived');
  store.updateThread(archived.id, {archivedAt: 1});
  await handlers.moveThreadToGroup(id, 'g', archived.id);
  const current = await handlers.workspaceGroupImpact(id, 'g');
  assert.equal(current.threads, 3);
  await handlers.deleteWorkspaceGroup(id, 'g', current.revision);
  await assert.rejects(
    async () => handlers.saveWorkspaceGroup(id, group),
    /no longer exists/,
  );

  const reopened = await WorkspaceStore.open(folder, dataDir);
  assert.deepEqual(reopened.workspace(id)?.groups, []);
  assert.equal(reopened.thread(archived.id)?.workspaceGroupId, undefined);
  assert.equal(reopened.thread(archived.id)?.archivedAt, 1);
  assert.equal(reopened.thread(pinned[0]!.id)?.workspaceGroupId, undefined);
  assert.equal(reopened.thread(pinned[0]!.id)?.pinned, true);
  assert.equal(reopened.thread(t.id)?.worktreeId, 'w');
  assert.equal(reopened.workspace(id)?.worktrees?.[0]?.id, 'w');
});

test('plain thread membership survives reload, but not a workspace or worktree move', async () => {
  const {dataDir, folder} = fresh();
  const store = await WorkspaceStore.open(folder, dataDir);
  const id = store.workspaces[0]?.id;
  assert.ok(id);
  const other = store.createWorkspace({
    name: 'Other',
    sources: [{kind: 'folder', path: dataDir}],
  }).id;

  const group = {
    id: 'g',
    name: 'Launch',
    description: '',
    notes: '',
    issueIds: [],
    linearProjectIds: [],
    worktreeIds: [],
  };

  store.saveWorkspaceGroup(id, group);
  store.saveWorkspaceGroup(other, group);
  const local = store.createThread(id, 'Local');
  assert.throws(
    () => store.moveThreadToGroup(other, 'g', local.id),
    /workspace/,
  );

  assert.throws(
    () => store.moveThreadToGroup(id, 'missing', local.id),
    /not found/,
  );

  store.moveThreadToGroup(id, 'g', local.id);
  store.setActive(id, null, null, 'local', null, 'g');
  await store.flush();
  const reopened = await WorkspaceStore.open(folder, dataDir);
  assert.equal(reopened.draftGroupId, 'g');
  assert.equal(reopened.thread(local.id)?.workspaceGroupId, 'g');
  reopened.setThreadWorkspace(local.id, other);
  assert.equal(reopened.thread(local.id)?.workspaceGroupId, undefined);
  reopened.addWorktree(other, {id: 'w', repos: [], createdAt: 1});
  reopened.moveThreadToGroup(other, 'g', local.id);
  reopened.setThreadsWorktree([local.id], 'w');
  assert.equal(reopened.thread(local.id)?.workspaceGroupId, undefined);
  reopened.deleteWorkspaceGroup(id, 'g');
  assert.equal(reopened.draftGroupId, undefined);
});

test('removing a worktree moves its threads to Local and lets go of a blank thread there', async () => {
  const {dataDir, folder} = fresh();
  const store = await WorkspaceStore.open(folder, dataDir);
  const workspaceId = store.workspaces[0]!.id;
  store.addWorktree(workspaceId, {id: 'w', repos: []} as never);
  const t = store.createThread(workspaceId, 'in w', undefined, 'w');
  store.setActive(workspaceId, null, 'w');
  assert.equal(store.draftWorktreeId, 'w');

  store.removeWorktree(workspaceId, 'w');
  assert.equal(store.thread(t.id)!.worktreeId, null);
  assert.equal(store.draftWorktreeId, null);
});

test('a save from another copy of the app is picked up, keeping what this copy has open', async () => {
  const {dataDir, folder} = fresh();
  const mine = await WorkspaceStore.open(folder, dataDir);
  const workspaceId = mine.workspaces[0]!.id;
  const open = mine.createThread(workspaceId, 'open here');
  mine.setActive(workspaceId, open.id);
  await mine.flush();

  const other = await WorkspaceStore.open(null, dataDir);
  other.setActive(workspaceId, null);
  const made = other.createThread(workspaceId, 'made there');
  await other.flush();

  // File versions are by mtime; make sure this copy sees a change.
  const file = path.join(dataDir, 'workspace.json');
  writeFileSync(file, readFileSync(file));
  await mine.refresh();
  assert.ok(mine.thread(made.id));
  assert.equal(mine.activeThreadId, open.id);
});

test('migrating v4 -> v5 appends Prepare PR and gates Proof on legacy 3-stage preset boards only', () => {
  const migrated = migrateWorkspace({
    version: 4,
    workspaces: [
      {
        id: 'p-preset',
        name: 'Preset',
        sources: [],
        createdAt: 1,
        board: {
          stages: [
            {id: 'prepare', name: 'Prepare', prompt: 'prep', gate: 'auto'},
            {id: 'build', name: 'Build', prompt: 'build', gate: 'auto'},
            {
              id: 'proof',
              name: 'Proof',
              prompt: 'custom proof prompt',
              gate: 'auto',
            },
          ],
        },
      },
      {
        id: 'p-custom',
        name: 'Custom',
        sources: [],
        createdAt: 1,
        board: {
          stages: [
            {id: 'triage', name: 'Triage', prompt: 'triage', gate: 'auto'},
          ],
        },
      },
    ],
    threads: [],
    activeWorkspaceId: 'p-preset',
    activeThreadId: null,
  });

  assert.equal(migrated.version, WORKSPACE_VERSION);
  const presetBoard = migrated.workspaces[0]!.board!;
  assert.deepEqual(
    presetBoard.stages.map(s => s.id),
    ['prepare', 'build', 'proof', 'prepare-pr'],
  );

  assert.equal(presetBoard.stages[2]!.gate, 'you');
  assert.equal(presetBoard.stages[2]!.prompt, 'custom proof prompt');
  assert.equal(presetBoard.stages[3]!.name, 'Prepare PR');
  assert.equal(presetBoard.stages[3]!.gate, 'auto');

  const customBoard = migrated.workspaces[1]!.board!;
  assert.deepEqual(
    customBoard.stages.map(s => s.id),
    ['triage'],
  );
});

test('migrating v5 -> v6 upgrades unmodified preset stage prompts and preserves custom ones', () => {
  const oldPrepare = [
    'Before writing production code, establish high-confidence baseline evidence and a clear implementation approach for the builder. Do not implement production code in Prepare (including while addressing Prepare bot feedback).',
    '',
    '- Bug fixes: reproduce the issue up to 3 ways (automated tests, standalone scripts, and the running app; stronger with all 3) and capture baseline failure evidence (logs, stack traces, outputs, and for any UI or interactive issue, a before video or screenshots from the running app so Proof has real baseline visuals to compare against).',
    '- New features: gather the relevant codebase context, constraints, prior decisions, and edge cases needed to design the feature.',
    '- Approach: outline which files or abstractions should own the change, which existing patterns to reuse, and why this fixes the root cause rather than patching a symptom.',
    '',
    'Explain what you found and verified in short, clear, readable terms without unnecessary prose. Address any relevant gaps raised by stage bots, then move this thread to Build with loop_board.',
  ].join('\n');

  const oldProof = [
    'Collect concrete before/after proof for human review: videos, screenshots, interactive previews, benchmarks, and check or test outputs. Visual proof is essential for the end user to agree that the change actually fixes their issue.',
    '',
    'For any UI, visual, or user-facing behavior change, showcase before/after videos, screenshots, or an interactive comparison in a live preview card using show_page (build a folder in this thread’s pages folder with the video/image assets and an index.html comparison page, then pass dir to show_page) so the user can watch and inspect the fix directly in the UI. Pair it with show_view for scannable check results, metrics, and clickable links, and use interactive show_page previews or other UI elements whenever they help the user verify the outcome. Do not rely on prose or metrics tables alone when the user needs to see the behavior.',
    '',
    'Keep accompanying text brief and clear without unnecessary prose, with easy access to links, file paths, assets, or other evidence. Address any gaps raised by stage bots, then move this thread to Prepare PR with loop_board (it will pause for user approval before PR preparation begins).',
  ].join('\n');

  const oldPreparePr = [
    'Prepare the pull request and shepherd it until CI and reviews are green.',
    '',
    '- Ticket: create a ticket if one does not already exist for this work, and assign it to yourself.',
    '- Branch and PR: create or rename the branch from the ticket if not already using one, push it, and open the PR.',
    '- CI and reviews: keep an eye on CI checks and review comments from Devhub or Cubic, and address any valid feedback.',
    '- Do not stop until CI is green on both tests and reviews. Once everything is green and ready, ping the user with the PR and ticket links and call loop_board with action "move" to mark the task done.',
  ].join('\n');

  const migrated = migrateWorkspace({
    version: 5,
    workspaces: [
      {
        id: 'p-default',
        name: 'Default',
        sources: [],
        createdAt: 1,
        board: {
          stages: [
            {id: 'prepare', name: 'Prepare', prompt: oldPrepare, gate: 'auto'},
            {id: 'build', name: 'Build', prompt: 'custom build', gate: 'auto'},
            {id: 'proof', name: 'Proof', prompt: oldProof, gate: 'you'},
            {
              id: 'prepare-pr',
              name: 'Prepare PR',
              prompt: oldPreparePr,
              gate: 'auto',
            },
          ],
        },
      },
      {
        id: 'p-custom',
        name: 'Custom',
        sources: [],
        createdAt: 1,
        board: {
          stages: [
            {
              id: 'proof',
              name: 'Proof',
              prompt: 'my custom proof',
              gate: 'you',
            },
          ],
        },
      },
    ],
    threads: [],
    activeWorkspaceId: 'p-default',
    activeThreadId: null,
  });

  assert.equal(migrated.version, WORKSPACE_VERSION);
  const stages = migrated.workspaces[0]!.board!.stages;
  assert.match(
    stages[0]!.prompt,
    /Judge whether an issue is user-facing by its symptom/,
  );

  assert.equal(stages[1]!.prompt, 'custom build');
  assert.match(stages[2]!.prompt, /Never fabricate synthetic UI mockups/);
  assert.match(stages[3]!.prompt, /Publish evidence:/);
  assert.equal(
    migrated.workspaces[1]!.board!.stages[0]!.prompt,
    'my custom proof',
  );
});

test('migrateWorkspace v6 -> v7 updates unmodified loop_board prompts to werk_board while keeping custom prompts', () => {
  const v6Build = [
    'Build the fix or feature end to end using the baseline evidence and approach from Prepare. Fix the underlying invariant rather than adding call-site band-aids, reuse existing codebase patterns instead of duplicating logic, remove superseded or dead code paths, and avoid speculative abstractions or unrelated edits.',
    '',
    'Review your full git diff before finishing to catch leftovers or drift, add or update tests, and verify checks pass. Explain what you changed and verified in short, clear, readable terms without unnecessary prose. Address any relevant challenges raised by stage bots, then move this thread to Proof with loop_board.',
  ].join('\n');

  const migrated = migrateWorkspace({
    version: 6,
    workspaces: [
      {
        id: 'p1',
        name: 'App',
        sources: [],
        createdAt: 1,
        board: {
          stages: [
            {id: 'build', name: 'Build', prompt: v6Build, gate: 'auto'},
            {id: 'proof', name: 'Proof', prompt: 'custom proof', gate: 'you'},
          ],
        },
      },
    ],
    threads: [],
    activeWorkspaceId: 'p1',
    activeThreadId: null,
  });

  assert.equal(migrated.version, WORKSPACE_VERSION);
  assert.match(migrated.workspaces[0]!.board!.stages[0]!.prompt, /werk_board/);
  assert.doesNotMatch(
    migrated.workspaces[0]!.board!.stages[0]!.prompt,
    /loop_board/,
  );

  assert.equal(
    migrated.workspaces[0]!.board!.stages[1]!.prompt,
    'custom proof',
  );
});

test('migrateWorkspace v7 -> v8 deduplicates folder sources on projects and preserves bound paths', () => {
  const migrated = migrateWorkspace({
    version: 7,
    workspaces: [
      {
        id: 'p-bot',
        name: 'Helper',
        sources: [
          {id: 's1', kind: 'folder', name: 'bot-1', path: ''},
          {
            id: 's2',
            kind: 'folder',
            name: 'bot-1',
            path: '/Users/me/bots/bot-1',
          },
          {
            id: 's3',
            kind: 'folder',
            name: 'bot-1',
            path: '/Users/me/bots/bot-1',
          },
        ],
        createdAt: 1,
      },
    ],
    threads: [],
    activeWorkspaceId: 'p-bot',
    activeThreadId: null,
  });

  assert.equal(migrated.version, WORKSPACE_VERSION);
  assert.deepEqual(migrated.workspaces[0]!.sources, [
    {id: 's1', kind: 'folder', name: 'bot-1', path: '/Users/me/bots/bot-1'},
  ]);
});

test('a save another copy lands right after this one is still picked up', async t => {
  const {dataDir, folder} = fresh();
  const sources = [{kind: 'folder' as const, path: folder}];
  const file = path.join(dataDir, 'workspace.json');
  const store = await WorkspaceStore.open(null, dataDir);
  store.createWorkspace({name: 'First', sources});
  await store.flush();

  const rename = fsPromises.rename;
  let landed = false;
  t.mock.method(fsPromises, 'rename', async (from: string, to: string) => {
    await rename(from, to);
    if (to !== file || landed) return;
    landed = true;
    const saved = onDisk(dataDir);
    saved.workspaces.push({
      ...saved.workspaces.at(-1),
      id: 'other',
      name: 'Other',
    });
    writeFileSync(`${file}.other`, JSON.stringify(saved));
    renameSync(`${file}.other`, file);
  });
  syncBuiltinESMExports();
  t.after(() => {
    t.mock.restoreAll();
    syncBuiltinESMExports();
  });

  store.createWorkspace({name: 'Second', sources});
  await store.flush();
  store.createWorkspace({name: 'Third', sources});
  await store.flush();

  assert.ok(landed);
  assert.ok(onDisk(dataDir).workspaces.some(p => p.id === 'other'));
});

test('a file that can’t be looked at has no stamp, rather than failing', () => {
  const {dataDir} = fresh();
  const loop = path.join(dataDir, 'loop');
  symlinkSync(loop, loop);

  assert.throws(() => statSync(loop), {code: 'ELOOP'});
  assert.equal(fileStamp(loop), '');
});

test('two WorkspaceStore writers creating projects concurrently preserve both projects on disk', async () => {
  const {dataDir, folder} = fresh();
  const sources = [{kind: 'folder' as const, path: folder}];
  const writerA = await WorkspaceStore.open(null, dataDir);
  const p1 = writerA.createWorkspace({name: 'First', sources});
  await writerA.flush();
  // Linux stamps files with a coarse clock, so saves a few milliseconds apart can share an mtime.
  const stamp = () =>
    utimesSync(path.join(dataDir, 'workspace.json'), new Date(0), new Date(0));
  stamp();
  await writerA.refresh();

  const writerB = await WorkspaceStore.open(null, dataDir);
  const p2 = writerB.createWorkspace({name: 'From B', sources});
  await writerB.flush();
  stamp();

  // Writer A saves a new project without having reloaded p2; write.order must not drop p2.
  const p3 = writerA.createWorkspace({name: 'From A', sources});
  await writerA.flush();

  const savedIds = onDisk(dataDir).workspaces.map(p => p.id as string);
  assert.deepEqual(savedIds.sort(), [p1.id, p2.id, p3.id].sort());
});
