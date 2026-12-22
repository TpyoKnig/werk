import assert from 'node:assert/strict';
import {test} from 'node:test';

import {
  findResumeUpdate,
  groupQuestions,
} from '../src/renderer/src/features/workspace-groups/catch-up-rows.ts';

test('a merged PR row is never the thread to resume', () => {
  const pr: {id: string; thread?: {id: string}} = {
    id: 'https://github.com/n8n-io/loop/pull/1',
  };

  const row = {id: 't1', thread: {id: 't1'}};

  assert.equal(findResumeUpdate([pr, row], undefined), undefined);
  assert.equal(findResumeUpdate([pr, row], {id: 't1'}), row);
  assert.equal(findResumeUpdate([pr], {id: 't1'}), undefined);
});

test('a question group keeps its key when its first request is answered', () => {
  const ask = (requestId: string, prompt: string) => ({
    question: {requestId, prompt},
  });

  const first = ask('r1', 'Ship it?');
  const second = ask('r2', '  ship   IT? ');
  const other = ask('r3', 'Which branch?');

  const before = groupQuestions([first, second, other]);
  assert.deepEqual(before, [
    ['ship it?', [first, second]],
    ['which branch?', [other]],
  ]);

  const after = groupQuestions([second, other]);
  assert.equal(after[0]?.[0], before[0]?.[0]);
});
