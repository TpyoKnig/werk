import assert from 'node:assert/strict';
import {execFileSync} from 'node:child_process';
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  realpathSync,
  rmSync,
  utimesSync,
  writeFileSync,
} from 'node:fs';
import {tmpdir} from 'node:os';
import path from 'node:path';
import {test} from 'node:test';

import type {AppContext} from '../src/app-context.ts';
import {
  harnessGitConfig,
  REVIEW_LOCAL_GIT,
  setReviewCheckouts,
} from '../src/git/git-host.ts';
import {GitLocks} from '../src/git/git-locks.ts';
import {localRepos} from '../src/git/git.ts';
import {LocalThreadGit} from '../src/git/thread-git/local.ts';
import {
  checkoutReviewBranch,
  checkoutReviewWorktree,
  createReviewWorktree,
  existingSources,
  fetchPrHead,
  isHiddenThread,
  isReviewBranch,
  removeReviewWorktree,
  reviewBranch,
  reviewCheckoutPaths,
  updateReviewWorktree,
} from '../src/pr-review/review-worktree.ts';
import type {StoredWorktree} from '../src/sources.ts';

const sh = (cwd: string, ...args: string[]) =>
  execFileSync('git', args, {cwd, encoding: 'utf8'}).trim();

/** A bare origin whose `refs/pull/N/head` is a commit off `main`, and a clone of it that has `main` too. */
function repoWithPr(n: number, opts: {ignoredFile?: string} = {}) {
  const base = realpathSync(mkdtempSync(path.join(tmpdir(), 'loop-review-')));
  const origin = path.join(base, 'origin.git');
  const seed = path.join(base, 'seed');
  const clone = path.join(base, 'clone');
  execFileSync('git', ['init', '-q', '--bare', '-b', 'main', origin]);
  execFileSync('git', ['init', '-q', '-b', 'main', seed]);
  sh(seed, 'config', 'user.email', 't@t');
  sh(seed, 'config', 'user.name', 't');
  writeFileSync(path.join(seed, 'a.txt'), 'one\n');
  writeFileSync(path.join(seed, '.gitignore'), '.env\n');
  sh(seed, 'add', '.');
  sh(seed, 'commit', '-qm', 'init');
  sh(seed, 'remote', 'add', 'origin', origin);
  sh(seed, 'push', '-q', 'origin', 'main');
  const mainSha = sh(seed, 'rev-parse', 'HEAD');
  sh(seed, 'checkout', '-q', '-b', 'topic');
  writeFileSync(path.join(seed, 'b.txt'), 'two\n');
  sh(seed, 'add', '.');
  sh(seed, 'commit', '-qm', 'pr');
  const prSha = sh(seed, 'rev-parse', 'HEAD');
  sh(seed, 'push', '-q', 'origin', `topic:refs/pull/${n}/head`);
  execFileSync('git', ['clone', '-q', origin, clone]);
  sh(clone, 'config', 'user.email', 't@t');
  sh(clone, 'config', 'user.name', 't');
  if (opts.ignoredFile)
    writeFileSync(path.join(clone, opts.ignoredFile), 'secret\n');

  return {base, clone, prSha, mainSha};
}

const revParse = (cwd: string, ref: string) => sh(cwd, 'rev-parse', ref);

test('reviewBranch names the branch the PR head is fetched to', () => {
  assert.equal(reviewBranch(3), 'werk-review/pr-3');
});

test('isReviewBranch picks out the branches PR Review mode owns, and no others', () => {
  assert.ok(isReviewBranch(reviewBranch(3)));
  assert.ok(isReviewBranch('werk-review/pr-152'));
  // git's short name once the remote-tracking ref an update fetches to exists too.
  assert.ok(isReviewBranch('heads/werk-review/pr-3'));
  assert.equal(isReviewBranch('main'), false);
  assert.equal(isReviewBranch('feat/werk-review/pr-3'), false);
  assert.equal(isReviewBranch('werk-review'), false);
  assert.equal(isReviewBranch('origin/werk-review/pr-3'), false);
});

test('fetchPrHead puts the PR head on werk-review/pr-N without touching a same-named local branch', async () => {
  const {clone, prSha, mainSha} = await repoWithPr(3);
  await fetchPrHead(clone, 3, 'main', localRepos);
  assert.equal(revParse(clone, 'werk-review/pr-3'), prSha);
  assert.equal(revParse(clone, 'main'), mainSha);
});

