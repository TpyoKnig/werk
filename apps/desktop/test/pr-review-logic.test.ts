import assert from 'node:assert/strict';
import {test} from 'node:test';

import type {
  ReviewFinding,
  SavedReviewComment,
} from '@n8n-werk/protocol/host-api/review';
import type {
  FileDiff,
  PullRequestChoice,
} from '@n8n-werk/protocol/host-api/types';

import {SEVERITY} from '../src/renderer/src/features/changes/severity.ts';
import {diffHunks} from '../src/renderer/src/features/pr-review/diff-hunks.ts';
import {
  canResume,
  checkoutProblem,
  codeReviewWait,
  diagramOff,
  DIFF_TIMEOUT_MS,
  diffBatches,
  diffTimeouts,
  findingGroups,
  groupPrs,
  guideView,
  guidelinesDirty,
  guidelinesBoxMode,
  savedGuidelines,
  isRejectedReview,
  levelCounts,
  orderedFiles,
  prHead,
  prTab,
  reviewPanelStatus,
  slotView,
  submitBlock,
  submittable,
  toPostComments,
  undecided,
} from '../src/renderer/src/features/pr-review/pr-review-logic.ts';

function find(id: string, severity: ReviewFinding['severity']): ReviewFinding {
  return {
    id,
    path: 'a.ts',
    startLine: 1,
    endLine: 1,
    severity,
    title: id,
    comment: '',
  };
}

function cmt(
  id: string,
  sha: string,
  where: Partial<SavedReviewComment> = {},
): SavedReviewComment {
  return {
    id,
    path: 'a.ts',
    side: 'new',
    startLine: 1,
    endLine: 1,
    anchor: 0,
    code: '',
    text: id,
    sha,
    ...where,
  };
}

/** A 1000-line file whose lines `from` to `to` changed, on both sides. */
function diffsWith(
  path: string,
  [from, to]: [number, number],
): Map<string, FileDiff> {
  const lines = (mark: string) =>
    Array.from({length: 1000}, (_, i) =>
      i + 1 >= from && i + 1 <= to ? `${mark}${i + 1}` : `line ${i + 1}`,
    ).join('\n');

  return new Map([
    [
      path,
      {
        original: lines('old '),
        modified: lines('new '),
        additions: to - from + 1,
        deletions: to - from + 1,
      },
    ],
  ]);
}

function pr(
  number: number,
  mine: Partial<PullRequestChoice> = {},
): PullRequestChoice {
  return {
    number,
    title: `PR ${number}`,
    url: '',
    author: 'x',
    branch: 'b',
    base: 'main',
    additions: 0,
    deletions: 0,
    updatedAt: 0,
    isDraft: false,
    reviewRequested: false,
    authoredByMe: false,
    ...mine,
  };
}

test('approve-all targets undecided findings at the filtered level', () => {
  const f: ReviewFinding[] = [
    find('a', 'P0'),
    find('b', 'P2'),
    {...find('c', 'P2'), decision: 'dismissed'},
    find('d', 'must'),
  ];

  assert.deepEqual(
    undecided(f, 'P2').map(x => x.id),
    ['b'],
  );

  assert.deepEqual(
    undecided(f).map(x => x.id),
    ['a', 'b'],
  );
});

test('level counts include decided findings and skip non-P severities', () => {
  const counts = levelCounts([
    find('a', 'P0'),
    find('b', 'P2'),
    {...find('c', 'P2'), decision: 'added'},
    find('d', 'nit'),
  ]);

  assert.deepEqual(counts, {P0: 1, P1: 0, P2: 2, P3: 0});
});

test('comments from an older head are held out of submit', () => {
  const {send, held} = submittable(
    [cmt('1', 'new'), cmt('2', 'old'), {...cmt('3', 'new'), recheck: true}],
    'new',
  );

  assert.deepEqual(
    send.map(c => c.id),
    ['1'],
  );

  assert.deepEqual(
    held.map(c => c.id),
    ['2', '3'],
  );
});

test('submit is blocked when GitHub moved on', () => {
  assert.equal(submitBlock('a', 'b'), 'This PR has new commits: Update first');
  assert.equal(submitBlock('a', 'a'), null);
  assert.equal(submitBlock('a', undefined), null);
});

