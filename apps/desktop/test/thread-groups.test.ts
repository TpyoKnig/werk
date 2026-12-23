import assert from 'node:assert/strict';
import {describe, it} from 'node:test';

import type {ThreadSummary} from '@n8n-werk/protocol/host-api/types';

import {
  groupContains,
  groupPlaceThreads,
  pinnedThenRecent,
} from '../src/renderer/src/features/sidebar/thread-groups';

const thread = (
  overrides: Partial<ThreadSummary> & {id: string},
): ThreadSummary => ({
  projectId: 'p1',
  worktreeId: null,
  placement: 'local',
  title: overrides.id,
  createdAt: 100,
  updatedAt: 100,
  status: 'idle',
  archivedAt: null,
  unread: false,
  interrupted: false,
  failed: false,
  ...overrides,
});

describe('pinned threads', () => {
  it('lead their place, each part newest first, with their sub-threads', () => {
    const old = thread({id: 'old-pin', updatedAt: 1, pinned: true});
    const recent = thread({id: 'new-pin', updatedAt: 9, pinned: true});
    const loose = thread({id: 'loose', updatedAt: 50});
    const child = thread({id: 'child', updatedAt: 99, startedBy: 'loose'});

    assert.deepEqual(
      [loose, old, child, recent].sort(pinnedThenRecent).map(t => t.id),
      ['new-pin', 'old-pin', 'child', 'loose'],
    );

    // A sub-thread's activity moves its parent up among the unpinned, never above a pinned thread.
    const groups = groupPlaceThreads([loose, old, child, recent]);
    assert.deepEqual(
      groups.map(g => g.root.id),
      ['new-pin', 'old-pin', 'loose'],
    );

    // Pinned itself, a sub-thread still stays under its parent.
    const pinnedChild = {...child, pinned: true};
    assert.deepEqual(
      groupPlaceThreads([loose, pinnedChild, old]).map(g => g.root.id),
      ['old-pin', 'loose'],
    );
  });
});

describe('groupPlaceThreads', () => {
  it('nests same-place children under their parent and orders by latest activity', () => {
    const root = thread({id: 'root', updatedAt: 100});
    const c1 = thread({id: 'c1', startedBy: 'root', updatedAt: 300});
    const c2 = thread({id: 'c2', startedBy: 'root', updatedAt: 200});
    const solo = thread({id: 'solo', updatedAt: 250});

    const groups = groupPlaceThreads([root, c2, solo, c1]);
    assert.deepEqual(
      groups.map(g => g.root.id),
      ['root', 'solo'],
    );

    const first = groups[0];
    assert.ok(first);
    assert.deepEqual(
      first.children.map(c => c.id),
      ['c1', 'c2'],
    );

    assert.equal(groupContains(first, 'c2'), true);
    assert.equal(groupContains(first, 'solo'), false);
  });

  it('keeps threads top-level when their parent is not in this place', () => {
    const childInWorktree = thread({
      id: 'wt-child',
      worktreeId: 'wt-1',
      startedBy: 'main-parent',
      updatedAt: 200,
    });

    const groups = groupPlaceThreads([childInWorktree]);
    const first = groups[0];
    assert.equal(groups.length, 1);
    assert.ok(first);
    assert.equal(first.root.id, 'wt-child');
    assert.deepEqual(first.children, []);
  });

  it('flattens multi-level chains within a place and guards against cycles', () => {
    const root = thread({id: 'r', updatedAt: 100});
    const mid = thread({id: 'm', startedBy: 'r', updatedAt: 150});
    const leaf = thread({id: 'l', startedBy: 'm', updatedAt: 200});
    const cycA = thread({id: 'a', startedBy: 'b', updatedAt: 50});
    const cycB = thread({id: 'b', startedBy: 'a', updatedAt: 60});

    const groups = groupPlaceThreads([root, mid, leaf, cycA, cycB]);
    const rootGroup = groups.find(g => g.root.id === 'r');
    assert.ok(rootGroup);
    assert.deepEqual(
      rootGroup.children.map(c => c.id),
      ['l', 'm'],
    );
  });
});