test('fetchPrHead can put the head on a remote-tracking ref for an update', async () => {
  const {clone, prSha} = await repoWithPr(3);
  await fetchPrHead(clone, 3, 'main', localRepos, 'remote');
  assert.equal(revParse(clone, 'refs/remotes/werk-review/pr-3'), prSha);
  assert.equal(sh(clone, 'branch', '--list', 'werk-review/pr-3'), '');
});

test('the review worktree is on the PR head and gets no copied ignored files', async () => {
  const {base, clone, prSha} = await repoWithPr(3, {ignoredFile: '.env'});
  const {
    repos: [repo],
  } = await checkoutReviewBranch(
    [clone],
    path.join(base, 'wt'),
    3,
    localRepos,
    'main',
  );

  assert.ok(repo);
  assert.equal(repo.branch, 'werk-review/pr-3');
  assert.equal(revParse(repo.path, 'HEAD'), prSha);
  assert.equal(existsSync(path.join(repo.path, '.env')), false);
});

test('isHiddenThread hides reviewer and PR review threads only', () => {
  assert.ok(isHiddenThread({reviewOf: 't'}));
  assert.ok(isHiddenThread({prReview: {prNumber: 1}}));
  assert.equal(isHiddenThread({}), false);
});

/** Just enough of the app for making and removing review worktrees with real git on this computer. */
function worktreeContext(clone: string, dataDir: string) {
  const project = {
    id: 'p1',
    name: 'p',
    sources: [{kind: 'folder', path: clone}],
    worktrees: [] as StoredWorktree[],
    createdAt: 0,
  };

  const ctx = {
    env: {dataDir},
    settings: {worktreeCopy: []},
    gitLocks: new GitLocks(),
    store: {
      project: (id: string) => (id === 'p1' ? project : undefined),
      get projects() {
        return [project];
      },
      addWorktree: (_: string, w: StoredWorktree) => {
        project.worktrees.push(w);
      },
      removeWorktree: (_: string, id: string) => {
        project.worktrees = project.worktrees.filter(w => w.id !== id);
      },
    },
  };

  return {project, ctx: ctx as unknown as AppContext};
}

const PR = (n: number) => ({
  number: n,
  title: 't',
  author: 'a',
  url: '',
  headRefName: 'topic',
  baseRefName: 'main',
  headSha: '',
  body: '',
  isFork: false,
});

const refExists = (cwd: string, ref: string) => {
  try {
    sh(cwd, 'rev-parse', '--verify', '--quiet', ref);

    return true;
  } catch {
    return false;
  }
};

test('removing a review worktree deletes its folder, its branch and the ref an update fetched to', async () => {
  const {base, clone, prSha} = repoWithPr(3);
  const {project, ctx} = worktreeContext(clone, path.join(base, 'data'));
  const {worktree: w} = await createReviewWorktree(
    ctx,
    'p1',
    3,
    Promise.resolve(PR(3)),
  );

  const dir = w.repos[0]!.path;
  assert.equal(revParse(dir, 'HEAD'), prSha);

  await updateReviewWorktree(ctx, 'p1', w.id, PR(3));
  assert.ok(refExists(clone, 'refs/remotes/werk-review/pr-3'));

  await removeReviewWorktree(ctx, 'p1', w.id);
  assert.equal(existsSync(dir), false);
  assert.equal(refExists(clone, 'refs/heads/werk-review/pr-3'), false);
  assert.equal(refExists(clone, 'refs/remotes/werk-review/pr-3'), false);
  assert.deepEqual(project.worktrees, []);
  assert.deepEqual(readdirSync(path.join(base, 'data', 'worktrees', 'p1')), []);
});