test('slotView is idle without a slot and stale for another head', () => {
  assert.deepEqual(slotView(undefined, 'h'), {state: 'idle', stale: false});
  assert.deepEqual(slotView({state: 'done', sha: 'h'}, 'h'), {
    state: 'done',
    stale: false,
    reason: undefined,
  });

  assert.deepEqual(
    slotView({state: 'failed', reason: 'boom', sha: 'old'}, 'h'),
    {state: 'failed', stale: true, reason: 'boom'},
  );
});

test('groupPrs orders groups, puts each PR once and omits empty groups', () => {
  const groups = groupPrs([
    pr(1),
    pr(2, {authoredByMe: true}),
    pr(3, {reviewRequested: true, authoredByMe: true}),
    pr(4, {reviewRequested: true}),
  ]);

  assert.deepEqual(
    groups.map(g => [g.group, g.prs.map(p => p.number)]),
    [
      ['Review requested', [3, 4]],
      ['Yours', [2]],
      ['All open', [1]],
    ],
  );

  assert.deepEqual(
    groupPrs([pr(1)]).map(g => g.group),
    ['All open'],
  );

  assert.deepEqual(groupPrs([]), []);
});

test('P levels show as plain words from the protocol copy, without their codes', () => {
  assert.equal(SEVERITY.P0.label, 'Blocker');
  assert.equal(SEVERITY.P1.label, 'Issue');
  assert.equal(SEVERITY.P2.label, 'Suggestion');
  assert.equal(SEVERITY.P3.label, 'Nitpick');
});

test('comments off the diff go into the review body', () => {
  const r = toPostComments(
    [cmt('1', 'x', {path: 'a.ts', startLine: 900, endLine: 900})],
    diffsWith('a.ts', [1, 20]),
  );

  assert.equal(r.comments.length, 0);
  assert.match(r.body, /\*\*a\.ts:900\*\*/);
});

test('comments in the diff go on their lines, with the side of each end', () => {
  const r = toPostComments(
    [
      cmt('1', 'x', {startLine: 3, endLine: 3, text: 'one'}),
      cmt('2', 'x', {startLine: 5, endLine: 8, text: 'range'}),
      cmt('3', 'x', {side: 'old', startLine: 10, endLine: 12, text: 'gone'}),
      // Context git shows around a change is in the diff too: three lines past the last changed one.
      cmt('4', 'x', {startLine: 23, endLine: 23, text: 'context'}),
    ],
    diffsWith('a.ts', [1, 20]),
  );

  assert.deepEqual(r.comments, [
    {path: 'a.ts', line: 3, side: 'RIGHT', body: 'one'},
    {
      path: 'a.ts',
      line: 8,
      side: 'RIGHT',
      startLine: 5,
      body: 'range',
    },
    {
      path: 'a.ts',
      line: 12,
      side: 'LEFT',
      startLine: 10,
      body: 'gone',
    },
    {path: 'a.ts', line: 23, side: 'RIGHT', body: 'context'},
  ]);

  assert.equal(r.body, '');
});

test('a range half outside the diff, or on a file without one, goes into the body', () => {
  const r = toPostComments(
    [
      cmt('1', 'x', {startLine: 18, endLine: 40, text: 'half'}),
      cmt('2', 'x', {path: 'b.ts', startLine: 1, endLine: 1, text: 'no diff'}),
      cmt('3', 'x', {side: 'old', startLine: 30, endLine: 30, text: 'old'}),
    ],
    diffsWith('a.ts', [1, 20]),
  );

  assert.equal(r.comments.length, 0);
  assert.equal(
    r.body,
    '**a.ts:18-40** half\n\n**b.ts:1** no diff\n\n**a.ts:30 (removed)** old',
  );
});

test('every line of a new file is in the diff', () => {
  const diffs = new Map<string, FileDiff>([
    ['n.ts', {original: '', modified: 'a\nb\nc', additions: 3, deletions: 0}],
  ]);

  const r = toPostComments(
    [cmt('1', 'x', {path: 'n.ts', startLine: 1, endLine: 3, text: 'all'})],
    diffs,
  );

  assert.equal(r.comments.length, 1);
  assert.equal(r.body, '');
});

