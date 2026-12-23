import assert from 'node:assert/strict';
import {execFileSync} from 'node:child_process';
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import {tmpdir} from 'node:os';
import {delimiter, join} from 'node:path';
import {test} from 'node:test';

import {PostPrReviewInput} from '@n8n-werk/protocol/host-api/inputs';

import {
  branchPr,
  failedAnswer,
  parsePr,
  postPullRequestReview,
  prMatchesCheckout,
} from '../src/git/branch-pr';

const pr = (fields: Record<string, unknown>): string =>
  JSON.stringify({
    number: 13,
    title: 'Right panel',
    url: 'https://github.com/o/r/pull/13',
    state: 'OPEN',
    isDraft: false,
    ...fields,
  });

test('reads GitHub decisions and gives failed checks priority over pending ones', () => {
  const pending = {status: 'IN_PROGRESS', conclusion: ''};
  const summary = (reviewDecision: string, ...statusCheckRollup: unknown[]) =>
    parsePr(pr({reviewDecision, statusCheckRollup}));

  assert.equal(summary('APPROVED')?.review, 'approved');
  assert.equal(summary('CHANGES_REQUESTED')?.review, 'changes');
  assert.equal(summary('REVIEW_REQUIRED')?.review, 'awaiting');
  assert.equal(summary('')?.review, undefined);
  assert.equal(parsePr(pr({reviewDecision: null}))?.review, undefined);
  assert.equal(summary('')?.checks, undefined);
  assert.equal(summary('', pending, {state: 'FAILURE'})?.checks, 'failure');
  assert.equal(summary('', {conclusion: 'TIMED_OUT'})?.checks, 'failure');
  assert.equal(summary('', pending, {state: 'SUCCESS'})?.checks, 'pending');
  assert.equal(summary('', {state: 'PENDING'})?.checks, 'pending');
  assert.equal(
    summary('', {conclusion: 'SKIPPED'}, {state: 'STALE'}, {state: 'SUCCESS'})
      ?.checks,
    'success',
  );

  assert.equal(
    parsePr(
      pr({
        state: 'MERGED',
        reviewDecision: 'APPROVED',
        statusCheckRollup: [{state: 'FAILURE'}],
      }),
    )?.review,
    undefined,
  );

  assert.equal(
    parsePr(
      pr({
        state: 'MERGED',
        reviewDecision: 'APPROVED',
        statusCheckRollup: [{state: 'FAILURE'}],
      }),
    )?.checks,
    undefined,
  );
});

test('deduplicates re-run checks by name and workflow, keeping the latest attempt', () => {
  const checksOf = (...statusCheckRollup: unknown[]) =>
    parsePr(pr({statusCheckRollup}))?.checks;

  // Older failed attempt followed by a newer passing re-run.
  assert.equal(
    checksOf(
      {
        name: 'test',
        workflowName: 'CI',
        status: 'COMPLETED',
        conclusion: 'FAILURE',
        startedAt: '2026-12-16T10:00:00Z',
        completedAt: '2026-12-16T10:05:00Z',
      },
      {
        name: 'test',
        workflowName: 'CI',
        status: 'COMPLETED',
        conclusion: 'SUCCESS',
        startedAt: '2026-12-16T10:10:00Z',
        completedAt: '2026-12-16T10:12:00Z',
      },
    ),
    'success',
  );

  // Same, even when the newer passing attempt appears first in the array.
  assert.equal(
    checksOf(
      {
        name: 'test',
        workflowName: 'CI',
        status: 'COMPLETED',
        conclusion: 'SUCCESS',
        startedAt: '2026-12-16T10:10:00Z',
        completedAt: '2026-12-16T10:12:00Z',
      },
      {
        name: 'test',
        workflowName: 'CI',
        status: 'COMPLETED',
        conclusion: 'FAILURE',
        startedAt: '2026-12-16T10:00:00Z',
        completedAt: '2026-12-16T10:05:00Z',
      },
    ),
    'success',
  );

  // In-progress re-run replaces an older failure with pending.
  assert.equal(
    checksOf(
      {
        name: 'test',
        workflowName: 'CI',
        status: 'COMPLETED',
        conclusion: 'FAILURE',
        startedAt: '2026-12-16T10:00:00Z',
        completedAt: '2026-12-16T10:05:00Z',
      },
      {
        name: 'test',
        workflowName: 'CI',
        status: 'IN_PROGRESS',
        conclusion: '',
        startedAt: '2026-12-16T10:10:00Z',
        completedAt: '0001-01-01T00:00:00Z',
      },
    ),
    'pending',
  );

  // Same check name in a different workflow is kept separate.
  assert.equal(
    checksOf(
      {
        name: 'test',
        workflowName: 'CI',
        status: 'COMPLETED',
        conclusion: 'FAILURE',
        startedAt: '2026-12-16T10:00:00Z',
      },
      {
        name: 'test',
        workflowName: 'Nightly',
        status: 'COMPLETED',
        conclusion: 'SUCCESS',
        startedAt: '2026-12-16T10:10:00Z',
      },
    ),
    'failure',
  );

  // Legacy StatusContext deduplicates by context.
  assert.equal(
    checksOf(
      {
        context: 'ci/build',
        state: 'FAILURE',
        startedAt: '2026-12-16T10:00:00Z',
      },
      {
        context: 'ci/build',
        state: 'SUCCESS',
        startedAt: '2026-12-16T10:10:00Z',
      },
    ),
    'success',
  );
});

