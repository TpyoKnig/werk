import assert from 'node:assert/strict';
import {test} from 'node:test';

import type {
  Project,
  ThreadSummary,
  WorktreeStatus,
} from '@n8n-werk/protocol/host-api/types';

import {
  cloudFallbackThreads,
  cloudSidebarView,
  emptyLast,
  groupDraftPlace,
  groupPlaces,
  groupThreadWorktree,
  isPlainProject,
  showMainPlaceHeader,
  sidebarThreads,
} from '../src/renderer/src/features/sidebar/project-places.ts';
import {
  usesLocalCheckout,
  latestThreadIn,
  MAX_PLACE_VIEWS,
  MAX_PROJECT_PLACES,
  newThreadKey,
  parseNewThreadKey,
  openPlace,
  rememberOrchestrator,
  rememberPlaceView,
  returnToPlace,
  returnToProject,
  samePlace,
} from '../src/renderer/src/lib/places.ts';
import {viewState} from '../src/renderer/src/lib/view-state.ts';

const t = (
  id: string,
  updatedAt: number,
  extra: Partial<ThreadSummary> = {},
): ThreadSummary => ({
  id,
  projectId: 'p',
  worktreeId: null,
  placement: 'local',
  title: id,
  createdAt: 0,
  updatedAt,
  status: 'idle',
  archivedAt: null,
  unread: false,
  interrupted: false,
  failed: false,
  ...extra,
});

test('plain projects keep separate blank pages that Recent can reopen', () => {
  const a = newThreadKey('p', null, 'local', null, 'a');
  const b = newThreadKey('p', null, 'local', null, 'b');
  const main = newThreadKey('p', null, 'local', null, 'default');
  assert.equal(main, 'new:p:local');
  assert.equal(main, newThreadKey('p', null, 'local'));
  assert.equal(new Set([a, b, main]).size, 3);
  assert.notEqual(a, newThreadKey('p', null, 'cloud', null, 'a'));
  assert.deepEqual(parseNewThreadKey(a), {
    projectId: 'p',
    place: 'local',
    parentId: null,
    groupId: 'a',
  });

  assert.equal(parseNewThreadKey(main)?.groupId, undefined);
});

test('worktrees and parents already determine the page, even in a named project', () => {
  assert.equal(newThreadKey('p', 'w', 'local', null, 'a'), 'new:p:w');
  const sub = newThreadKey('p', null, 'cloud', 'parent', 'a');
  assert.equal(sub, 'new:p:cloud/parent');
  assert.equal(parseNewThreadKey(sub)?.parentId, 'parent');
  assert.equal(parseNewThreadKey(sub)?.groupId, undefined);
  assert.equal(
    newThreadKey('p', 'w', 'local', 'parent', 'a'),
    'new:p:w/parent',
  );
});

test('a project orchestrator is not a main checkout conversation', () => {
  const main = t('main', 1);
  const orchestrator = t('orchestrator', 2, {orchestratorGroupId: 'group'});
  const threads = [main, orchestrator];
  assert.equal(usesLocalCheckout(main), true);
  assert.equal(usesLocalCheckout(orchestrator), false);
  assert.equal(usesLocalCheckout(t('cloud', 3, {placement: 'cloud'})), false);

  assert.deepEqual(sidebarThreads(threads, 'p'), [main]);
  assert.equal(
    latestThreadIn(threads, {projectId: 'p', worktreeId: null}),
    main,
  );
});

test('the latest thread is the newest one the sidebar lists there', () => {
  const threads = [
    t('old', 1),
    t('archived', 9, {archivedAt: 9}),
    t('run', 8, {automationId: 'a'}),
    t('new', 5),
    t('other-project', 7, {projectId: 'q'}),
    t('worktree', 6, {worktreeId: 'w'}),
  ];

  assert.equal(
    latestThreadIn(threads, {projectId: 'p', worktreeId: null})?.id,
    'new',
  );

  assert.equal(
    latestThreadIn(threads, {projectId: 'p', worktreeId: 'w'})?.id,
    'worktree',
  );

  assert.equal(
    latestThreadIn(threads, {projectId: 'r', worktreeId: null}),
    null,
  );
});