test('hunks are cut as git cuts them: changes apart get their own, close ones share one', () => {
  const base = Array.from({length: 40}, (_, i) => `l${i + 1}`);
  const next = [...base];
  next.splice(4, 0, 'added after 4'); // new line 5
  next[20] = 'changed'; // old line 20, new line 21
  next[24] = 'changed too'; // old line 24, new line 25: within 6 of the last, so the same hunk

  assert.deepEqual(diffHunks(base.join('\n'), next.join('\n')), {
    old: [
      [2, 7],
      [17, 27],
    ],
    new: [
      [2, 8],
      [18, 28],
    ],
  });

  assert.deepEqual(diffHunks('a\nb', 'a\nb'), {old: [], new: []});
  assert.deepEqual(diffHunks('a\nb', ''), {old: [[1, 2]], new: []});
});

test("files go in the guide's order with its notes, then the ones it leaves out", () => {
  const changes = [{path: 'a'}, {path: 'b'}, {path: 'c'}];
  const step = (supporting: boolean, paths: string[]) => ({
    id: paths.join(),
    title: '',
    why: '',
    supporting,
    files: paths.map(path => ({path, note: `about ${path}`})),
  });

  assert.deepEqual(
    orderedFiles(changes, [step(true, ['a']), step(false, ['b', 'gone'])]).map(
      f => [f.change.path, f.note],
    ),
    [
      ['b', 'about b'],
      ['a', 'about a'],
      ['c', ''],
    ],
  );

  assert.deepEqual(
    orderedFiles(changes, undefined).map(f => f.change.path),
    ['a', 'b', 'c'],
  );
});

test('past the edit limit a file has no hunks, so its comments go into the body', () => {
  // Every line differs: far more edits than are worked out exactly.
  const a = Array.from({length: 3000}, (_, i) => `a${i}`).join('\n');
  const b = Array.from({length: 3000}, (_, i) => `b${i}`).join('\n');
  assert.deepEqual(diffHunks(a, b), {old: [], new: []});

  const r = toPostComments(
    [cmt('1', 'x', {path: 'big.ts', startLine: 10, endLine: 10, text: 'here'})],
    new Map([
      ['big.ts', {original: a, modified: b, additions: 3000, deletions: 3000}],
    ]),
  );

  assert.equal(r.comments.length, 0);
  assert.equal(r.body, '**big.ts:10** here');
});

test('all to body puts even comments on the diff into the body', () => {
  const r = toPostComments(
    [
      cmt('1', 'x', {startLine: 3, endLine: 3, text: 'one'}),
      cmt('2', 'x', {side: 'old', startLine: 5, endLine: 8, text: 'range'}),
    ],
    diffsWith('a.ts', [1, 20]),
    {allToBody: true},
  );

  assert.deepEqual(r.comments, []);
  assert.equal(r.body, '**a.ts:3** one\n\n**a.ts:5-8 (removed)** range');
});

test("GitHub refusing the review's contents is told apart from other failures", () => {
  assert.ok(isRejectedReview('gh: Unprocessable Entity (HTTP 422)'));
  assert.ok(
    isRejectedReview(
      'Pull request review thread line must be part of the diff',
    ),
  );

  assert.ok(isRejectedReview('Path could not be resolved'));
  assert.ok(!isRejectedReview('gh: Not Found (HTTP 404)'));
  assert.ok(!isRejectedReview('network timeout'));
});

test('Resume is offered only for runs that did not finish for the head, while nothing works', () => {
  const guide = {fingerprint: 'f', steps: []};
  const run = (status: 'running' | 'done' | 'failed' | 'stopped') => ({
    reviewThreadId: 'r',
    fingerprint: 'f',
    paths: [],
    startedAt: 0,
    status,
    activity: [],
  });

  const done = {state: 'done' as const, sha: 'h1'};
  const finished = {guide, agentReview: run('done'), prSlots: {diagram: done}};
  assert.equal(canResume(finished, 'h1'), false);

  // Each unfinished run on its own.
  assert.equal(canResume({...finished, guide: null}, 'h1'), true);
  assert.equal(canResume({...finished, agentReview: null}, 'h1'), true);
  assert.equal(
    canResume({...finished, agentReview: run('stopped')}, 'h1'),
    true,
  );

  assert.equal(canResume({...finished, prSlots: {}}, 'h1'), true);
  assert.equal(
    canResume(
      {
        ...finished,
        prSlots: {
          diagram: {
            state: 'failed',
            sha: 'h1',
            reason: 'Stopped before it finished',
            cutOff: true,
          },
        },
      },
      'h1',
    ),
    true,
  );

  // A run that failed by itself has Retry, not Resume.
  assert.equal(
    canResume({...finished, agentReview: run('failed')}, 'h1'),
    false,
  );

  assert.equal(
    canResume(
      {
        ...finished,
        prSlots: {diagram: {state: 'failed', sha: 'h1', reason: 'crashed'}},
      },
      'h1',
    ),
    false,
  );

  // Not while something works, nor for results made for another head (that's Regenerate).
  const unfinished = {...finished, agentReview: run('stopped')};
  assert.equal(
    canResume(
      {...unfinished, prSlots: {diagram: {state: 'working', sha: 'h1'}}},
      'h1',
    ),
    false,
  );

  assert.equal(canResume({...unfinished, generating: true}, 'h1'), false);
  assert.equal(canResume({...unfinished, guide: null}, 'h2'), false);
  assert.equal(canResume({...unfinished, findingsStale: true}, 'h1'), false);
});