test('reads the pull request gh reports, with draft, merged and closed told apart', () => {
  assert.deepEqual(parsePr(pr({})), {
    number: 13,
    title: 'Right panel',
    url: 'https://github.com/o/r/pull/13',
    state: 'open',
  });

  assert.equal(parsePr(pr({body: 'Fixes CET-12'}))?.body, 'Fixes CET-12');
  assert.equal('body' in parsePr(pr({body: ''}))!, false);
  assert.equal('body' in parsePr(pr({body: null}))!, false);
  assert.equal(parsePr(pr({isDraft: true}))?.state, 'draft');
  assert.equal(parsePr(pr({state: 'MERGED'}))?.state, 'merged');
  assert.equal(parsePr(pr({state: 'CLOSED', isDraft: true}))?.state, 'closed');

  const mergedAt = '2026-10-05T16:20:53Z';
  assert.deepEqual(
    parsePr(pr({state: 'MERGED', headRefOid: 'abc123', mergedAt})),
    {
      number: 13,
      title: 'Right panel',
      url: 'https://github.com/o/r/pull/13',
      state: 'merged',
      headSha: 'abc123',
      closedAt: Date.parse(mergedAt),
    },
  );
});

test('gives null for anything that is not a pull request with a web link', () => {
  assert.equal(parsePr(''), null);
  assert.equal(parsePr('no pull requests found'), null);
  assert.equal(parsePr(pr({url: 'javascript:alert(1)'})), null);
  assert.equal(parsePr(pr({number: '13'})), null);
});

test('prMatchesCheckout rejects stale merged/closed PRs on reused branches or after new commits', () => {
  const oct5 = Date.parse('2026-10-05T16:20:53Z');
  const dec3 = Date.parse('2026-12-03T10:00:00Z');
  const merged = {
    number: 126,
    title: 'Old tasks PR',
    url: 'https://github.com/o/r/pull/126',
    state: 'merged' as const,
    headSha: 'oldsha',
    closedAt: oct5,
  };

  // Reused branch name in a newer worktree (even if main hasn't moved).
  assert.equal(
    prMatchesCheckout(merged, {
      headSha: 'oldsha',
      headCommitAt: oct5 - 1000,
      worktreeCreatedAt: dec3,
    }),
    false,
  );

  // Reused branch name in a non-worktree checkout whose HEAD is newer than the old PR.
  assert.equal(
    prMatchesCheckout(merged, {
      headSha: 'newmain',
      headCommitAt: dec3,
    }),
    false,
  );

  // New commit added on the same worktree after the PR merged.
  assert.equal(
    prMatchesCheckout(merged, {
      headSha: 'followup',
      headCommitAt: oct5 + 60_000,
      worktreeCreatedAt: oct5 - 3_600_000,
    }),
    false,
  );

  // Squash-merged PR from this worktree, local HEAD still at PR tip.
  assert.equal(
    prMatchesCheckout(merged, {
      headSha: 'oldsha',
      headCommitAt: oct5 - 60_000,
      worktreeCreatedAt: oct5 - 3_600_000,
    }),
    true,
  );

  // PR merged after a GitHub UI suggestion commit (HEAD differs, but predates the merge).
  assert.equal(
    prMatchesCheckout(merged, {
      headSha: 'local-before-suggestion',
      headCommitAt: oct5 - 60_000,
      worktreeCreatedAt: oct5 - 3_600_000,
    }),
    true,
  );

  // Open and draft PRs always match.
  assert.equal(
    prMatchesCheckout({...merged, state: 'open'}, {worktreeCreatedAt: dec3}),
    true,
  );

  assert.equal(
    prMatchesCheckout({...merged, state: 'draft'}, {worktreeCreatedAt: dec3}),
    true,
  );
});

test('counts the latest run of each check by outcome and names the first failed ones', () => {
  const read = parsePr(
    pr({
      statusCheckRollup: [
        {name: 'unit', workflowName: 'ci', conclusion: 'FAILURE'},
        {name: 'lint', workflowName: 'ci', conclusion: 'SUCCESS'},
        {
          name: 'e2e',
          workflowName: 'ci',
          status: 'IN_PROGRESS',
          conclusion: '',
        },
        {name: 'docs', workflowName: 'ci', conclusion: 'SKIPPED'},
        {context: 'license', state: 'ERROR'},
        {context: 'a', state: 'FAILURE'},
        {context: 'b', state: 'FAILURE'},
      ],
    }),
  );

  assert.equal(read?.checks, 'failure');
  assert.deepEqual(read?.checkCounts, {
    failed: 4,
    pending: 1,
    passed: 1,
    skipped: 1,
  });

  assert.deepEqual(read?.failedChecks, ['unit', 'license', 'a']);
  assert.equal(
    parsePr(pr({statusCheckRollup: [{state: 'SUCCESS'}]}))?.failedChecks,
    undefined,
  );
});

