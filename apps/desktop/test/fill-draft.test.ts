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

test('a prompt that only starts like the typed text is still added', () => {
  assert.deepEqual(appendText(['Review PR 10'], 'Review PR 1'), [
    'Review PR 10',
    '\n\n',
    'Review PR 1',
  ]);

  const two = ['my notes', '\n\n', 'Review PR 1', '\n\n', 'Review PR 2'];
  assert.equal(appendText(two, 'Review PR 1'), two);
});

test('filling a draft that holds only an image keeps its chip', () => {
  const filled = appendText([{image: 'a'}], 'Review PR 1');
  assert.deepEqual(filled, [{image: 'a'}, '\n\n', 'Review PR 1']);
  assert.equal(appendText(filled, 'Review PR 1'), filled);
});