test('Code review shows cards once the files are known, from the session or GitHub, without waiting for diffs', () => {
  assert.deepEqual(codeReviewWait(false, []), {kind: 'files'});
  assert.deepEqual(codeReviewWait(true, []), {kind: 'none'});
  assert.equal(codeReviewWait(true, [{path: 'a.ts'}, {path: 'b.ts'}]), null);
});

test('a diff still missing 15 s after it was asked for is late, and the next one due says when to look again', () => {
  const asked = new Map([
    ['a.ts', 0],
    ['b.ts', 5_000],
    ['c.ts', 1_000],
  ]);

  // Nothing is late before its time; the earliest deadline is next.
  assert.deepEqual(diffTimeouts(asked, new Map(), 14_999), {
    late: new Set(),
    next: 15_000,
  });

  // a.ts is late at 15 s; c.ts came in, so b.ts is the one left to wait for.
  assert.deepEqual(diffTimeouts(asked, new Map([['c.ts', {}]]), 15_000), {
    late: new Set(['a.ts']),
    next: 20_000,
  });

  // One that loaded, even as an error, is never late; with all in, nothing is due.
  assert.deepEqual(
    diffTimeouts(
      asked,
      new Map<string, unknown>([
        ['a.ts', {error: 'boom'}],
        ['b.ts', {}],
        ['c.ts', {}],
      ]),
      60_000,
    ),
    {late: new Set(), next: null},
  );

  // Retry asks again: the clock starts over for that file.
  assert.equal(DIFF_TIMEOUT_MS, 15_000);
  assert.deepEqual(
    diffTimeouts(new Map([['a.ts', 16_000]]), new Map(), 20_000),
    {
      late: new Set(),
      next: 31_000,
    },
  );
});

test('diffs load in small batches, in order, skipping what is loaded or already asked for', () => {
  const paths = ['a', 'b', 'c', 'd', 'e', 'f', 'g'];

  assert.deepEqual(diffBatches(paths, new Map(), new Set(), 3), [
    ['a', 'b', 'c'],
    ['d', 'e', 'f'],
    ['g'],
  ]);

  assert.deepEqual(
    diffBatches(paths, new Map([['b', {}]]), new Set(['a', 'e']), 2),
    [
      ['c', 'd'],
      ['f', 'g'],
    ],
  );

  assert.deepEqual(diffBatches([], new Map(), new Set(), 4), []);
});