test('a failed gh pr view means no PR only when gh says so; anything else could not be told', () => {
  assert.equal(
    failedAnswer('no pull requests found for branch "flo/x"\n'),
    null,
  );

  assert.equal(failedAnswer('error connecting to api.github.com\n'), undefined);
  assert.equal(
    failedAnswer('API rate limit exceeded for user ID 1.\n'),
    undefined,
  );
});

test('branchPr follows a retargeted pull request, and keeps it while GitHub cannot be asked', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'branch-pr-'));
  const path = process.env.PATH;

  const answer = (out: string, err = '') => {
    writeFileSync(join(dir, 'out'), out);
    writeFileSync(join(dir, 'err'), err);
  };

  writeFileSync(
    join(dir, 'gh'),
    `#!/bin/sh\ncat "${dir}/out"\ncat "${dir}/err" >&2\n[ ! -s "${dir}/err" ]\n`,
    {mode: 0o755},
  );

  process.env.PATH = `${dir}${delimiter}${path}`;
  t.after(() => {
    process.env.PATH = path;
    rmSync(dir, {recursive: true, force: true});
  });

  t.mock.timers.enable({apis: ['Date']});
  const base = async () => (await branchPr(dir, 'feature'))?.baseRefName;

  answer(pr({baseRefName: 'release'}));
  assert.equal(await base(), 'release');

  answer(pr({baseRefName: 'main'}));
  assert.equal(await base(), 'release', 'GitHub is asked once a minute');
  t.mock.timers.tick(60_001);
  assert.equal(await base(), 'main');

  answer('', 'error connecting to api.github.com');
  t.mock.timers.tick(60_001);
  assert.equal(await base(), 'main');

  answer('', 'no pull requests found for branch "feature"');
  t.mock.timers.tick(60_001);
  assert.equal(await base(), undefined);
});

const ghDir = realpathSync(mkdtempSync(join(tmpdir(), 'loop-pr-review-')));
const ghLog = join(ghDir, 'gh-calls.jsonl');

/**
 * A stand-in for `gh` on PATH: it writes down each call and what was piped to it, and answers as GitHub would for
 * `acme/app`, with the pull request's head at FAKE_GH_HEAD (none when it's empty, as if GitHub couldn't be asked) and
 * its changed files at FAKE_GH_FILES. GraphQL: the signed-in user is `me`, the PR's pending reviews are FAKE_GH_DRAFTS
 * (a JSON array), adding the thread numbered FAKE_GH_FAIL_THREAD or submitting with FAKE_GH_FAIL_SUBMIT set is refused,
 * and FAKE_GH_SILENT makes a mutation of that name go unanswered. FAKE_GH_POST_ERROR is the body of a 422 to a POST.
 */
writeFileSync(
  join(ghDir, 'gh.mjs'),
  `import {appendFileSync, readFileSync} from 'node:fs';
const args = process.argv.slice(2);
const stdin = readFileSync(0, 'utf8');
appendFileSync(${JSON.stringify(ghLog)}, JSON.stringify({args, stdin}) + '\\n');
const env = process.env;
const refuse = (body, message) => { process.stdout.write(JSON.stringify(body)); process.stderr.write('gh: ' + message + '\\n'); process.exit(1); };
if (args[1] === 'graphql') {
  const {query, variables} = JSON.parse(stdin);
  const name = (/^mutation[^{]*{\\s*\\w+: (\\w+)/.exec(query) ?? /^mutation[^{]*{\\s*(\\w+)/.exec(query))?.[1];
  if (name && env.FAKE_GH_SILENT === name) { process.stderr.write('context deadline exceeded\\n'); process.exit(1); }
  if (!name) process.stdout.write(JSON.stringify({data: {viewer: {login: 'me'}, repository: {pullRequest: {url: 'https://github.com/acme/app/pull/7', reviews: {nodes: JSON.parse(env.FAKE_GH_DRAFTS || '[]')}}}}}));
  else if (name === 'addPullRequestReviewThread') {
    const data = {}; const errors = [];
    for (const key of Object.keys(variables)) {
      if (key === 't' + env.FAKE_GH_FAIL_THREAD) { data[key] = null; errors.push({path: [key], message: 'Line could not be resolved'}); }
      else data[key] = {thread: {comments: {nodes: [{id: 'C_' + key}]}}};
    }
    if (errors.length) refuse({data, errors}, errors[0].message);
    process.stdout.write(JSON.stringify({data}));
  } else if (name === 'submitPullRequestReview') {
    if (env.FAKE_GH_FAIL_SUBMIT) refuse({data: {submitPullRequestReview: null}, errors: [{type: 'UNPROCESSABLE', message: 'Can not approve your own pull request'}]}, 'Can not approve your own pull request');
    process.stdout.write(JSON.stringify({data: {submitPullRequestReview: {pullRequestReview: {url: 'https://github.com/acme/app/pull/7#pullrequestreview-2'}}}}));
  } else {
    const data = {}; for (const key of Object.keys(variables)) data[key] = {clientMutationId: null};
    process.stdout.write(JSON.stringify({data: name === 'deletePullRequestReview' ? {deletePullRequestReview: {clientMutationId: null}} : data}));
  }
}
else if (args[0] === 'repo') process.stdout.write('acme/app\\n');
else if (args.includes('POST') && env.FAKE_GH_POST_ERROR) refuse(JSON.parse(env.FAKE_GH_POST_ERROR), 'Unprocessable Entity (HTTP 422)');
else if (args.includes('POST')) process.stdout.write('{"html_url":"https://github.com/acme/app/pull/7#pullrequestreview-1"}');
else if (args.some(a => a.includes('/files'))) { if (process.env.FAKE_GH_FILES) process.stdout.write(process.env.FAKE_GH_FILES + '\\n'); else { process.stderr.write('HTTP 502\\n'); process.exit(1); } }
else if (process.env.FAKE_GH_HEAD) process.stdout.write(process.env.FAKE_GH_HEAD + '\\n');
else { process.stderr.write('HTTP 502\\n'); process.exit(1); }
`,
);

