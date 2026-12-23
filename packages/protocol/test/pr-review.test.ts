import assert from 'node:assert/strict';
import {test} from 'node:test';

import {PostPrReviewInput} from '../src/host-api/inputs.ts';
import {P_LEVELS, PrRetryOptions} from '../src/host-api/pr-review.ts';
import {
  EMPTY_REVIEW,
  ReviewFinding,
  ReviewState,
} from '../src/host-api/review.ts';

test('old saved reviews still parse and P levels are accepted', () => {
  assert.ok(ReviewState.safeParse({...EMPTY_REVIEW}).success);
  assert.ok(
    ReviewFinding.safeParse({
      id: 'f',
      path: 'a',
      startLine: 1,
      endLine: 1,
      severity: 'P0',
      title: 't',
      comment: 'c',
    }).success,
  );

  // Conventional Comments' names, and the label each comment starts with.
  assert.deepEqual(
    Object.values(P_LEVELS).map(l => [l.label, l.tag]),
    [
      ['Blocker', 'blocker'],
      ['Issue', 'issue'],
      ['Suggestion', 'suggestion'],
      ['Nitpick', 'nitpick'],
    ],
  );

  assert.equal(P_LEVELS.P3.meaning, 'Style or naming. Take it or leave it.');
});

test('PostPrReviewInput takes a multi-line comment on the head it was written for', () => {
  const r = PostPrReviewInput.safeParse({
    prNumber: 4,
    headSha: 'a'.repeat(40),
    event: 'COMMENT',
    body: '',
    comments: [
      {
        path: 'a.ts',
        line: 9,
        startLine: 7,
        side: 'RIGHT',
        body: 'x',
      },
    ],
  });

  assert.ok(r.success);
});

test("a review saved with the e2e video's slot still parses, without it", () => {
  const saved = {
    ...EMPTY_REVIEW,
    prSlots: {
      diagram: {state: 'done', sha: 'h1'},
      video: {
        state: 'done',
        sha: 'h1',
        page: '.n8n-werk/pages/r1/proof',
        preview: {threadId: 'r1', callId: 'c1', file: 'index.html'},
      },
      visual: true,
      hasVideo: false,
    },
  };

  const parsed = ReviewState.parse(saved);
  assert.deepEqual(parsed.prSlots, {diagram: {state: 'done', sha: 'h1'}});

  // A diagram slot an older build gave a page keeps only what the diagram uses.
  const diagram = ReviewState.parse({
    ...EMPTY_REVIEW,
    prSlots: {diagram: {state: 'done', sha: 'h1', page: 'x'}},
  });

  assert.deepEqual(diagram.prSlots, {diagram: {state: 'done', sha: 'h1'}});
});

test('retry options take guidelines up to 4,000 characters a field, and nothing else', () => {
  const max = 'x'.repeat(4000);
  assert.ok(
    PrRetryOptions.safeParse({guidelines: {all: max, repo: max}}).success,
  );

  for (const guidelines of [
    {all: 'x'.repeat(4001), repo: ''},
    {all: '', repo: 'x'.repeat(4001)},
  ])
    assert.equal(PrRetryOptions.safeParse({guidelines}).success, false);

  assert.equal(
    PrRetryOptions.safeParse({guidelines: {all: '', repo: ''}, extra: 1})
      .success,
    false,
  );

  assert.equal(
    PrRetryOptions.safeParse({guidelines: {all: '', repo: '', other: ''}})
      .success,
    false,
  );
});