test("a main checkout is one per placement; a worktree's placement doesn't matter", () => {
  const threads = [
    t('local', 1),
    t('cloud', 2, {placement: 'cloud'}),
    t('cloud-wt', 3, {placement: 'cloud', worktreeId: 'w'}),
  ];

  assert.equal(
    latestThreadIn(threads, {projectId: 'p', worktreeId: null})?.id,
    'local',
  );

  assert.equal(
    latestThreadIn(threads, {
      projectId: 'p',
      worktreeId: null,
      placement: 'cloud',
    })?.id,
    'cloud',
  );

  assert.equal(
    latestThreadIn(threads, {projectId: 'p', worktreeId: 'w'})?.id,
    'cloud-wt',
  );

  assert.ok(
    samePlace(
      {projectId: 'p', worktreeId: 'w', placement: 'cloud'},
      {projectId: 'p', worktreeId: 'w'},
    ),
  );

  assert.ok(
    !samePlace(
      {projectId: 'p', worktreeId: null, placement: 'cloud'},
      {projectId: 'p', worktreeId: null},
    ),
  );
});

test('opening a place goes to its latest thread, or starts one there', async () => {
  const calls: unknown[][] = [];
  (globalThis as {window?: unknown}).window = {
    dispatchEvent: () => true,
    n8nWerk: {
      openThread: async (...a: unknown[]) => void calls.push(['open', ...a]),
      newThread: async (...a: unknown[]) => void calls.push(['new', ...a]),
    },
  };

  await openPlace([t('a', 1)], {projectId: 'p', worktreeId: null});
  await openPlace([t('a', 1)], {
    projectId: 'p',
    worktreeId: null,
    placement: 'cloud',
  });

  await openPlace([], {projectId: 'p', worktreeId: 'w'});

  assert.deepEqual(calls, [
    ['open', 'a'],
    ['new', 'p', undefined, 'cloud'],
    ['new', 'p', 'w', undefined],
  ]);
});

test('workspace return restores project chat without replacing the checkout selection', async () => {
  const selected: string[] = [];
  (globalThis as {window?: unknown}).window = {
    dispatchEvent: () => true,
    n8nWerk: {
      openThread: async (id: string) => void selected.push(id),
      setViewState: async () => {},
    },
  };

  const main = {projectId: 'p', worktreeId: null};
  const threads = [
    t('regular', 1),
    t('chat', 2, {orchestratorGroupId: 'group'}),
  ];

  rememberPlaceView(main, 'regular');
  rememberOrchestrator('p', 'chat');
  await returnToProject(threads, 'p', true);
  await returnToProject(threads, 'p', false);
  await returnToPlace(threads, main);
  await returnToProject([threads[0]!], 'p', true);
  rememberPlaceView(main, 'regular');
  await returnToProject(threads, 'p', true);
  assert.deepEqual(selected, [
    'chat',
    'regular',
    'regular',
    'regular',
    'regular',
  ]);
});

test('returning to a removed worktree falls back to the main checkout, while openPlace still rejects', async () => {
  const calls: unknown[][] = [];
  (globalThis as {window?: unknown}).window = {
    dispatchEvent: () => true,
    n8nWerk: {
      openThread: async (...a: unknown[]) => void calls.push(['open', ...a]),
      newThread: async (
        projectId: string,
        worktreeId?: string,
        placement?: string,
      ) => {
        calls.push(['new', projectId, worktreeId, placement]);
        if (worktreeId === 'wt-gone') throw new Error('Worktree not found.');
      },
      setViewState: async () => {},
    },
  };

  const gone = {projectId: 'p', worktreeId: 'wt-gone'};
  rememberPlaceView(gone, null);
  await returnToProject([], 'p', false);
  await returnToPlace([], gone);
  await assert.rejects(() => openPlace([], gone), /Worktree not found/);

  assert.deepEqual(calls, [
    ['new', 'p', 'wt-gone', undefined],
    ['new', 'p', undefined, undefined],
    ['new', 'p', 'wt-gone', undefined],
    ['new', 'p', undefined, undefined],
    ['new', 'p', 'wt-gone', undefined],
  ]);
});