test('updating a review worktree moves it to the PR head after a force-push', async () => {
  const {base, clone} = repoWithPr(3);
  const {ctx} = worktreeContext(clone, path.join(base, 'data'));
  const {worktree: w} = await createReviewWorktree(
    ctx,
    'p1',
    3,
    Promise.resolve(PR(3)),
  );

  const dir = w.repos[0]!.path;
  // A new head for the PR on origin, not descending from the old one.
  const seed = path.join(base, 'seed');
  sh(seed, 'checkout', '-q', 'main');
  sh(seed, 'checkout', '-q', '-b', 'topic2');
  writeFileSync(path.join(seed, 'c.txt'), 'three\n');
  sh(seed, 'add', '.');
  sh(seed, 'commit', '-qm', 'rewritten');
  const newSha = sh(seed, 'rev-parse', 'HEAD');
  sh(seed, 'push', '-qf', 'origin', 'topic2:refs/pull/3/head');

  await updateReviewWorktree(ctx, 'p1', w.id, PR(3));
  assert.equal(revParse(dir, 'HEAD'), newSha);
  assert.equal(revParse(clone, 'refs/heads/werk-review/pr-3'), newSha);
});

test('a review worktree the store refuses leaves no folder or branch behind', async () => {
  const {base, clone} = repoWithPr(3);
  const {project, ctx} = worktreeContext(clone, path.join(base, 'data'));

  (ctx.store as {addWorktree: unknown}).addWorktree = () => {
    throw new Error('disk full');
  };

  await assert.rejects(
    createReviewWorktree(ctx, 'p1', 3, Promise.resolve(PR(3))),
    /disk full/,
  );

  assert.equal(refExists(clone, 'refs/heads/werk-review/pr-3'), false);
  assert.deepEqual(project.worktrees, []);
  assert.equal(sh(clone, 'worktree', 'list').split('\n').length, 1);
  const wtDir = path.join(base, 'data', 'worktrees', 'p1');
  assert.ok(!existsSync(wtDir) || readdirSync(wtDir).length === 0);
});

test('the base GitHub gives is fetched, whether or not the listed one guessed it', async () => {
  const {base, clone, prSha} = repoWithPr(3);
  const seed = path.join(base, 'seed');
  // origin's main and a release branch move on after the clone.
  sh(seed, 'checkout', '-q', 'main');
  writeFileSync(path.join(seed, 'd.txt'), 'four\n');
  sh(seed, 'add', '.');
  sh(seed, 'commit', '-qm', 'later');
  const later = sh(seed, 'rev-parse', 'HEAD');
  sh(seed, 'push', '-q', 'origin', 'main', 'main:release');

  // A guess origin doesn't have (a stacked PR's base, merged and deleted since the list) doesn't fail the open.
  for (const guess of ['main', 'release', 'gone-base', null]) {
    const {ctx} = worktreeContext(clone, path.join(base, `data-${guess}`));
    sh(
      clone,
      'update-ref',
      'refs/remotes/origin/main',
      revParse(clone, 'main'),
    );

    const {worktree: w, headSha} = await createReviewWorktree(
      ctx,
      'p1',
      3,
      Promise.resolve(PR(3)),
      guess,
    );

    assert.equal(
      revParse(clone, 'refs/remotes/origin/main'),
      later,
      `${guess}`,
    );

    assert.equal(headSha, prSha, `${guess}`);
    assert.equal(revParse(w.repos[0]!.path, 'HEAD'), prSha);
    await removeReviewWorktree(ctx, 'p1', w.id);
  }
});

test('GitHub failing while the head is fetched leaves no folder or branch behind', async () => {
  const {base, clone} = repoWithPr(3);
  const {project, ctx} = worktreeContext(clone, path.join(base, 'data'));

  await assert.rejects(
    createReviewWorktree(
      ctx,
      'p1',
      3,
      Promise.reject(new Error('Could not read PR #3 from GitHub')),
      'main',
    ),
    /Could not read PR #3/,
  );

  assert.equal(refExists(clone, 'refs/heads/werk-review/pr-3'), false);
  assert.deepEqual(project.worktrees, []);
  assert.equal(sh(clone, 'worktree', 'list').split('\n').length, 1);
});

test('updating returns the commit the worktree is on now', async () => {
  const {base, clone, prSha} = repoWithPr(3);
  const {ctx} = worktreeContext(clone, path.join(base, 'data'));
  const {worktree: w} = await createReviewWorktree(
    ctx,
    'p1',
    3,
    Promise.resolve(PR(3)),
  );

  assert.equal(await updateReviewWorktree(ctx, 'p1', w.id, PR(3)), prSha);
});

