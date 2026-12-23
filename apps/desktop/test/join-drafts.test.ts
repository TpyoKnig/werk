import assert from 'node:assert/strict';
import {test} from 'node:test';

import {
  joinDrafts,
  joinFiles,
} from '../src/renderer/src/features/composer/join-drafts.ts';

test('text moved to an empty page arrives as it was typed', () => {
  assert.deepEqual(joinDrafts(['fix the bug'], []), ['fix the bug']);
  assert.deepEqual(joinDrafts(['fix the bug'], ['  ']), ['fix the bug']);
});

test('text already on the page is kept, after what moved there', () => {
  assert.deepEqual(joinDrafts(['fix the bug'], ['older note']), [
    'fix the bug',
    '\n',
    'older note',
  ]);
});

test('files of both drafts are kept, or none are moved when a message can’t take them all', () => {
  assert.deepEqual(joinFiles(['a', 'b'], ['c'], 3), ['a', 'b', 'c']);
  assert.equal(joinFiles(['a', 'b'], ['c', 'd'], 3), null);
});

test('nothing typed leaves the page as it was', () => {
  assert.deepEqual(joinDrafts([], ['older note']), ['older note']);
  assert.deepEqual(joinDrafts([' '], ['older note']), ['older note']);
});