test('cloud-only sidebar never returns blank when cloud git is not ready and keeps synced threads visible', () => {
  const project = {
    id: 'p',
    name: 'Project',
    sources: [],
    worktrees: [
      {
        id: 'wt-local',
        name: 'feat-local',
        placement: 'local',
        repos: [],
        createdAt: 1,
      },
      {
        id: 'wt-cloud',
        name: 'feat-cloud',
        placement: 'cloud',
        repos: [],
        createdAt: 2,
      },
    ],
    createdAt: 0,
    updatedAt: 0,
  } as unknown as Project;

  // Synced project with local worktrees is not plain even before cloud sandbox git is ready.
  assert.equal(isPlainProject(null, project), false);

  // On cloud host without ready sandbox / git, show setup instead of rendering blank.
  assert.equal(
    cloudSidebarView({cloudHome: true, hasGit: false, cloudReady: false}),
    'setup',
  );

  // On cloud host once ready, show the cloud tree.
  assert.equal(
    cloudSidebarView({cloudHome: true, hasGit: false, cloudReady: true}),
    'tree',
  );

  // On local host without git, Cloud has no view.
  assert.equal(
    cloudSidebarView({cloudHome: false, hasGit: false, cloudReady: false}),
    'none',
  );

  const threads = [
    t('local-main', 10, {placement: 'local', worktreeId: null}),
    t('local-wt', 20, {placement: 'local', worktreeId: 'wt-local'}),
    t('cloud-main', 30, {placement: 'cloud', worktreeId: null}),
    t('cloud-wt', 40, {placement: 'cloud', worktreeId: 'wt-cloud'}),
  ];

  // Before Cloud is ready, CloudSetupPlace doesn't list threads, so all synced threads stay visible.
  assert.deepEqual(
    cloudFallbackThreads(project, threads, false).map(x => x.id),
    ['local-main', 'local-wt', 'cloud-main', 'cloud-wt'],
  );

  // Once Cloud is ready, PlaceTree('cloud') lists cloud-main & cloud-wt; synced local threads remain in fallback.
  assert.deepEqual(
    cloudFallbackThreads(project, threads, true).map(x => x.id),
    ['local-main', 'local-wt'],
  );
});

test('unbound synced project with a remote repo or cloud machine is not treated as plain', () => {
  const withRemote = {
    id: 'p-remote',
    name: 'Remote',
    sources: [
      {
        id: 's1',
        kind: 'folder',
        name: 'app',
        path: '',
        repo: {remote: 'https://github.com/acme/app'},
        problem: null,
      },
    ],
    worktrees: [],
    createdAt: 0,
    updatedAt: 0,
  } as unknown as Project;

  assert.equal(isPlainProject(null, withRemote), false);

  const plainFolder = {
    id: 'p-plain',
    name: 'Notes',
    sources: [{id: 's2', kind: 'folder', name: 'notes', path: '/tmp/notes'}],
    worktrees: [],
    createdAt: 0,
    updatedAt: 0,
  } as unknown as Project;

  assert.equal(isPlainProject(null, plainFolder), true);
});

test('plain folders stay plain with projects and list each thread in its own project', () => {
  const group = {
    id: 'notes',
    name: 'Notes',
    description: '',
    notes: '',
    issueIds: [],
    linearProjectIds: [],
    worktreeIds: [],
  };

  const main = {...group, id: 'default'};
  const project = {
    id: 'p',
    name: 'Personal',
    sources: [],
    worktrees: [],
    groups: [group],
    createdAt: 0,
    cloud: null,
  } satisfies Project;

  const legacy = t('legacy', 1);
  const assigned = t('assigned', 2, {workspaceGroupId: group.id});
  const threads = [assigned, legacy];
  assert.equal(isPlainProject(null, project), true);
  assert.equal(isPlainProject({git: true} as WorktreeStatus, project), false);
  assert.deepEqual(groupPlaces(project, threads, main).visibleThreads, [
    legacy,
  ]);

  assert.deepEqual(groupPlaces(project, threads, group).visibleThreads, [
    assigned,
  ]);

  const linked = t('linked', 3, {worktreeId: 'wt'});
  assert.deepEqual(
    groupPlaces(project, [linked], {...group, worktreeIds: ['wt']})
      .visibleThreads,
    [linked],
  );
});

test('main place header is hidden for non-git folders with no worktrees', () => {
  const nonGit = {git: false} as WorktreeStatus;
  const git = {git: true} as WorktreeStatus;

  assert.equal(showMainPlaceHeader(null, 0, 0), false);
  assert.equal(showMainPlaceHeader(nonGit, 0, 0), false);
  assert.equal(showMainPlaceHeader(git, 0, 0), true);
  assert.equal(showMainPlaceHeader(nonGit, 1, 0), true);
  assert.equal(showMainPlaceHeader(nonGit, 0, 1), true);
});

