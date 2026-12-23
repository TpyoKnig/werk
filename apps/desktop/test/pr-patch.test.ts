import assert from 'node:assert/strict';
import {test} from 'node:test';

import {
  cardParts,
  cardView,
  PATCH_VIEW_MAX_LINES,
  patchesFor,
  patchLabels,
  patchView,
  patchViews,
} from '../src/renderer/src/features/pr-review/pr-patch.ts';

test('a patch becomes its hunks on each side, each line numbered as in the file', () => {
  const view = patchView(
    [
      '@@ -10,4 +10,5 @@ function a() {',
      ' keep 10',
      '-old 11',
      '+new 11',
      '+new 12',
      ' keep 12',
      ' keep 13',
      '@@ -40,3 +41,2 @@',
      ' keep 40',
      '-gone 41',
      ' keep 42',
    ].join('\n'),
  );

  assert.ok(view);
  // A separator stands for the unchanged lines above the first hunk, and between the two.
  assert.equal(
    view.original,
    [
      '',
      'keep 10',
      'old 11',
      'keep 12',
      'keep 13',
      '',
      'keep 40',
      'gone 41',
      'keep 42',
    ].join('\n'),
  );

  assert.equal(
    view.modified,
    [
      '',
      'keep 10',
      'new 11',
      'new 12',
      'keep 12',
      'keep 13',
      '',
      'keep 40',
      'keep 42',
    ].join('\n'),
  );

  assert.deepEqual(view.oldNumbers, [null, 10, 11, 12, 13, null, 40, 41, 42]);
  assert.deepEqual(view.newNumbers, [null, 10, 11, 12, 13, 14, null, 41, 42]);
  assert.equal(view.additions, 2);
  assert.equal(view.deletions, 2);

  const labels = patchLabels(view);
  assert.equal(labels.original(1), '');
  assert.equal(labels.original(3), '11');
  assert.equal(labels.modified(4), '12');
  assert.equal(labels.modified(99), '');
  assert.equal(labels.minChars, 2);
});

test('a hunk at the top of the file has no separator above it', () => {
  const view = patchView('@@ -1,2 +1,2 @@\n-a\n+b\n c\n');
  assert.equal(view?.original, 'a\nc');
  assert.equal(view?.modified, 'b\nc');
  assert.deepEqual(view?.newNumbers, [1, 2]);
});

test('a new or deleted file reads as the whole file, which the card shows as one', () => {
  const added = patchView('@@ -0,0 +1,2 @@\n+one\n+two');
  assert.equal(added?.original, '');
  assert.equal(added?.modified, 'one\ntwo\n');
  assert.deepEqual(added?.newNumbers, [1, 2]);

  const deleted = patchView('@@ -1,2 +0,0 @@\n-one\n-two');
  assert.equal(deleted?.original, 'one\ntwo\n');
  assert.equal(deleted?.modified, '');
});

test('"no newline at end of file" and blank context lines are read as git means them', () => {
  const view = patchView(
    '@@ -1,3 +1,3 @@\n a\n\n-b\n\\ No newline at end of file\n+c\n\\ No newline at end of file',
  );

  assert.equal(view?.original, 'a\n\nb');
  assert.equal(view?.modified, 'a\n\nc');
});

test('patch text stays text: markup in it is only ever code', () => {
  const view = patchView(
    '@@ -1 +1 @@\n-<b>x</b>\n+<img src=x onerror=alert(1)>',
  );

  assert.equal(view?.modified, '<img src=x onerror=alert(1)>');
});

test('a patch with no hunk, or a file without a patch, has no view', () => {
  assert.equal(patchView(''), null);
  assert.equal(patchView('Binary files differ'), null);

  const views = patchViews([
    {
      filename: 'a.ts',
      status: 'modified',
      additions: 1,
      deletions: 0,
      patch: '@@ -1 +1,2 @@\n a\n+b',
    },
    {filename: 'logo.png', status: 'added', additions: 0, deletions: 0},
  ]);

  assert.deepEqual([...views.keys()], ['a.ts']);
});