writeFileSync(
  join(ghDir, 'gh'),
  `#!/bin/sh\nexec "${process.execPath}" "${join(ghDir, 'gh.mjs')}" "$@"\n`,
);

chmodSync(join(ghDir, 'gh'), 0o755);
process.env.PATH = `${ghDir}${delimiter}${process.env.PATH}`;

/** The `gh` calls made since the last read, and clears them. */
function ghCalls(): {args: string[]; stdin: string}[] {
  if (!existsSync(ghLog)) return [];
  const lines = readFileSync(ghLog, 'utf8').trim().split('\n');
  rmSync(ghLog);

  return lines.map(l => JSON.parse(l) as {args: string[]; stdin: string});
}

const posts = (calls: {args: string[]; stdin: string}[]) =>
  calls.filter(c => c.args.includes('POST'));

/** The GraphQL mutations among `calls`, by the first field each runs, with their variables. */
const mutations = (calls: {args: string[]; stdin: string}[]) =>
  calls
    .filter(c => c.args[1] === 'graphql')
    .map(
      c =>
        JSON.parse(c.stdin) as {
          query: string;
          variables: Record<string, unknown>;
        },
    )
    .filter(m => m.query.startsWith('mutation'))
    .map(m => ({
      name: /^mutation[^{]*{\s*(?:\w+: )?(\w+)/.exec(m.query)?.[1],
      variables: m.variables,
    }));

const reviewed = 'a'.repeat(40);

// PR #7 changes lines 2-4 of src/a.ts, in one hunk of lines 1-5 on both sides.
const prFiles = JSON.stringify([
  'src/a.ts',
  '@@ -1,5 +1,5 @@\n a\n-b\n-c\n-d\n+B\n+C\n+D\n e',
]);

process.env.FAKE_GH_FILES = prFiles;

const review = (over: Partial<PostPrReviewInput> = {}): PostPrReviewInput => ({
  prNumber: 7,
  headSha: reviewed,
  event: 'COMMENT',
  body: 'Looks good',
  comments: [{path: 'src/a.ts', line: 3, side: 'RIGHT', body: 'nit'}],
  ...over,
});

test('posts a review against the commit it was written for when the PR has not moved', async () => {
  process.env.FAKE_GH_HEAD = reviewed;
  const res = await postPullRequestReview(ghDir, review());
  const [post, ...more] = posts(ghCalls());

  assert.equal(more.length, 0);
  assert.ok(post);
  assert.ok(post.args.includes('repos/acme/app/pulls/7/reviews'));
  assert.deepEqual(JSON.parse(post.stdin), {
    commit_id: reviewed,
    event: 'COMMENT',
    body: 'Looks good',
    comments: [{path: 'src/a.ts', line: 3, side: 'RIGHT', body: 'nit'}],
  });

  assert.equal(
    res.url,
    'https://github.com/acme/app/pull/7#pullrequestreview-1',
  );
});

const git = (cwd: string, ...args: string[]) =>
  execFileSync('git', ['-c', 'commit.gpgsign=false', ...args], {
    cwd,
    encoding: 'utf8',
  }).trim();

/** A new commit in `cwd`, by its SHA. */
const commit = (cwd: string, text: string) => {
  writeFileSync(join(cwd, 'a.txt'), `${text}\n`);
  git(cwd, 'commit', '-qam', text);

  return git(cwd, 'rev-parse', 'HEAD');
};

/**
 * A checkout whose last commit is PR #7's head on its bare `origin` (as GitHub keeps it, at refs/pull/7/head), and
 * `pushElsewhere`, which adds a commit to the PR from another clone, so this checkout doesn't have it.
 */
function prCheckout() {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), 'loop-pr-heads-')));
  const origin = join(dir, 'origin.git');
  const app = join(dir, 'app');
  const other = join(dir, 'other');
  git(dir, 'init', '-q', '--bare', origin);

  for (const repo of [app, other]) {
    mkdirSync(repo);
    git(repo, 'init', '-q');
    git(repo, 'config', 'user.email', 't@t');
    git(repo, 'config', 'user.name', 't');
    git(repo, 'remote', 'add', 'origin', origin);
  }

  writeFileSync(join(app, 'a.txt'), 'base\n');
  git(app, 'add', '.');
  git(app, 'commit', '-qm', 'base');
  const pushed = commit(app, 'pushed');
  git(app, 'push', '-q', 'origin', 'HEAD:refs/pull/7/head');

  const pushElsewhere = (text: string) => {
    git(other, 'fetch', '-q', 'origin', 'refs/pull/7/head');
    git(other, 'checkout', '-q', 'FETCH_HEAD');
    const sha = commit(other, text);
    git(other, 'push', '-q', '-f', 'origin', 'HEAD:refs/pull/7/head');

    return sha;
  };

  return {app, pushed, pushElsewhere};
}

