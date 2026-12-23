import assert from 'node:assert/strict';
import {test} from 'node:test';

import {isHiddenThread} from '../src/renderer/src/lib/hidden-thread.ts';

test('agent reviews and PR review threads are hidden from lists; others are not', () => {
  assert.equal(isHiddenThread({reviewOf: 'parent'}), true);
  assert.equal(isHiddenThread({prReview: {prNumber: 7}}), true);
  assert.equal(isHiddenThread({}), false);
});