test("the PR shown takes the list's item at the click, then GitHub's details, then the session's", () => {
  const choice = {
    number: 9,
    title: 'Listed title',
    url: 'https://github.com/o/r/pull/9',
    author: 'ana',
    branch: 'topic',
    base: 'main',
    additions: 1,
    deletions: 0,
    updatedAt: 0,
    isDraft: true,
    reviewRequested: false,
    authoredByMe: false,
  };

  const atClick = prHead(9, {choice});
  assert.equal(atClick.title, 'Listed title');
  assert.equal(atClick.headRefName, 'topic');
  assert.equal(atClick.baseRefName, 'main');
  assert.equal(atClick.isDraft, true);
  // The list doesn't say whether it's a fork, nor what its description is.
  assert.equal(atClick.isFork, undefined);
  assert.equal(atClick.body, undefined);

  const details = {
    title: 'Renamed on GitHub',
    isFork: true,
    isDraft: false,
    body: 'Fresh',
  };

  const withDetails = prHead(9, {choice, details});
  assert.equal(withDetails.title, 'Renamed on GitHub');
  assert.equal(withDetails.isFork, true);
  assert.equal(withDetails.isDraft, false);
  assert.equal(withDetails.body, 'Fresh');

  const session = {
    number: 9,
    title: 'Reviewed title',
    author: 'ana',
    url: 'https://github.com/o/r/pull/9',
    headRefName: 'topic',
    baseRefName: 'main',
    headSha: 'abc',
    body: 'As reviewed',
    isFork: true,
  };

  const withSession = prHead(9, {choice, details, session});
  assert.equal(withSession.title, 'Reviewed title');
  assert.equal(withSession.body, 'As reviewed');
  assert.equal(withSession.isDraft, false);

  // A PR opened by its number, not in the list, has only its number until GitHub answers.
  const unlisted = prHead(12, {});
  assert.equal(unlisted.title, 'PR #12');
  assert.equal(unlisted.author, '');
  assert.equal(unlisted.body, undefined);
});

test('Code review’s file notes: writing while the guide is made, why when it failed, else nothing', () => {
  const guide = {fingerprint: 'f', steps: []};
  const idle = {guide: null, generating: false};

  // Nothing made and nothing making it: nothing to say, nothing waits on it.
  assert.equal(guideView(idle, false), null);
  // The guide is being made, or the session is still starting its runs.
  assert.deepEqual(guideView({...idle, generating: true}, false), {
    kind: 'writing',
  });

  assert.deepEqual(guideView(idle, true), {kind: 'writing'});
  // Made again over an older one: writing.
  assert.deepEqual(guideView({guide, generating: true}, false), {
    kind: 'writing',
  });

  // Made: the notes are on the files, with nothing above them, whatever an older build saved as a summary.
  assert.equal(guideView({...idle, guide}, false), null);
  assert.equal(
    guideView({...idle, guide: {...guide, summary: 'Old.'}}, false),
    null,
  );

  // A failed guide says why, once nothing is making one; a guide made since wins.
  assert.deepEqual(guideView({...idle, guideError: 'Rate limited.'}, false), {
    kind: 'failed',
    reason: 'Rate limited.',
  });

  assert.deepEqual(
    guideView({...idle, guideError: 'Rate limited.', generating: true}, false),
    {kind: 'writing'},
  );

  assert.deepEqual(guideView({...idle, guideError: 'Rate limited.'}, true), {
    kind: 'writing',
  });

  assert.equal(guideView({...idle, guide, guideError: 'Old.'}, false), null);
});

test('a tab from before the three tabs opens on Overview, and Architecture opens Diagram', () => {
  assert.equal(prTab('understand'), 'overview');
  assert.equal(prTab('architecture'), 'diagram');
  assert.equal(prTab('diagram'), 'diagram');
  assert.equal(prTab('code-review'), 'code-review');
  assert.equal(prTab('overview'), 'overview');
  assert.equal(prTab('nonsense'), 'overview');
});

test('the checkout banner shows for a failed checkout, and for one left fetched with nothing running', () => {
  assert.equal(
    checkoutProblem({stage: 'failed', checkoutError: 'disk full'}),
    'disk full',
  );

  assert.equal(checkoutProblem({stage: 'failed'}), 'it failed.');
  assert.match(
    checkoutProblem({stage: 'fetched', checkingOut: false}) ?? '',
    /stopped before it finished/,
  );

  // Running, or not said (a session the host didn't list): no banner.
  assert.equal(checkoutProblem({stage: 'fetched', checkingOut: true}), null);
  assert.equal(checkoutProblem({stage: 'fetched'}), null);
  assert.equal(checkoutProblem({stage: 'ready', checkingOut: false}), null);
  assert.equal(checkoutProblem({}), null);
});