test("a card shows git's diff once it's in, GitHub's patch until then, or why it waits", () => {
  const patch = patchView('@@ -1 +1 @@\n-a\n+b')!;
  const local = {original: 'a\n', modified: 'b\n', additions: 1, deletions: 1};

  // Before the fetch: the patch, read-only.
  assert.deepEqual(
    cardView(undefined, patch, {fetched: false, patchesLoaded: true}),
    {kind: 'patch', view: patch},
  );

  // Git's diff takes its place the moment it loads, fetched or not, and a failure shows (with Retry) rather than
  // falling back.
  assert.deepEqual(
    cardView(local, patch, {fetched: true, patchesLoaded: true}),
    {kind: 'local', diff: local},
  );

  assert.deepEqual(
    cardView({error: 'boom'}, patch, {fetched: true, patchesLoaded: true}),
    {kind: 'local', diff: {error: 'boom'}},
  );

  // No patch (binary, or too big for GitHub): it waits for the fetch, then for git.
  assert.deepEqual(
    cardView(undefined, undefined, {fetched: false, patchesLoaded: true}),
    {kind: 'waiting', text: 'Diff available once the PR is fetched'},
  );

  assert.deepEqual(
    cardView(undefined, undefined, {fetched: true, patchesLoaded: true}),
    {kind: 'waiting', text: 'Loading diff…'},
  );

  // GitHub's patches still on their way.
  assert.deepEqual(
    cardView(undefined, undefined, {fetched: false, patchesLoaded: false}),
    {kind: 'waiting', text: 'Loading diff…'},
  );
});

test("a card draws GitHub's patch as a read-only diff, git's diff once in, and a failure as a Retry", () => {
  const patch = patchView('@@ -1 +1 @@\n-a\n+b')!;
  const change = {additions: 5, deletions: 0};

  const fromPatch = cardParts({kind: 'patch', view: patch}, change);
  assert.equal(fromPatch.patch, patch);
  assert.deepEqual(fromPatch.diff, {
    original: 'a',
    modified: 'b',
    // GitHub's count for the file, which the header showed already.
    additions: 5,
    deletions: 1,
  });

  const local = {original: 'a\n', modified: 'b\n', additions: 1, deletions: 1};
  assert.deepEqual(cardParts({kind: 'local', diff: local}, change), {
    diff: local,
    failed: null,
    patch: null,
    waiting: 'Loading diff…',
  });

  assert.deepEqual(cardParts({kind: 'local', diff: {error: 'boom'}}, change), {
    diff: undefined,
    failed: {error: 'boom'},
    patch: null,
    waiting: 'Loading diff…',
  });

  assert.deepEqual(
    cardParts(
      {kind: 'waiting', text: 'Diff available once the PR is fetched'},
      change,
    ),
    {
      diff: undefined,
      failed: null,
      patch: null,
      waiting: 'Diff available once the PR is fetched',
    },
  );
});

test('a 200k-line patch makes no view: the card waits for the fetch rather than take the page down', () => {
  const lines = Array.from({length: 200_000}, (_, i) => `+line ${i}`);
  const patch = `@@ -0,0 +1,200000 @@\n${lines.join('\n')}`;

  assert.equal(patchView(patch), null);
  const views = patchViews([
    {
      filename: 'big.ts',
      status: 'added',
      additions: 200_000,
      deletions: 0,
      patch,
    },
  ]);

  assert.equal(views.size, 0);
  assert.deepEqual(
    cardView(undefined, views.get('big.ts'), {
      fetched: false,
      patchesLoaded: true,
    }),
    {kind: 'waiting', text: 'Diff available once the PR is fetched'},
  );

  // Just under the cap it's drawn, and numbering it doesn't spread its lines as arguments.
  const most = Array.from(
    {length: PATCH_VIEW_MAX_LINES - 1},
    (_, i) => `+l${i}`,
  );

  const view = patchView(`@@ -0,0 +1,${most.length} @@\n${most.join('\n')}`);
  assert.ok(view);
  assert.equal(patchLabels(view).minChars, String(most.length).length);

  const huge = {
    original: '',
    modified: '',
    oldNumbers: [],
    newNumbers: Array.from({length: 200_000}, (_, i) => i + 1),
    additions: 0,
    deletions: 0,
  };

  assert.equal(patchLabels(huge).minChars, 6);
});

test("GitHub's patches show only for the head the review shows", () => {
  const files = [
    {filename: 'a.ts', status: 'modified' as const, additions: 1, deletions: 0},
  ];

  assert.equal(patchesFor({headSha: 'aaa', files}, 'aaa'), files);
  // Before the session, with no head known yet: GitHub's read stands.
  assert.equal(patchesFor({headSha: 'aaa', files}, null), files);
  // Pushed to since GitHub read them: they're another commit's.
  assert.equal(patchesFor({headSha: 'aaa', files}, 'bbb'), null);
  // GitHub couldn't say which head.
  assert.equal(patchesFor({headSha: null, files}, 'aaa'), null);
  assert.equal(patchesFor(null, 'aaa'), null);
});