/** Posts `reviewedHead`'s review while GitHub says the PR is at `liveHead`; what it refused with, having posted nothing. */
async function refusal(root: string, reviewedHead: string, liveHead: string) {
  process.env.FAKE_GH_HEAD = liveHead;
  const err = await postPullRequestReview(
    root,
    review({event: 'APPROVE', headSha: reviewedHead}),
  ).then(
    () => assert.fail('posted'),
    (e: unknown) => e as Error,
  );

  const calls = ghCalls();
  assert.ok(calls.some(c => c.args.includes('repos/acme/app/pulls/7')));
  assert.equal(posts(calls).length, 0);

  return err.message;
}

test('commits made here but not pushed are named as such, not as the PR moving', async () => {
  const {app, pushed} = prCheckout();
  commit(app, 'local one');
  const reviewedHead = commit(app, 'local two');

  assert.equal(
    await refusal(app, reviewedHead, pushed),
    "Your checkout has 2 commits that aren't on the PR yet. Push them, then post.",
  );

  git(app, 'reset', '-q', '--hard', 'HEAD~1');
  assert.equal(
    await refusal(app, git(app, 'rev-parse', 'HEAD'), pushed),
    "Your checkout has 1 commit that isn't on the PR yet. Push it, then post.",
  );
});

test('refuses to post, approval included, when the PR moved on past the reviewed commit', async () => {
  const {app, pushed, pushElsewhere} = prCheckout();
  const fetchHead = join(app, '.git', 'FETCH_HEAD');
  writeFileSync(fetchHead, `${pushed}\t\tbranch 'main' of origin\n`);
  const live = pushElsewhere('pushed by someone else');

  assert.equal(
    await refusal(app, pushed, live),
    `This PR moved since the review: reviewed ${pushed.slice(0, 7)}, now ${live.slice(0, 7)}. ` +
      'Nothing was posted; update the checkout and review the new commits first.',
  );

  // Told apart by fetching the PR's head without clobbering the user's FETCH_HEAD.
  assert.equal(git(app, 'cat-file', '-t', live), 'commit');
  assert.equal(
    readFileSync(fetchHead, 'utf8'),
    `${pushed}\t\tbranch 'main' of origin\n`,
  );
});

test('says both changed when the checkout and the PR each have commits the other lacks', async () => {
  const {app, pushElsewhere} = prCheckout();
  const live = pushElsewhere('theirs');
  const reviewedHead = commit(app, 'mine');

  assert.match(
    await refusal(app, reviewedHead, live),
    /^Your checkout and the PR have both changed: .*pull and push so they match before posting\.$/,
  );
});

test("falls back to a plain refusal when the PR's head can't be found to compare", async () => {
  const {app, pushed} = prCheckout();

  assert.match(
    await refusal(app, pushed, 'b'.repeat(40)),
    /^The PR is at bbbbbbb, not the reviewed [0-9a-f]{7}, and the two couldn't be compared here\. Nothing was posted/,
  );

  assert.match(
    await refusal(ghDir, reviewed, 'b'.repeat(40)),
    /couldn't be compared here/,
  );
});

test('a comment over several lines goes to GitHub with where it starts, on its own side', async () => {
  process.env.FAKE_GH_HEAD = reviewed;
  const span = {path: 'src/a.ts', startLine: 2, line: 4, side: 'LEFT' as const};
  await postPullRequestReview(
    ghDir,
    review({comments: [{...span, body: 'x'}]}),
  );

  const [post] = posts(ghCalls());

  assert.deepEqual(JSON.parse(post?.stdin ?? '{}').comments, [
    {
      path: 'src/a.ts',
      start_line: 2,
      start_side: 'LEFT',
      line: 4,
      side: 'LEFT',
      body: 'x',
    },
  ]);

  const parses = (startLine: number) =>
    PostPrReviewInput.safeParse(
      review({comments: [{...span, startLine, body: 'x'}]}),
    ).success;

  assert.equal(parses(2), true);
  assert.equal(parses(4), false);
  assert.equal(parses(5), false);
});

