import assert from 'node:assert/strict';
import {test} from 'node:test';

import {appendText} from '../src/renderer/src/features/composer/segments.ts';

test('filling a draft keeps what was typed and adds the text once', () => {
  assert.deepEqual(appendText([], 'Review PR 1'), ['Review PR 1']);
  assert.deepEqual(appendText(['  '], 'Review PR 1'), ['Review PR 1']);

  const filled = appendText(['my notes'], 'Review PR 2');
  assert.deepEqual(filled, ['my notes', '\n\n', 'Review PR 2']);
  assert.equal(appendText(filled, 'Review PR 2'), filled);
});