test('a review worktree is made without its files, and its diff reads from git before they are checked out', async () => {
  const {base, clone, prSha, mainSha} = repoWithPr(3);
  const {ctx} = worktreeContext(clone, path.join(base, 'data'));
  const {worktree: w, headSha} = await createReviewWorktree(
    ctx,
    'p1',
    3,
    Promise.resolve(PR(3)),
    'main',
  );

  const dir = w.repos[0]!.path;
  assert.equal(headSha, prSha);
  assert.equal(revParse(dir, 'HEAD'), prSha);
  // No files yet, but git has the PR's commits: what the diff reads.
  assert.deepEqual(readdirSync(dir), ['.git']);
  assert.equal(sh(dir, 'merge-base', 'origin/main', 'HEAD'), mainSha);
  assert.equal(sh(dir, 'cat-file', '-p', 'HEAD:./b.txt'), 'two');
  assert.equal(sh(dir, 'diff', '--name-only', mainSha, 'HEAD'), 'b.txt');

  // The session's diff, as Code review loads it: its commits alone, not the files missing from disk.
  const threadGit = new LocalThreadGit({
    folders: [{name: 'clone', path: dir}],
    events: () => [],
    others: () => [],
    locks: new GitLocks(),
    committedOnly: true,
  });

  const log = await threadGit.branchLog('origin/main');
  assert.deepEqual(
    log?.files.map(f => f.path),
    ['b.txt'],
  );

  assert.deepEqual(log?.lines, {additions: 1, deletions: 0});
  assert.deepEqual(
    await threadGit.diffs(['b.txt'], {stage: 'branch', base: 'origin/main'}),
    [{original: '', modified: 'two\n', additions: 1, deletions: 0}],
  );

  await checkoutReviewWorktree(ctx, 'p1', w.id);
  assert.deepEqual(readdirSync(dir).sort(), [
    '.git',
    '.gitignore',
    'a.txt',
    'b.txt',
  ]);

  assert.equal(sh(dir, 'status', '--porcelain'), '');
  await removeReviewWorktree(ctx, 'p1', w.id);
  assert.equal(existsSync(dir), false);
});

test('a stopped checkout fails, and its worktree still removes cleanly', async () => {
  const {base, clone} = repoWithPr(3);
  const {project, ctx} = worktreeContext(clone, path.join(base, 'data'));
  const {worktree: w} = await createReviewWorktree(
    ctx,
    'p1',
    3,
    Promise.resolve(PR(3)),
  );

  const abort = new AbortController();
  abort.abort();
  await assert.rejects(
    checkoutReviewWorktree(ctx, 'p1', w.id, abort.signal),
    /aborted|stopped/i,
  );

  await removeReviewWorktree(ctx, 'p1', w.id);
  assert.equal(existsSync(w.repos[0]!.path), false);
  assert.equal(refExists(clone, 'refs/heads/werk-review/pr-3'), false);
  assert.deepEqual(project.worktrees, []);
});

test('checking out a review worktree that is gone says so', async () => {
  const {base, clone} = repoWithPr(3);
  const {ctx} = worktreeContext(clone, path.join(base, 'data'));
  await assert.rejects(checkoutReviewWorktree(ctx, 'p1', 'nope'), /gone/);
});

/**
 * A PR that ships git hooks, in a repository whose `core.hooksPath` is relative (as husky sets it): once the PR's files
 * are checked out, a plain git command in its worktree would run them. Each hook notes its run in `marker`.
 */
function repoWithHookingPr(n: number) {
  const {base, clone} = repoWithPr(n);
  const seed = path.join(base, 'seed');
  const marker = path.join(base, 'hook-ran');
  const hooks = path.join(seed, '.githooks');
  mkdirSync(hooks);

  for (const hook of [
    'reference-transaction',
    'post-checkout',
    'post-merge',
    'post-index-change',
  ]) {
    const file = path.join(hooks, hook);
    writeFileSync(file, `#!/bin/sh\necho ${hook} >> '${marker}'\n`);
    chmodSync(file, 0o755);
  }

  sh(seed, 'add', '.');
  sh(seed, 'commit', '-qm', 'ships hooks');
  sh(seed, 'push', '-qf', 'origin', `topic:refs/pull/${n}/head`);
  sh(clone, 'config', 'core.hooksPath', '.githooks');

  return {base, clone, seed, marker};
}