test('findingGroups: by level, most severe first, then by file and line; empty levels and old severities left out', () => {
  const at = (
    id: string,
    severity: ReviewFinding['severity'],
    path: string,
    startLine: number,
  ): ReviewFinding => ({
    ...find(id, severity),
    path,
    startLine,
    endLine: startLine,
  });

  const groups = findingGroups([
    at('nit-b', 'P3', 'b.ts', 4),
    at('should-b9', 'P2', 'b.ts', 9),
    at('nit-a', 'P3', 'a.ts', 40),
    at('should-a', 'P2', 'a.ts', 12),
    at('should-b2', 'P2', 'b.ts', 2),
    at('blocker', 'P0', 'z/z.ts', 1),
    at('old', 'must', 'a.ts', 1),
  ]);

  assert.deepEqual(
    groups.map(g => [g.level, g.findings.map(f => f.id)]),
    [
      ['P0', ['blocker']],
      ['P2', ['should-a', 'should-b2', 'should-b9']],
      ['P3', ['nit-a', 'nit-b']],
    ],
  );

  assert.deepEqual(findingGroups([]), []);
});

test('reviewPanelStatus: fetching, the checkout, then the review running, done, stopped or failed', () => {
  const ready = {stage: 'ready' as const};
  const run = (
    status: 'running' | 'done' | 'failed' | 'stopped',
    extra: {error?: string; activity?: string[]} = {},
  ) => ({status, activity: [], ...extra});

  const none = {agentReview: null, reviewError: null};

  assert.deepEqual(reviewPanelStatus(null, none, true, true), {
    kind: 'fetching',
  });

  assert.deepEqual(reviewPanelStatus({stage: 'fetched'}, none, true, true), {
    kind: 'checkout',
  });

  assert.deepEqual(reviewPanelStatus({stage: 'failed'}, none, false, true), {
    kind: 'checkout-failed',
  });

  assert.deepEqual(reviewPanelStatus(ready, none, true, true), {
    kind: 'starting',
  });

  assert.deepEqual(reviewPanelStatus(ready, none, false, true), {kind: 'idle'});
  // A session saved before stages were kept is ready.
  assert.deepEqual(reviewPanelStatus({}, none, false, true), {kind: 'idle'});

  assert.deepEqual(
    reviewPanelStatus(
      ready,
      {
        agentReview: run('running', {activity: ['Read a.ts', 'Ran pnpm test']}),
        reviewError: null,
      },
      false,
      true,
    ),
    {kind: 'running', activity: 'Ran pnpm test'},
  );

  assert.deepEqual(
    reviewPanelStatus(
      ready,
      {agentReview: run('done'), reviewError: null},
      false,
      true,
    ),
    {kind: 'done'},
  );

  assert.deepEqual(
    reviewPanelStatus(
      ready,
      {
        agentReview: run('stopped', {error: 'Stopped by you.'}),
        reviewError: null,
      },
      false,
      true,
    ),
    {kind: 'stopped', reason: 'Stopped by you.'},
  );

  assert.deepEqual(
    reviewPanelStatus(
      ready,
      {agentReview: run('failed', {error: 'boom'}), reviewError: 'boom'},
      false,
      true,
    ),
    {kind: 'failed', reason: 'boom'},
  );

  // A review that couldn't start says why, even with an older review done.
  assert.deepEqual(
    reviewPanelStatus(
      ready,
      {agentReview: run('done'), reviewError: 'no model'},
      false,
      true,
    ),
    {kind: 'failed', reason: 'no model'},
  );
});

test('reviewPanelStatus: off when autoReview false and no run, even while starting', () => {
  const none = {agentReview: null, reviewError: null};
  assert.deepEqual(reviewPanelStatus({stage: 'ready'}, none, true, false), {
    kind: 'off',
  });

  assert.deepEqual(reviewPanelStatus({stage: 'ready'}, none, false, false), {
    kind: 'off',
  });

  // A session saved before stages were kept is ready.
  assert.deepEqual(reviewPanelStatus({}, none, true, false), {kind: 'off'});
});

test('reviewPanelStatus: stopped stays stopped when autoReview false', () => {
  const stopped = {
    agentReview: {status: 'stopped' as const, activity: [], error: 'Cut off.'},
    reviewError: null,
  };

  assert.deepEqual(reviewPanelStatus({stage: 'ready'}, stopped, false, false), {
    kind: 'stopped',
    reason: 'Cut off.',
  });

  const done = {
    agentReview: {status: 'done' as const, activity: []},
    reviewError: null,
  };

  assert.deepEqual(reviewPanelStatus({stage: 'ready'}, done, false, false), {
    kind: 'done',
  });
});