test('refuses to post comments on lines outside the PR diff, naming them', async () => {
  process.env.FAKE_GH_HEAD = reviewed;
  const at = (path: string, line: number, startLine?: number) => ({
    path,
    line,
    ...(startLine && {startLine}),
    side: 'LEFT' as const,
    body: 'x',
  });

  await assert.rejects(
    postPullRequestReview(
      ghDir,
      review({
        comments: [
          at('src/a.ts', 5, 1),
          at('src/a.ts', 6, 4),
          at('src/b.ts', 1),
        ],
      }),
    ),
    {
      message:
        "src/a.ts:4-6, src/b.ts:1 aren't in PR #7's diff, so GitHub can't take those comments. Nothing was posted.",
    },
  );

  assert.equal(posts(ghCalls()).length, 0);
});

test("refuses to post when the PR's current head can't be read or is malformed", async () => {
  for (const bad of ['', 'null']) {
    process.env.FAKE_GH_HEAD = bad;

    await assert.rejects(postPullRequestReview(ghDir, review()), {
      message: /current head.*nothing was posted/,
    });

    assert.equal(posts(ghCalls()).length, 0);
  }
});

test("refuses to post when the PR's changed files can't be read", async () => {
  process.env.FAKE_GH_HEAD = reviewed;
  const saved = process.env.FAKE_GH_FILES;
  process.env.FAKE_GH_FILES = '';

  try {
    await assert.rejects(postPullRequestReview(ghDir, review()), {
      message: /changed files.*nothing was posted/,
    });

    assert.equal(posts(ghCalls()).length, 0);
  } finally {
    process.env.FAKE_GH_FILES = saved;
  }
});

test('allows comments on a large PR file whose patch GitHub omitted, but refuses empty/binary files', async () => {
  process.env.FAKE_GH_HEAD = reviewed;
  const saved = process.env.FAKE_GH_FILES;
  process.env.FAKE_GH_FILES = [
    JSON.stringify(['src/huge.ts', null, 500]),
    JSON.stringify(['assets/logo.png', null, 0]),
  ].join('\n');

  try {
    await postPullRequestReview(
      ghDir,
      review({
        comments: [{path: 'src/huge.ts', line: 42, side: 'RIGHT', body: 'ok'}],
      }),
    );

    assert.equal(posts(ghCalls()).length, 1);

    await assert.rejects(
      postPullRequestReview(
        ghDir,
        review({
          comments: [
            {path: 'assets/logo.png', line: 1, side: 'RIGHT', body: 'no'},
          ],
        }),
      ),
      {message: /assets\/logo\.png:1 isn't in PR #7's diff/},
    );

    assert.equal(posts(ghCalls()).length, 0);
  } finally {
    process.env.FAKE_GH_FILES = saved;
  }
});

test('a review without the full commit it was written for is rejected', () => {
  const {headSha: _, ...noHead} = review();

  assert.equal(PostPrReviewInput.safeParse(noHead).success, false);
  assert.equal(
    PostPrReviewInput.safeParse(review({headSha: 'aaaaaaa'})).success,
    false,
  );

  assert.equal(PostPrReviewInput.safeParse(review()).success, true);
});

const draftAt = (commit: string, over: Record<string, unknown> = {}) => ({
  id: 'PRR_draft',
  url: 'https://github.com/acme/app/pull/7#pullrequestreview-9',
  author: {login: 'me'},
  commit: {oid: commit},
  comments: {totalCount: 2},
  ...over,
});