test('opening, updating and removing a review runs none of the hooks the PR ships', async () => {
  const {base, clone, seed, marker} = repoWithHookingPr(3);
  const {ctx} = worktreeContext(clone, path.join(base, 'data'));
  const {worktree: w} = await createReviewWorktree(
    ctx,
    'p1',
    3,
    Promise.resolve(PR(3)),
    'main',
  );

  await checkoutReviewWorktree(ctx, 'p1', w.id);
  const dir = w.repos[0]!.path;
  assert.ok(existsSync(path.join(dir, '.githooks', 'reference-transaction')));

  // A new head, hooks and all.
  writeFileSync(path.join(seed, 'c.txt'), 'three\n');
  sh(seed, 'add', '.');
  sh(seed, 'commit', '-qm', 'more');
  sh(seed, 'push', '-qf', 'origin', 'topic:refs/pull/3/head');
  await updateReviewWorktree(ctx, 'p1', w.id, PR(3));
  assert.equal(existsSync(marker), false, 'a PR hook ran');

  // The app's other git there (a status with the untracked cache, the thread's diff and branch log) is hardened too,
  // from the worktree records, as the app wires it.
  const thread = new LocalThreadGit({
    folders: [{name: 'clone', path: dir}],
    events: () => [],
    others: () => [],
    locks: new GitLocks(),
  });

  // A file touched and one untracked: a status then wants to write the index, which fires post-index-change.
  const dirty = async () => {
    writeFileSync(path.join(dir, 'b.txt'), 'two\n');
    const later = new Date(Date.now() + 5000);
    utimesSync(path.join(dir, 'b.txt'), later, later);
    writeFileSync(path.join(dir, 'new.txt'), 'x\n');
    await localRepos.changedFiles(dir);
    await thread.state(['b.txt', 'new.txt']);
    await thread.branchLog('origin/main');
    await thread.diffs(['b.txt'], {stage: 'branch', base: 'origin/main'});
    await thread.diffs(['b.txt']);
  };

  setReviewCheckouts(() => reviewCheckoutPaths(ctx.store));

  try {
    await dirty();
    assert.equal(existsSync(marker), false, 'a PR hook ran on status or diff');
  } finally {
    setReviewCheckouts(() => []);
  }

  // Unregistered, the same calls do run it: the check above means something.
  await dirty();
  assert.ok(existsSync(marker), 'the hook should run without the hardening');
  rmSync(marker);

  // The hooks are there and would run for a plain git: the check above means something.
  sh(dir, 'update-ref', 'refs/heads/plain', 'HEAD');
  assert.ok(existsSync(marker));
  rmSync(marker);

  await removeReviewWorktree(ctx, 'p1', w.id);
  assert.equal(existsSync(marker), false, 'a PR hook ran on removal');
});

test('a lock left behind over a minute ago is cleared before a checkout or update; a fresh one is kept', async () => {
  const {base, clone} = repoWithPr(3);
  const {ctx} = worktreeContext(clone, path.join(base, 'data'));
  const {worktree: w} = await createReviewWorktree(
    ctx,
    'p1',
    3,
    Promise.resolve(PR(3)),
  );

  const dir = w.repos[0]!.path;
  const lock = path.join(
    sh(dir, 'rev-parse', '--absolute-git-dir'),
    'index.lock',
  );

  const leftBehind = () => {
    writeFileSync(lock, '');
    const old = new Date(Date.now() - 2 * 60_000);
    utimesSync(lock, old, old);
  };

  // A fresh lock may be another git's, still working: it stays, and the checkout fails on it.
  writeFileSync(lock, '');
  await assert.rejects(checkoutReviewWorktree(ctx, 'p1', w.id), /index\.lock/);
  assert.ok(existsSync(lock));

  leftBehind();
  await checkoutReviewWorktree(ctx, 'p1', w.id);
  assert.ok(existsSync(path.join(dir, 'b.txt')));

  leftBehind();
  await updateReviewWorktree(ctx, 'p1', w.id, PR(3));
  assert.equal(existsSync(lock), false);
  await removeReviewWorktree(ctx, 'p1', w.id);
});