test('reviewPanelStatus: before checkout still checkout when off', () => {
  const none = {agentReview: null, reviewError: null};
  assert.deepEqual(reviewPanelStatus({stage: 'fetched'}, none, true, false), {
    kind: 'checkout',
  });

  assert.deepEqual(reviewPanelStatus({stage: 'failed'}, none, false, false), {
    kind: 'checkout-failed',
  });

  assert.deepEqual(reviewPanelStatus(null, none, true, false), {
    kind: 'fetching',
  });
});

test('guidelinesDirty false for equal text, true when either differs', () => {
  const saved = {all: 'Flag missing tests.', repo: 'Use n8n naming.'};
  assert.equal(guidelinesDirty({...saved}, saved), false);
  assert.equal(
    guidelinesDirty({all: '', repo: ''}, {all: '', repo: ''}),
    false,
  );

  assert.equal(guidelinesDirty({...saved, all: 'Other.'}, saved), true);
  assert.equal(guidelinesDirty({...saved, repo: ''}, saved), true);
  // Whitespace around the text changes nothing the reviewer reads, as the host compares it.
  assert.equal(
    guidelinesDirty(
      {all: ' Flag missing tests.\n', repo: 'Use n8n naming. '},
      saved,
    ),
    false,
  );
});

test('diagramOff: after checkout, never started and the switch off', () => {
  const done = {state: 'done' as const, sha: 'h1'};
  assert.equal(diagramOff({stage: 'ready'}, undefined, false), true);
  assert.equal(diagramOff({}, undefined, false), true);
  assert.equal(diagramOff({stage: 'ready'}, undefined, true), false);
  assert.equal(diagramOff({stage: 'ready'}, done, false), false);
  assert.equal(diagramOff({stage: 'fetched'}, undefined, false), false);
  assert.equal(diagramOff({stage: 'failed'}, undefined, false), false);
  assert.equal(diagramOff(null, undefined, false), false);
});

test('canResume: a switch off leaves its run out of Resume, as the host does', () => {
  const guide = {fingerprint: 'f', steps: []};
  const done = {state: 'done' as const, sha: 'h1'};
  const run = {
    reviewThreadId: 'r',
    fingerprint: 'f',
    paths: [],
    startedAt: 0,
    status: 'done' as const,
    activity: [],
  };

  const off = {review: false, diagram: false};
  // No review, no diagram, both off: Resume would start nothing.
  assert.equal(
    canResume({guide, agentReview: null, prSlots: {}}, 'h1', off),
    false,
  );

  assert.equal(
    canResume(
      {
        guide,
        agentReview: {...run, status: 'stopped'},
        prSlots: {diagram: done},
      },
      'h1',
      off,
    ),
    false,
  );

  // The guide isn't theirs.
  assert.equal(
    canResume({guide: null, agentReview: null, prSlots: {}}, 'h1', off),
    true,
  );

  // Each switch on its own.
  assert.equal(
    canResume({guide, agentReview: null, prSlots: {diagram: done}}, 'h1', {
      review: true,
      diagram: false,
    }),
    true,
  );

  assert.equal(
    canResume({guide, agentReview: run, prSlots: {}}, 'h1', {
      review: false,
      diagram: true,
    }),
    true,
  );
});

test('guidelinesBoxMode: start when off, rerun once a run ended, none otherwise', () => {
  assert.equal(guidelinesBoxMode({kind: 'off'}), 'start');
  assert.equal(guidelinesBoxMode({kind: 'done'}), 'rerun');
  assert.equal(guidelinesBoxMode({kind: 'stopped'}), 'rerun');
  assert.equal(guidelinesBoxMode({kind: 'failed', reason: 'x'}), 'rerun');

  for (const kind of [
    'fetching',
    'checkout',
    'checkout-failed',
    'starting',
    'running',
    'idle',
  ] as const)
    assert.equal(guidelinesBoxMode({kind} as never), null);
});

test('savedGuidelines: null until the settings and the project are known', () => {
  assert.equal(savedGuidelines(null, {reviewGuidelines: 'r'}), null);
  assert.equal(savedGuidelines({prReviewGuidelines: 'a'}, undefined), null);
  assert.deepEqual(savedGuidelines({prReviewGuidelines: 'a'}, {}), {
    all: 'a',
    repo: '',
  });

  assert.deepEqual(
    savedGuidelines({prReviewGuidelines: ''}, {reviewGuidelines: 'r'}),
    {all: '', repo: 'r'},
  );
});
