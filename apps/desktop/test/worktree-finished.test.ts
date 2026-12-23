import assert from 'node:assert/strict';
import {test} from 'node:test';

import type {
  BranchPr,
  BranchStatus,
  Worktree,
} from '@n8n-werk/protocol/host-api/types';

import {worktreeFinished} from '../src/renderer/src/features/sidebar/place-format.ts';

const worktree: Worktree = {
  id: 'w1',
  name: 'feat/x',
  createdAt: 0,
  problem: null,
  placement: 'local',
  repos: [
    {repoRoot: '/repo', path: '/wt', branch: 'feat/x', baseBranch: 'main'},
  ],
};

const status = (overrides: Partial<BranchStatus> = {}): BranchStatus => ({
  dirty: 0,
  ahead: 0,
  behind: 0,
  missing: false,
  conflicts: 0,
  unfinished: false,
  ...overrides,
});

const mergedPr: BranchPr = {
  number: 42,
  title: 'feat: x',
  url: 'https://github.com/org/repo/pull/42',
  state: 'merged',
};

test('brand-new worktree with no commits is not marked merged', () => {
  assert.equal(worktreeFinished(worktree, status(), null, true), null);
});

test('worktree whose commits landed in base is marked merged', () => {
  assert.equal(
    worktreeFinished(worktree, status({movedFromBase: true}), null, true),
    'merged',
  );
});

test('worktree with a merged PR is marked merged even when still ahead locally', () => {
  assert.equal(
    worktreeFinished(worktree, status({ahead: 2}), mergedPr, true),
    'merged',
  );
});

test('worktree with a merged PR is still marked merged when it has uncommitted changes or conflicts', () => {
  assert.equal(
    worktreeFinished(worktree, status({dirty: 18}), mergedPr, true),
    'merged',
  );

  assert.equal(
    worktreeFinished(worktree, status({conflicts: 1}), mergedPr, true),
    'merged',
  );
});

test('worktree created after a PR was already merged is not marked merged', () => {
  const newerWorktree: Worktree = {...worktree, createdAt: 2_000};
  const olderPr: BranchPr = {...mergedPr, closedAt: 1_000};
  const newerPr: BranchPr = {...mergedPr, closedAt: 3_000};

  assert.equal(worktreeFinished(newerWorktree, status(), olderPr, true), null);
  assert.equal(
    worktreeFinished(newerWorktree, status(), newerPr, true),
    'merged',
  );
});

test('worktree with a closed PR is marked closed, unless the PR closed before the worktree was made', () => {
  const closedPr: BranchPr = {...mergedPr, state: 'closed', closedAt: 1_000};

  assert.equal(
    worktreeFinished(worktree, status({ahead: 2, dirty: 1}), closedPr, true),
    'closed',
  );

  assert.equal(
    worktreeFinished(
      {...worktree, createdAt: 2_000},
      status({ahead: 2}),
      closedPr,
      true,
    ),
    null,
  );

  // Its commits landed another way.
  assert.equal(
    worktreeFinished(worktree, status({movedFromBase: true}), closedPr, true),
    'merged',
  );
});

test('worktree with uncommitted changes or conflicts is not locally merged', () => {
  assert.equal(
    worktreeFinished(
      worktree,
      status({movedFromBase: true, dirty: 1}),
      null,
      true,
    ),
    null,
  );

  assert.equal(
    worktreeFinished(
      worktree,
      status({movedFromBase: true, conflicts: 1}),
      null,
      true,
    ),
    null,
  );
});

test('missing worktree folder is marked deleted', () => {
  assert.equal(
    worktreeFinished(worktree, status({missing: true}), mergedPr, true),
    'deleted',
  );
});

test('worktree with an open or draft PR is not marked locally merged', () => {
  const openPr: BranchPr = {...mergedPr, state: 'open'};
  const draftPr: BranchPr = {...mergedPr, state: 'draft'};

  assert.equal(
    worktreeFinished(worktree, status({movedFromBase: true}), openPr, true),
    null,
  );

  assert.equal(
    worktreeFinished(worktree, status({movedFromBase: true}), draftPr, true),
    null,
  );
});

test('worktree whose baseBranch is its own remote ref is not marked locally merged', () => {
  const selfBaseWorktree: Worktree = {
    ...worktree,
    repos: [
      {
        repoRoot: '/repo',
        path: '/wt',
        branch: 'feat/x',
        baseBranch: 'origin/feat/x',
      },
    ],
  };

  assert.equal(
    worktreeFinished(
      selfBaseWorktree,
      status({movedFromBase: true, ahead: 0}),
      null,
      true,
    ),
    null,
  );
});
