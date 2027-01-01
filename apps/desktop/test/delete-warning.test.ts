import assert from 'node:assert/strict';
import {test} from 'node:test';

import type {Worktree} from '@n8n-werk/protocol/host-api/types';

import {deletedFiles} from '../src/renderer/src/lib/delete-warning.ts';

const worktree = (
  placement: Worktree['placement'],
  path = '/data/worktrees/p/w',
  adopted = false,
) =>
  ({
    placement,
    adopted,
    repos: [{repoRoot: '/code/app', path}],
  }) as Worktree;

test('deleting a workspace warns that its cloud copy goes, unpushed work included', () => {
  const text = deletedFiles({
    cloud: {state: 'ready', setupThreadId: null, secretFiles: []},
    worktrees: [worktree('cloud')],
  });

  assert.match(text, /cloud copy of the code is deleted.*haven’t pushed/);
  assert.doesNotMatch(text, /Worktrees/);
});

test('it warns about local worktrees only when there are some, and never claims added folders go', () => {
  assert.match(
    deletedFiles({cloud: null, worktrees: [worktree('local')]}),
    /Worktrees.*deleted, including uncommitted changes\. Folders you added yourself stay\./,
  );
  assert.equal(
    deletedFiles({cloud: null, worktrees: []}),
    'Folders you added yourself stay.',
  );
});

test('worktrees that stay on disk aren’t warned about', () => {
  assert.equal(
    deletedFiles({
      cloud: null,
      worktreeLocation: {kind: 'folder', path: '/trees'},
      worktrees: [
        worktree('local', '/code/elsewhere', true),
        worktree('local', '/code/app/.worktrees/fix'),
        worktree('local', '/trees/app/fix'),
      ],
    }),
    'Folders you added yourself stay.',
  );
});

test('a worktree another computer made has no folder here to warn about', () => {
  assert.equal(
    deletedFiles({
      cloud: null,
      worktrees: [
        {
          ...worktree('local'),
          repos: [{repoRoot: '', path: ''}],
        } as Worktree,
      ],
    }),
    'Folders you added yourself stay.',
  );
});