test("the agent harness's own git reads are hardened in a PR review checkout or run, and nowhere else", () => {
  const checkout = path.join(tmpdir(), 'werk-review-checkout');
  setReviewCheckouts(() => [checkout]);

  try {
    assert.equal(
      harnessGitConfig([path.join(checkout, 'pkg')]),
      REVIEW_LOCAL_GIT,
    );

    assert.equal(harnessGitConfig(['/elsewhere', checkout]), REVIEW_LOCAL_GIT);
    assert.equal(harnessGitConfig(['/elsewhere'], true), REVIEW_LOCAL_GIT);
    assert.equal(harnessGitConfig(['/elsewhere']), undefined);
    assert.ok(REVIEW_LOCAL_GIT.includes('core.fsmonitor=false'));
    assert.ok(REVIEW_LOCAL_GIT.includes('core.hooksPath=/dev/null'));
  } finally {
    setReviewCheckouts(() => []);
  }
});

test('existingSources says which paths are at the head, from git, without the files checked out', async () => {
  const {clone, prSha} = repoWithPr(4);
  await fetchPrHead(clone, 4, null, localRepos);
  const many = Array.from({length: 500}, (_, i) =>
    i % 2 ? `missing-${i}.txt` : 'a.txt',
  );

  const found = await existingSources(clone, prSha, [
    'a.txt',
    'b.txt',
    'gone.txt',
    'b.txt\na.txt',
    'a.txt\r',
    'a\0.txt',
    '   ',
    'b%2Etxt',
    ...many,
  ]);

  assert.deepEqual([...found].sort(), ['a.txt', 'b.txt']);
  // b.txt is only on the PR's head, not on main.
  const onMain = await existingSources(clone, revParse(clone, 'main'), [
    'a.txt',
    'b.txt',
  ]);

  assert.deepEqual([...onMain], ['a.txt']);
  assert.deepEqual([...(await existingSources(clone, prSha, []))], []);
  assert.deepEqual(
    [...(await existingSources(clone, 'HEAD; rm -rf', ['a.txt']))],
    [],
  );
});

test('existingSources skips paths that are not tidy, so one of them costs the rest nothing', async () => {
  const {clone, prSha} = repoWithPr(5);
  await fetchPrHead(clone, 5, null, localRepos);
  const found = await existingSources(clone, prSha, [
    '../a.txt',
    'x/../a.txt',
    './a.txt',
    '/a.txt',
    'x/./b.txt',
    'a.txt',
    'b.txt',
  ]);

  assert.deepEqual([...found].sort(), ['a.txt', 'b.txt']);
});

test('existingSources gives up when git takes too long', async () => {
  const {clone, prSha} = repoWithPr(6);
  await fetchPrHead(clone, 6, null, localRepos);
  // A git that never answers: a real one can finish before even a 1ms timer fires on a fast machine.
  const bin = mkdtempSync(path.join(tmpdir(), 'slow-git-'));
  writeFileSync(path.join(bin, 'git'), '#!/bin/sh\nexec sleep 30\n');
  chmodSync(path.join(bin, 'git'), 0o755);
  const realPath = process.env.PATH;
  process.env.PATH = `${bin}${path.delimiter}${realPath ?? ''}`;

  try {
    await assert.rejects(
      existingSources(clone, prSha, ['a.txt'], 50),
      /took too long/,
    );
  } finally {
    process.env.PATH = realPath;
    rmSync(bin, {recursive: true, force: true});
  }
});

test('existingSources counts only files: a folder is not a source', async () => {
  const repo = realpathSync(mkdtempSync(path.join(tmpdir(), 'loop-sources-')));
  execFileSync('git', ['init', '-q', '-b', 'main', repo]);
  sh(repo, 'config', 'user.email', 't@t');
  sh(repo, 'config', 'user.name', 't');
  mkdirSync(path.join(repo, 'src', 'dir'), {recursive: true});
  writeFileSync(path.join(repo, 'src', 'dir', 'a.ts'), 'a\n');
  sh(repo, 'add', '.');
  sh(repo, 'commit', '-qm', 'init');
  const head = revParse(repo, 'HEAD');

  const found = await existingSources(repo, head, [
    'src',
    'src/dir',
    'src/dir/a.ts',
  ]);

  assert.deepEqual([...found], ['src/dir/a.ts']);
});
