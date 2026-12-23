import assert from 'node:assert/strict';
import {test} from 'node:test';

import {
  reconfirmed,
  withHostRecheck,
  withoutComments,
} from '../src/renderer/src/features/changes/review-merge.ts';

const c = (id: string, extra: {recheck?: boolean; text?: string} = {}) => ({
  id,
  text: extra.text ?? id,
  ...(extra.recheck !== undefined && {recheck: extra.recheck}),
});

test("the window's comments take the host's recheck mark, and keep their own text", () => {
  const local = [c('a', {text: 'edited here'}), c('b'), c('new')];
  const merged = withHostRecheck(local, [{id: 'a', recheck: true}, {id: 'b'}]);

  assert.deepEqual(merged, [
    {id: 'a', text: 'edited here', recheck: true},
    {id: 'b', text: 'b'},
    {id: 'new', text: 'new'},
  ]);

  // Re-confirmed on the host: the mark goes here too.
  assert.deepEqual(withHostRecheck([c('a', {recheck: true})], [{id: 'a'}]), [
    {id: 'a', text: 'a'},
  ]);

  // Nothing to take: the same list comes back, so nothing re-renders.
  assert.equal(withHostRecheck(local, []), local);
});

test('a comment re-confirmed here keeps its confirmation when an older mark from the host comes in', () => {
  // Re-confirmed for the new head; a push of the host's state from before the save still has the old head's mark.
  const local = [{id: 'a', text: 'a', sha: 'new'}];
  assert.equal(
    withHostRecheck(local, [{id: 'a', sha: 'old', recheck: true}]),
    local,
  );

  // On the same head, the host's mark is taken.
  assert.deepEqual(
    withHostRecheck(
      [{id: 'a', text: 'a', sha: 'old'}],
      [{id: 'a', sha: 'old', recheck: true}],
    ),
    [{id: 'a', text: 'a', sha: 'old', recheck: true}],
  );
});

test('a posted review drops only what it sent, from the list as it is now', () => {
  // Sent: a, b. While it posted, c was added and held h was re-confirmed.
  const now = [
    {id: 'a'},
    {id: 'h', sha: 'new', recheck: false},
    {id: 'b'},
    {id: 'c'},
  ];

  assert.deepEqual(withoutComments(now, new Set(['a', 'b'])), [
    {id: 'h', sha: 'new', recheck: false},
    {id: 'c'},
  ]);
});

test('re-confirming moves one comment to the head shown and clears its mark', () => {
  const list = [
    {id: 'a', sha: 'old', recheck: true},
    {id: 'b', sha: 'old'},
  ];

  assert.deepEqual(reconfirmed(list, 'a', 'new'), [
    {id: 'a', sha: 'new', recheck: false},
    {id: 'b', sha: 'old'},
  ]);
});
