import assert from 'node:assert/strict';
import {test} from 'node:test';

import {findingCommentText} from '../src/renderer/src/features/changes/finding-comment.ts';

const f = (severity: string, suggestion?: string) => ({
  severity: severity as never,
  title: 'Retries never stop',
  comment: 'The loop has no cap; add `maxRetries`.',
  suggestion,
});

test('a PR finding becomes a comment that starts with its Conventional Comments label', () => {
  for (const [level, tag] of [
    ['P0', 'blocker'],
    ['P1', 'issue'],
    ['P2', 'suggestion'],
    ['P3', 'nitpick'],
  ])
    assert.equal(
      findingCommentText(f(level!)),
      `**${tag}:** Retries never stop\n\nThe loop has no cap; add \`maxRetries\`.`,
    );

  assert.equal(
    findingCommentText(f('P1', 'retries < 3')),
    '**issue:** Retries never stop\n\nThe loop has no cap; add `maxRetries`.\n\nSuggested change:\n```\nretries < 3\n```',
  );
});

test("a chat thread's agent review finding keeps its one-line words, without a label", () => {
  assert.equal(
    findingCommentText(f('must')),
    'Retries never stop. The loop has no cap; add `maxRetries`.',
  );
});
