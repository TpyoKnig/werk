import assert from 'node:assert/strict';
import {test} from 'node:test';

import {ReviewAsk} from '@n8n-werk/protocol/host-api/review';

import {
  askedIn,
  askOnLines,
  askToComment,
  commentGithubIssue,
  githubBlocked,
  githubDraftNotice,
  newComment,
  type ReviewComment,
  unrecordedAsks,
} from '../src/renderer/src/features/changes/review.ts';

const head = 'a'.repeat(40);
const comment = (stage?: ReviewComment['stage']): ReviewComment => ({
  id: String(Math.random()),
  path: 'src/a.ts',
  ...(stage && {stage}),
  side: 'new',
  startLine: 3,
  endLine: 3,
  anchor: 3,
  code: 'x',
  text: 'nit',
});

test('a GitHub review is posted only from the branch view, on branch comments, at a known commit', () => {
  assert.equal(githubBlocked(7, true, head, [comment('branch')]), null);
  assert.match(
    githubBlocked(7, false, head, []) ?? '',
    /^Uncommitted changes aren't in the PR\. Switch to PR #7/,
  );

  assert.match(
    githubBlocked(7, true, head, [comment('branch'), comment()]) ?? '',
    /^1 comment is on uncommitted changes/,
  );

  assert.match(
    githubBlocked(7, true, head, [comment('staged'), comment('unstaged')]) ??
      '',
    /^2 comments are on uncommitted changes/,
  );

  assert.match(
    githubBlocked(7, true, null, []) ?? '',
    /^Couldn't read which commit/,
  );
});

const askedOn = (view: ReturnType<typeof askedIn>): ReviewAsk => ({
  id: 'q1',
  question: 'Why this?',
  path: 'src/a.ts',
  side: 'new' as const,
  startLine: 4,
  endLine: 5,
  anchor: 5,
  code: 'x',
  answer: 'Because.',
  ...view,
});

test('a comment made from a question in the branch view can go to the PR', () => {
  const ask = askedOn(askedIn({stage: 'branch', base: 'origin/main', head}));
  const onBranch = askToComment(ask, 'src/a.ts');

  assert.equal(onBranch.stage, 'branch');
  assert.equal(onBranch.base, 'origin/main');
  assert.equal(onBranch.head, head);
  assert.equal(onBranch.startLine, 4);
  assert.equal(githubBlocked(7, true, head, [onBranch]), null);
});

test('a question asked on uncommitted lines stays uncommitted when made a comment from the branch view', () => {
  // Asked in the uncommitted view, on lines 4-5 of a file the PR changes too; the branch view is open by the time
  // the answer becomes a comment. The PR's lines 4-5 are other code, so the comment must not be able to go there.
  const ask = askedOn(askedIn(undefined));
  assert.equal(ask.stage, 'uncommitted');
  assert.ok(askOnLines(ask, 'src/a.ts', false));
  assert.ok(!askOnLines(ask, 'src/a.ts', true));

  const made = askToComment(ask, 'src/a.ts');
  assert.equal(made.stage, undefined);
  assert.equal(made.base, undefined);
  assert.match(
    githubBlocked(7, true, head, [made]) ?? '',
    /^1 comment is on uncommitted changes/,
  );
});

test('a comment made on an earlier commit of the branch is kept off the PR', () => {
  const earlier = 'b'.repeat(40);
  const fromAsk = askToComment(
    askedOn(askedIn({stage: 'branch', base: 'origin/main', head: earlier})),
    'src/a.ts',
  );

  const drafted = newComment(
    {
      path: 'src/a.ts',
      side: 'new',
      startLine: 1,
      endLine: 1,
      anchor: 1,
      code: 'y',
      text: 'nit',
    },
    {stage: 'branch', base: 'origin/main', head: earlier},
  );

  assert.equal(drafted.head, earlier);
  assert.match(
    githubBlocked(7, true, head, [fromAsk]) ?? '',
    /^1 comment was made on an earlier commit/,
  );

  assert.match(
    githubBlocked(7, true, head, [fromAsk, drafted]) ?? '',
    /^2 comments were made on an earlier commit/,
  );

  assert.equal(githubBlocked(7, true, earlier, [fromAsk, drafted]), null);
  // Comments saved before heads were recorded still go.
  assert.equal(githubBlocked(7, true, head, [comment('branch')]), null);

  assert.equal(commentGithubIssue(comment(undefined), head), 'uncommitted');
  assert.equal(commentGithubIssue(drafted, head), 'earlier commit');
  assert.equal(commentGithubIssue(drafted, earlier), null);
  assert.equal(commentGithubIssue(comment('branch'), head), null);
});

test('a question saved before views were recorded stays readable in its own list and off the PR', () => {
  // Saved by an earlier version: on lines, answered, with no stage, base or head.
  const saved = ReviewAsk.parse({
    id: 'old',
    question: 'Why this?',
    path: 'src/a.ts',
    side: 'new',
    startLine: 4,
    endLine: 5,
    anchor: 5,
    code: 'x',
    answer: 'Because.',
    replies: [{question: 'And then?', answer: 'It returns.'}],
  });

  const branchAsk = askedOn(
    askedIn({stage: 'branch', base: 'origin/main', head}),
  );

  const stepAsk = {id: 's', question: 'What is this step?', stepId: 'core'};
  const asks = [saved, branchAsk, stepAsk];

  // Not under any file's lines in either view, as they may be the branch's or uncommitted ones...
  assert.ok(!askOnLines(saved, 'src/a.ts', true));
  assert.ok(!askOnLines(saved, 'src/a.ts', false));
  // ...but listed on their own, answers and all, whichever view is open.
  assert.deepEqual(unrecordedAsks(asks), [saved]);
  assert.equal(unrecordedAsks(asks)[0]?.replies?.[0]?.answer, 'It returns.');

  const made = askToComment(saved, 'src/a.ts');
  assert.equal(made.stage, undefined);
  assert.match(made.text, /Because\.[\s\S]*It returns\./);
  assert.match(
    githubBlocked(7, true, head, [made]) ?? '',
    /^1 comment is on uncommitted changes/,
  );
});

test("the user's draft review on GitHub is named with its comments, and joined only on the reviewed commit", () => {
  const draft = {
    id: 'PRR_x',
    comments: 2,
    url: 'https://github.com/o/r/pull/7#pullrequestreview-9',
    commit: head,
  };

  assert.deepEqual(githubDraftNotice(draft, head), {
    notice: 'You have a draft review on GitHub with 2 comments.',
    detail:
      "GitHub won't take another review from you until it's submitted or discarded.",
    canMerge: true,
  });

  assert.equal(
    githubDraftNotice({...draft, comments: 1}, head).notice,
    'You have a draft review on GitHub with 1 comment.',
  );

  assert.equal(
    githubDraftNotice({...draft, comments: 0}, head).notice,
    'You have a draft review on GitHub with no comments.',
  );

  const older = githubDraftNotice({...draft, commit: 'b'.repeat(40)}, head);
  assert.equal(older.canMerge, false);
  assert.match(
    older.detail,
    /earlier commit, so these comments can't be added/,
  );

  assert.equal(githubDraftNotice(draft, null).canMerge, false);
});
