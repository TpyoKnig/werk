import assert from 'node:assert/strict';
import {test} from 'node:test';

import type {BranchPr} from '@n8n-werk/protocol/host-api/types';

import {
  needsAttention,
  projectPrBatches,
  projectPrRows,
} from '../src/renderer/src/features/workspace-groups/project-pr-rows.ts';

const pr: BranchPr = {
  number: 1,
  title: 'Open PR',
  state: 'open',
  url: 'https://github.com/org/repo/pull/1',
};

test('only member worktrees with open or draft PRs are included, deduplicated by URL not number', () => {
  const trees = [
    'local',
    'cloud',
    'other',
    'closed',
    'merged',
    'none',
    'unknown',
  ].map(id => ({id}));

  const draft: BranchPr = {
    ...pr,
    state: 'draft',
    url: 'https://github.com/org/other/pull/1',
  };

  const rows = projectPrRows(trees, {
    local: pr,
    cloud: {...pr},
    other: draft,
    closed: {...pr, state: 'closed', url: 'closed'},
    merged: {...pr, state: 'merged', url: 'merged'},
    none: null,
    outsider: {...pr, url: 'outside'},
  });

  assert.deepEqual(rows, [
    {pr, trees: trees.slice(0, 2)},
    {pr: draft, trees: trees.slice(2, 3)},
  ]);
});

test('attention requires a failed check or requested changes, including on drafts', () => {
  assert.equal(needsAttention({pr}), false);
  assert.equal(
    needsAttention({pr: {...pr, review: 'awaiting', checks: 'pending'}}),
    false,
  );

  assert.equal(
    needsAttention({pr: {...pr, state: 'draft', checks: 'failure'}}),
    true,
  );

  assert.equal(
    needsAttention({pr: {...pr, review: 'changes', checks: 'success'}}),
    true,
  );
});

test('one batch per nonempty placement, stable across worktree reordering', () => {
  const trees = [
    {id: 'c', placement: 'cloud'},
    {id: 'b', placement: 'local'},
    {id: 'a', placement: 'local'},
  ] as const;

  assert.deepEqual(projectPrBatches([...trees]), [
    ['local', ['a', 'b']],
    ['cloud', ['c']],
  ]);

  assert.deepEqual(
    projectPrBatches([...trees].reverse()),
    projectPrBatches([...trees]),
  );

  assert.deepEqual(projectPrBatches([trees[0]]), [['cloud', ['c']]]);
  assert.deepEqual(projectPrBatches([]), []);
});
