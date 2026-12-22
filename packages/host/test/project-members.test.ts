import assert from 'node:assert/strict';
import {test} from 'node:test';

import type {AppContext} from '../src/app-context.ts';
import {
  isProjectMember,
  orchestratorGroup,
  threadInGroup,
} from '../src/issues/project-members.ts';
import type {ThreadMeta} from '../src/stores/workspace/types.ts';

const thread = (patch: Partial<ThreadMeta> = {}) =>
  ({
    id: 't',
    projectId: 'p',
    worktreeId: null,
    workspaceGroupId: 'g',
    placement: 'local',
    ...patch,
  }) as ThreadMeta;

const ctx = {
  cloudHidden: (t: {placement?: string}) => t.placement === 'cloud',
} as unknown as AppContext;

const scope = {projectId: 'p', groupId: 'g', worktreeIds: new Set(['tree'])};

test('a thread is in a project with its worktree, or by its own mark when it has none', () => {
  const trees = new Set(['tree']);
  assert.ok(threadInGroup(thread(), 'g', trees));
  assert.ok(!threadInGroup(thread({workspaceGroupId: 'other'}), 'g', trees));
  // In a worktree, the worktree decides, whatever mark the thread still carries.
  assert.ok(
    threadInGroup(
      thread({worktreeId: 'tree', workspaceGroupId: undefined}),
      'g',
      trees,
    ),
  );

  assert.ok(!threadInGroup(thread({worktreeId: 'elsewhere'}), 'g', trees));
  // Unmarked threads outside worktrees are "No project".
  assert.ok(!threadInGroup(thread({workspaceGroupId: undefined}), 'g', trees));
  assert.ok(
    threadInGroup(thread({workspaceGroupId: undefined}), 'default', trees),
  );
});

test("a project's members are the user's own live threads in it, with or without a worktree", () => {
  // A child started without a branch in a Git workspace: on the main checkout, marked with the project.
  assert.ok(isProjectMember(ctx, thread(), scope));
  assert.ok(
    isProjectMember(
      ctx,
      thread({worktreeId: 'tree', workspaceGroupId: undefined}),
      scope,
    ),
  );

  for (const patch of [
    {projectId: 'other'},
    {workspaceGroupId: 'other'},
    {workspaceGroupId: undefined},
    {worktreeId: 'elsewhere'},
    {orchestratorGroupId: 'g'},
    {archivedAt: 1},
    {privateTo: 'bot'},
    {fromBot: true},
    {automationId: 'job'},
    {reviewOf: 'x'},
    {placement: 'cloud' as const},
  ])
    assert.ok(
      !isProjectMember(ctx, thread(patch), scope),
      JSON.stringify(patch),
    );
});

test("an orchestrator's project is live only for its own unarchived conversation in a project that still exists", () => {
  const threads: Record<string, Partial<ThreadMeta>> = {
    live: {orchestratorGroupId: 'g'},
    archived: {orchestratorGroupId: 'g', archivedAt: 1},
    gone: {orchestratorGroupId: 'deleted'},
    unnamed: {orchestratorGroupId: 'default'},
    tree: {orchestratorGroupId: 'g', worktreeId: 'tree'},
    bot: {orchestratorGroupId: 'g', fromBot: true},
    plain: {},
  };

  let on = true;
  const host = {
    settings: {featureFlag: () => on},
    bots: {ofProject: () => undefined},
    store: {
      thread: (id: string) => threads[id] && thread(threads[id]),
      project: () => ({id: 'p', groups: [{id: 'g'}, {id: 'default'}]}),
    },
  } as unknown as AppContext;

  assert.equal(orchestratorGroup(host, 'live')?.group.id, 'g');
  assert.equal(orchestratorGroup(host, 'archived'), undefined);
  assert.equal(orchestratorGroup(host, 'archived', true)?.group.id, 'g');
  for (const id of ['gone', 'unnamed', 'tree', 'bot', 'plain', 'missing'])
    assert.equal(orchestratorGroup(host, id), undefined, id);
  on = false;
  assert.equal(orchestratorGroup(host, 'live'), undefined);
});