/** Runs `body` with the fake `gh`'s settings in `env`, then puts them back. */
async function withGh<T>(
  env: Record<string, string>,
  body: () => Promise<T>,
): Promise<T> {
  const saved = Object.fromEntries(
    Object.keys(env).map(key => [key, process.env[key]]),
  );

  Object.assign(process.env, env);
  process.env.FAKE_GH_HEAD = reviewed;
  ghCalls();

  try {
    return await body();
  } finally {
    for (const [key, value] of Object.entries(saved)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  }
}

test("reports the user's own draft review on the PR instead of sending a post GitHub would refuse", async () => {
  const someoneElse = draftAt(reviewed, {
    id: 'PRR_theirs',
    author: {login: 'them'},
  });

  const res = await withGh(
    {FAKE_GH_DRAFTS: JSON.stringify([someoneElse, draftAt(reviewed)])},
    () => postPullRequestReview(ghDir, review()),
  );

  assert.deepEqual(res, {
    draft: {
      id: 'PRR_draft',
      comments: 2,
      url: 'https://github.com/acme/app/pull/7#pullrequestreview-9',
      commit: reviewed,
    },
  });

  const calls = ghCalls();
  assert.equal(posts(calls).length, 0);
  assert.deepEqual(mutations(calls), []);
});

test("another user's pending review doesn't hold up posting", async () => {
  const res = await withGh(
    {
      FAKE_GH_DRAFTS: JSON.stringify([
        draftAt(reviewed, {author: {login: 'them'}}),
      ]),
    },
    () => postPullRequestReview(ghDir, review()),
  );

  assert.equal(
    res.url,
    'https://github.com/acme/app/pull/7#pullrequestreview-1',
  );

  assert.equal(posts(ghCalls()).length, 1);
});

test('a choice made for one draft is never applied to another', async () => {
  const res = await withGh(
    {FAKE_GH_DRAFTS: JSON.stringify([draftAt(reviewed, {id: 'PRR_newer'})])},
    () =>
      postPullRequestReview(
        ghDir,
        review({pendingReview: {id: 'PRR_draft', action: 'discard'}}),
      ),
  );

  assert.equal(res.draft?.id, 'PRR_newer');
  const calls = ghCalls();
  assert.equal(posts(calls).length, 0);
  assert.deepEqual(mutations(calls), []);
});

test("posting together adds the comments to the user's draft and submits it with the verdict and summary", async () => {
  const res = await withGh(
    {FAKE_GH_DRAFTS: JSON.stringify([draftAt(reviewed)])},
    () =>
      postPullRequestReview(
        ghDir,
        review({
          event: 'REQUEST_CHANGES',
          comments: [
            {path: 'src/a.ts', line: 3, side: 'RIGHT', body: 'nit'},
            {path: 'src/a.ts', startLine: 2, line: 4, side: 'LEFT', body: 'x'},
          ],
          pendingReview: {id: 'PRR_draft', action: 'merge'},
        }),
      ),
  );

  assert.equal(
    res.url,
    'https://github.com/acme/app/pull/7#pullrequestreview-2',
  );

  const calls = ghCalls();
  assert.equal(posts(calls).length, 0);
  assert.deepEqual(mutations(calls), [
    {
      name: 'addPullRequestReviewThread',
      variables: {
        t0: {
          pullRequestReviewId: 'PRR_draft',
          path: 'src/a.ts',
          body: 'nit',
          line: 3,
          side: 'RIGHT',
        },
        t1: {
          pullRequestReviewId: 'PRR_draft',
          path: 'src/a.ts',
          body: 'x',
          line: 4,
          side: 'LEFT',
          startLine: 2,
          startSide: 'LEFT',
        },
      },
    },
    {
      name: 'submitPullRequestReview',
      variables: {
        input: {
          pullRequestReviewId: 'PRR_draft',
          event: 'REQUEST_CHANGES',
          body: 'Looks good',
        },
      },
    },
  ]);
});

test('posting together keeps the head checks: a moved PR or a draft on an older commit gets nothing added', async () => {
  const {app, pushed, pushElsewhere} = prCheckout();
  const live = pushElsewhere('theirs');

  await withGh({FAKE_GH_DRAFTS: JSON.stringify([draftAt(live)])}, async () => {
    process.env.FAKE_GH_HEAD = live;
    await assert.rejects(
      postPullRequestReview(
        app,
        review({
          headSha: pushed,
          pendingReview: {id: 'PRR_draft', action: 'merge'},
        }),
      ),
      {message: /^This PR moved since the review/},
    );
  });

  assert.deepEqual(mutations(ghCalls()), []);

  const older = 'c'.repeat(40);
  await withGh({FAKE_GH_DRAFTS: JSON.stringify([draftAt(older)])}, () =>
    assert.rejects(
      postPullRequestReview(
        ghDir,
        review({pendingReview: {id: 'PRR_draft', action: 'merge'}}),
      ),
      {
        message:
          "Your draft review on GitHub was started on ccccccc, not the PR's head aaaaaaa, so these comments can't be " +
          'added to it. Nothing was posted; finish the draft on GitHub, or discard it and post.',
      },
    ),
  );

  const calls = ghCalls();
  assert.equal(posts(calls).length, 0);
  assert.deepEqual(mutations(calls), []);
});

test("when GitHub refuses one of the comments, the ones added are taken back out of the user's draft", async () => {
  await withGh(
    {
      FAKE_GH_DRAFTS: JSON.stringify([draftAt(reviewed)]),
      FAKE_GH_FAIL_THREAD: '1',
    },
    () =>
      assert.rejects(
        postPullRequestReview(
          ghDir,
          review({
            comments: [
              {path: 'src/a.ts', line: 3, side: 'RIGHT', body: 'a'},
              {path: 'src/a.ts', line: 4, side: 'RIGHT', body: 'b'},
            ],
            pendingReview: {id: 'PRR_draft', action: 'merge'},
          }),
        ),
        {
          message:
            'Could not add the comments to your draft review on GitHub: Line could not be resolved. Nothing was ' +
            'posted, and your draft review is as it was.',
        },
      ),
  );

  const done = mutations(ghCalls());
  assert.deepEqual(
    done.map(m => m.name),
    ['addPullRequestReviewThread', 'deletePullRequestReviewComment'],
  );

  assert.deepEqual(done[1]?.variables, {d0: 'C_t0'});
});

test('when the draft is refused on submit, the comments added are taken back and GitHub says why', async () => {
  await withGh(
    {
      FAKE_GH_DRAFTS: JSON.stringify([draftAt(reviewed)]),
      FAKE_GH_FAIL_SUBMIT: '1',
    },
    () =>
      assert.rejects(
        postPullRequestReview(
          ghDir,
          review({
            event: 'APPROVE',
            pendingReview: {id: 'PRR_draft', action: 'merge'},
          }),
        ),
        {
          message:
            'Could not submit your draft review on GitHub: Can not approve your own pull request. Nothing was ' +
            'posted, and your draft review is as it was.',
        },
      ),
  );

  assert.deepEqual(
    mutations(ghCalls()).map(m => m.name),
    [
      'addPullRequestReviewThread',
      'submitPullRequestReview',
      'deletePullRequestReviewComment',
    ],
  );
});

test("a submit GitHub never answered isn't undone, since it may have gone through", async () => {
  await withGh(
    {
      FAKE_GH_DRAFTS: JSON.stringify([draftAt(reviewed)]),
      FAKE_GH_SILENT: 'submitPullRequestReview',
    },
    () =>
      assert.rejects(
        postPullRequestReview(
          ghDir,
          review({pendingReview: {id: 'PRR_draft', action: 'merge'}}),
        ),
        {
          message:
            /GitHub didn't answer, so check PR #7 on GitHub before posting again\.$/,
        },
      ),
  );

  assert.deepEqual(
    mutations(ghCalls()).map(m => m.name),
    ['addPullRequestReviewThread', 'submitPullRequestReview'],
  );
});

test("discarding deletes the user's draft, then posts the review as usual", async () => {
  const res = await withGh(
    {FAKE_GH_DRAFTS: JSON.stringify([draftAt(reviewed)])},
    () =>
      postPullRequestReview(
        ghDir,
        review({pendingReview: {id: 'PRR_draft', action: 'discard'}}),
      ),
  );

  assert.equal(
    res.url,
    'https://github.com/acme/app/pull/7#pullrequestreview-1',
  );

  const calls = ghCalls();
  assert.deepEqual(mutations(calls), [
    {name: 'deletePullRequestReview', variables: {id: 'PRR_draft'}},
  ]);

  const [post] = posts(calls);
  assert.equal(JSON.parse(post?.stdin ?? '{}').commit_id, reviewed);
  // Deleted before posting, as GitHub would refuse the post while it's there.
  assert.ok(
    calls.findIndex(
      c =>
        c.args[1] === 'graphql' && c.stdin.includes('deletePullRequestReview('),
    ) < calls.findIndex(c => c.args.includes('POST')),
  );
});

test('a choice made for a draft that has since gone posts the review as usual', async () => {
  const res = await withGh({FAKE_GH_DRAFTS: '[]'}, () =>
    postPullRequestReview(
      ghDir,
      review({pendingReview: {id: 'PRR_draft', action: 'merge'}}),
    ),
  );

  assert.equal(
    res.url,
    'https://github.com/acme/app/pull/7#pullrequestreview-1',
  );

  const calls = ghCalls();
  assert.equal(posts(calls).length, 1);
  assert.deepEqual(mutations(calls), []);
});

test("GitHub's own reasons are shown when it refuses a review, not just the status", async () => {
  const body = {
    message: 'Unprocessable Entity',
    errors: [
      'User can only have one pending review per pull request',
      {
        resource: 'PullRequestReviewComment',
        code: 'custom',
        field: 'line',
        message: 'Line must be part of the diff',
      },
      {resource: 'PullRequestReview', field: 'event', code: 'invalid'},
    ],
    status: '422',
  };

  await withGh({FAKE_GH_POST_ERROR: JSON.stringify(body)}, () =>
    assert.rejects(postPullRequestReview(ghDir, review()), {
      message:
        'Could not post review to GitHub: User can only have one pending review per pull request; Line must be part ' +
        'of the diff; PullRequestReview event invalid (HTTP 422)',
    }),
  );

  await withGh(
    {
      FAKE_GH_DRAFTS: JSON.stringify([draftAt(reviewed)]),
      FAKE_GH_POST_ERROR: JSON.stringify({message: 'Validation Failed'}),
    },
    () =>
      assert.rejects(
        postPullRequestReview(
          ghDir,
          review({pendingReview: {id: 'PRR_draft', action: 'discard'}}),
        ),
        {
          message:
            "Your draft review on GitHub was discarded, but this review couldn't be posted: Validation Failed (HTTP 422)",
        },
      ),
  );
});

test('a draft review choice is only taken in its known shapes', () => {
  const parses = (pendingReview: unknown) =>
    PostPrReviewInput.safeParse({...review(), pendingReview}).success;

  assert.equal(parses({id: 'PRR_draft', action: 'merge'}), true);
  assert.equal(parses({id: 'PRR_draft', action: 'discard'}), true);
  assert.equal(parses({id: 'PRR_draft', action: 'delete'}), false);
  assert.equal(parses({id: '', action: 'merge'}), false);
});
