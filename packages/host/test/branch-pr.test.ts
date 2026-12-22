import assert from 'node:assert/strict';
import {mkdtempSync, rmSync, writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {delimiter, join} from 'node:path';
import {test} from 'node:test';

import {
  branchPr,
  failedAnswer,
  parsePr,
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