test('a blank thread in a project other than Default starts in one of its worktrees', () => {
  const wt = (id: string, extra: Record<string, unknown> = {}) =>
    ({
      id,
      placement: 'local',
      problem: null,
      ...extra,
    }) as Project['worktrees'][number];

  const trees = [
    wt('broken', {problem: 'gone'}),
    wt('cloud', {placement: 'cloud'}),
    wt('a'),
    wt('b'),
  ];

  const both = ['local', 'cloud'] as const;

  const threads = [
    t('last', 1, {worktreeId: 'b'}),
    t('main', 2),
    t('lost', 3, {worktreeId: 'broken'}),
  ];

  // The worktree of the thread last opened in the project.
  assert.equal(
    groupThreadWorktree(trees, threads, 'last', 'local', both)?.id,
    'b',
  );

  // Else the first on the machine shown; never the main checkout or a broken worktree.
  assert.equal(
    groupThreadWorktree(trees, threads, undefined, 'local', both)?.id,
    'a',
  );

  assert.equal(
    groupThreadWorktree(trees, threads, 'main', 'cloud', both)?.id,
    'cloud',
  );

  assert.equal(
    groupThreadWorktree(trees, threads, 'lost', 'local', both)?.id,
    'a',
  );

  // Else its first anywhere.
  assert.equal(
    groupThreadWorktree([wt('a')], threads, undefined, 'cloud', both)?.id,
    'a',
  );

  // None: the caller asks for a worktree first.
  assert.equal(
    groupThreadWorktree([], threads, 'last', 'local', both),
    undefined,
  );

  assert.equal(
    groupThreadWorktree(
      [wt('broken', {problem: 'gone'})],
      [],
      undefined,
      'local',
      both,
    ),
    undefined,
  );

  // With cloud unavailable a cloud worktree isn't a candidate, even when the last thread was in it.
  const inCloud = [t('cloud-last', 1, {worktreeId: 'cloud'})];

  assert.equal(
    groupThreadWorktree(trees, inCloud, 'cloud-last', 'cloud', ['local'])?.id,
    'a',
  );

  assert.equal(
    groupThreadWorktree(
      [wt('cloud', {placement: 'cloud'})],
      inCloud,
      'cloud-last',
      'cloud',
      ['local'],
    ),
    undefined,
  );
});

test('rememberPlaceView caps placeViews and projectPlaces as an LRU', () => {
  (globalThis as {window?: unknown}).window = {
    dispatchEvent: () => true,
    n8nWerk: {
      setViewState: async () => {},
    },
  };

  viewState.set('placeViews', {});
  viewState.set('projectPlaces', {});

  const total = Math.max(MAX_PLACE_VIEWS, MAX_PROJECT_PLACES) + 25;

  for (let i = 0; i < total; i++) {
    rememberPlaceView(
      {projectId: `proj-${i}`, worktreeId: null},
      `thread-${i}`,
    );
  }

  // Refresh an older surviving entry so it moves to the end and survives the next eviction.
  const keepIdx = total - MAX_PLACE_VIEWS;
  rememberPlaceView(
    {projectId: `proj-${keepIdx}`, worktreeId: null},
    `thread-${keepIdx}-updated`,
  );

  rememberPlaceView(
    {projectId: 'proj-extra', worktreeId: null},
    'thread-extra',
  );

  const views = viewState.get('placeViews') as Record<string, string | null>;
  const places = viewState.get('projectPlaces') as Record<string, unknown>;

  assert.equal(Object.keys(views).length, MAX_PLACE_VIEWS);
  assert.equal(Object.keys(places).length, MAX_PROJECT_PLACES);
  assert.equal(views[`proj-${keepIdx}:local`], `thread-${keepIdx}-updated`);
  assert.equal(views['proj-0:local'], undefined);
  assert.equal(views['proj-extra:local'], 'thread-extra');
  assert.ok(`proj-${keepIdx}` in places);
  assert.ok(!('proj-0' in places));
  assert.ok('proj-extra' in places);
});

test('worktrees without open threads go last and both parts keep their order', () => {
  const open = new Set(['b', 'd']);

  assert.deepEqual(
    emptyLast(['a', 'b', 'c', 'd'], id => !open.has(id)),
    ['b', 'd', 'a', 'c'],
  );
});

test('a new thread page in the main checkout lights only the project it was started in', () => {
  // Started in a named project with no worktree: its Threads row, not Default's main checkout.
  assert.equal(groupDraftPlace('local', 'a', 'a'), 'local');
  assert.equal(groupDraftPlace('local', 'a', 'default'), null);
  assert.equal(groupDraftPlace('local', 'a', 'b'), null);
  // Started in the main checkout itself: Default's, on either machine.
  assert.equal(groupDraftPlace('cloud', undefined, 'default'), 'cloud');
  assert.equal(groupDraftPlace('local', undefined, 'a'), null);
  // A worktree is in one project already, whichever group asks.
  assert.equal(groupDraftPlace('w', undefined, 'a'), 'w');
  assert.equal(groupDraftPlace(null, 'a', 'a'), null);
});
