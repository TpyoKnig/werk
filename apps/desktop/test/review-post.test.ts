import assert from 'node:assert/strict';
import {test} from 'node:test';

import {onTheirLines} from '../src/renderer/src/features/changes/review-post.ts';
import type {ReviewComment} from '../src/renderer/src/features/changes/review.ts';

const comment = (
  id: string,
  side: 'new' | 'old',
  startLine: number,
  endLine: number,
): ReviewComment => ({
  id,
  path: 'src/a.ts',
  side,
  startLine,
  endLine,
  anchor: endLine,
  code: 'x',
  text: `Comment ${id}`,
});

test('the Changes page posts each comment on its lines, a range from its first line when it spans several', () => {
  const out = onTheirLines([
    comment('c1', 'new', 3, 7),
    comment('c2', 'old', 4, 4),
  ]);

  assert.deepEqual(out, {
    comments: [
      {
        path: 'src/a.ts',
        side: 'RIGHT',
        line: 7,
        startLine: 3,
        body: 'Comment c1',
      },
      {path: 'src/a.ts', side: 'LEFT', line: 4, body: 'Comment c2'},
    ],
    body: '',
    sent: ['c1', 'c2'],
  });
});
