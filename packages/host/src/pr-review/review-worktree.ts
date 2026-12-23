import {execFile, spawn} from 'node:child_process';
import {randomUUID} from 'node:crypto';
import {rm, rmdir, stat} from 'node:fs/promises';
import path from 'node:path';
import {promisify} from 'node:util';

import type {PrDetails} from '@n8n-werk/protocol/host-api/pr-review';

import type {AppContext} from '../app-context';
import {type Git, localRepos} from '../git/git';
import {
  READONLY_GIT_TIMEOUT_MS,
  REVIEW_LOCAL_GIT,
  REVIEW_SAFE_GIT,
  withGitSlot,
} from '../git/git-host';
import {logger} from '../log';
import type {StoredWorktree} from '../sources';
import {worktreePlaces} from '../worktrees/worktree-service';
import * as wt from '../worktrees/worktrees';
import {reviewBranch} from './review-branch';

export {isReviewBranch, reviewBranch} from './review-branch';

/**
 * The folders of every PR review checkout the app's records have: what `setReviewCheckouts` is given, so every local
 * git run in one is hardened (see `REVIEW_LOCAL_GIT`), whoever runs it: a thread's status, diff or branch log too.
 */
export function reviewCheckoutPaths(store: {
  projects: readonly {worktrees?: readonly StoredWorktree[]}[];
}): string[] {
  return store.projects.flatMap(p =>
    (p.worktrees ?? [])
      .filter(w => w.reviewManaged)
      .flatMap(w => w.repos.map(r => r.path)),
  );
}

/** Where an update fetches the PR's head to: the worktree has `werk-review/pr-N` checked out, so it can't go there. */
export const reviewRemoteRef = (prNumber: number): string =>
  `refs/remotes/${reviewBranch(prNumber)}`;

const log = logger('pr-review');

/** Removes the folder made for a worktree's repositories when nothing is left in it; one still in use stays. */
const removeIfEmpty = (dir: string) => rmdir(dir).catch(() => undefined);

export {isHiddenThread} from './hidden-thread';

/**
 * Fetches into the review's refs. `protocol.file.allow=never` would refuse an origin that's a local path, so instead
 * nothing recurses into submodules (the way a file:// URL would be reached).
 */
export const REVIEW_FETCH_GIT = [
  ...REVIEW_SAFE_GIT,
  '-c',
  'fetch.recurseSubmodules=false',
];

/** How old a lock must be to count as left behind: a git of ours that's working keeps its lock for less. */
const STALE_LOCK_MS = 60_000;

/**
 * Clears an `index.lock` a git of ours left in a review worktree when it was stopped (an app quit mid-checkout, say),
 * which would fail the next checkout or update. Only for the app's own review worktrees, only when no git of ours
 * runs in it (`PrReviews` never runs a checkout and an update there at once), and only a lock older than a minute:
 * a fresh one may be another process's, still working.
 */
async function clearStaleIndexLock(g: Git, worktreePath: string) {
  const gitDir = (
    await g.git(worktreePath, ['rev-parse', '--absolute-git-dir'])
  ).trim();

  const lock = path.join(gitDir, 'index.lock');
  const age = await stat(lock).then(
    s => Date.now() - s.mtimeMs,
    () => null,
  );

  if (age !== null && age > STALE_LOCK_MS) await rm(lock, {force: true});
}

/**
 * Fetches a PR's head, and its base branch, from origin, in one fetch. The head goes to `werk-review/pr-N`: a local
 * branch for the first open, or a remote-tracking ref (`into: 'remote'`) when an update must not move the branch a
 * worktree has checked out. Forced, since a PR that was force-pushed no longer descends from what was fetched before.
 * Without `baseRefName` only the head is fetched.
 */
export async function fetchPrHead(
  root: string,
  prNumber: number,
  baseRefName: string | null,
  g: Git,
  into: 'branch' | 'remote' = 'branch',
): Promise<void> {
  const ref = `refs/${into === 'branch' ? 'heads' : 'remotes'}/${reviewBranch(prNumber)}`;
  await g.git(
    root,
    [
      ...REVIEW_FETCH_GIT,
      'fetch',
      '-f',
      'origin',
      `pull/${prNumber}/head:${ref}`,
      ...(baseRefName ? [baseRefName] : []),
    ],
    {GIT_TERMINAL_PROMPT: '0'},
  );
}

/** Fetches the PR's base branch from origin, which `origin/<base>` diffs against. */
function fetchBase(root: string, base: string, g: Git): Promise<string> {
  return g.git(root, [...REVIEW_FETCH_GIT, 'fetch', 'origin', base], {
    GIT_TERMINAL_PROMPT: '0',
  });
}

/**
 * A new worktree on `werk-review/pr-N`, the PR's head. Nothing is copied into it: no secrets. The head is fetched with
 * the base `baseGuess` names, in one fetch; when that base is gone from origin (a stacked PR whose base was merged and
 * deleted, say), the head is fetched alone. Returns the base it fetched, if any. With `checkout: false` the worktree has
 * its branch and HEAD but no files yet: {@link checkoutReviewWorktree} puts them there.
 */
export async function checkoutReviewBranch(
  roots: string[],
  dir: wt.WorktreeDir,
  prNumber: number,
  g: Git,
  baseGuess: string | null = null,
  checkout = true,
): Promise<{repos: StoredWorktree['repos']; fetchedBase: string | null}> {
  const first = roots[0];
  if (!first)
    throw new Error("None of this project's folders is a git repository.");
  let fetchedBase = baseGuess;

  try {
    await fetchPrHead(first, prNumber, baseGuess, g);
  } catch (err) {
    if (!baseGuess) throw err;
    log.warn(
      `Fetching PR #${prNumber} with ${baseGuess} failed; fetching its head alone`,
      err,
    );

    fetchedBase = null;
    await fetchPrHead(first, prNumber, null, g);
  }

  const repos = await wt.existingBranchWorktrees(
    roots,
    dir,
    reviewBranch(prNumber),
    g,
    [],
    {noCheckout: !checkout, config: REVIEW_LOCAL_GIT},
  );

  return {repos, fetchedBase};
}

/**
 * The worktree a PR review reads the code in, on this computer only. It's hidden from the sidebar
 * (`reviewManaged`), gets no copied files, and is removed with {@link removeReviewWorktree}. A failure leaves
 * nothing behind.
 *
 * It's made without its files (`--no-checkout`): the PR's commits are fetched, so its diff reads from git at once, and
 * {@link checkoutReviewWorktree} checks the files out afterwards, in the background. On a large repository that
 * checkout is most of the wait (10-25s on n8n's 40k files, against about 1s for the fetch).
 *
 * GitHub (`pr`) is asked meanwhile, and awaited only after the worktree is made and the project's worktree lock is let
 * go: its base is fetched then when the guess wasn't it. `headSha` is the commit fetched, which is what the review is
 * of, whatever GitHub said its head was.
 */
export async function createReviewWorktree(
  ctx: AppContext,
  projectId: string,
  prNumber: number,
  pr: Promise<Pick<PrDetails, 'baseRefName'>>,
  baseGuess: string | null = null,
): Promise<{worktree: StoredWorktree; headSha: string}> {
  const {machineFor, exclusive} = worktreePlaces(ctx);
  // Its failure is this call's, once it's awaited below: not an unhandled one while another worktree change goes first.
  pr.catch(() => undefined);

  const made = await exclusive(projectId, 'local', async () => {
    const m = machineFor(projectId, 'local');
    const roots = await m.roots();
    const id = randomUUID();
    const branch = reviewBranch(prNumber);
    const place = m.placeFor(id, branch);

    try {
      const {repos, fetchedBase} = await checkoutReviewBranch(
        roots,
        place,
        prNumber,
        m.g,
        baseGuess,
        false,
      );

      const stored: StoredWorktree = {
        id,
        createdAt: Date.now(),
        repos,
        reviewManaged: true,
      };

      try {
        ctx.store.addWorktree(projectId, stored);
      } catch (err) {
        for (const r of repos)
          await m.g.removeWorktree(r.repoRoot, r.path, REVIEW_LOCAL_GIT);

        throw err;
      }

      const [repo] = repos;
      const headSha = repo
        ? (await m.g.git(repo.path, ['rev-parse', 'HEAD'])).trim()
        : '';

      return {stored, fetchedBase, root: roots[0]!, g: m.g, headSha};
    } catch (err) {
      // The fetch may have made the branch before the checkout failed.
      for (const root of roots)
        await m.g
          .git(root, [...REVIEW_LOCAL_GIT, 'branch', '-D', branch])
          .catch(log.ignore(`Deleting ${branch} after a failed open`));
      if (typeof place === 'string') await removeIfEmpty(place);
      throw err;
    }
  });

  try {
    const {baseRefName} = await pr;
    if (baseRefName && baseRefName !== made.fetchedBase)
      await fetchBase(made.root, baseRefName, made.g);
  } catch (err) {
    // GitHub couldn't say what the PR is, or its base couldn't be fetched: the worktree goes with the open.
    await removeReviewWorktree(ctx, projectId, made.stored.id).catch(
      log.ignore('Removing a PR review worktree after a failed open'),
    );

    throw err;
  }

  return {worktree: made.stored, headSha: made.headSha};
}

const execFileP = promisify(execFile);

/**
 * Checks out the files of a review worktree made by {@link createReviewWorktree}, at the HEAD it was made on: `git reset
 * --hard` fills the index and the folder, with {@link REVIEW_LOCAL_GIT} so nothing the PR ships runs. It holds no
 * project lock, as it only writes in its own worktree; `signal` stops it, for Done while it runs, and the worktree is
 * removed after. Running it again finishes a checkout that was cut off, clearing the lock the cut-off one left.
 */
export async function checkoutReviewWorktree(
  ctx: AppContext,
  projectId: string,
  worktreeId: string,
  signal?: AbortSignal,
): Promise<void> {
  const w = ctx.store
    .project(projectId)
    ?.worktrees?.find(x => x.id === worktreeId);

  if (!w) throw new Error("This PR review's worktree is gone.");

  for (const r of w.repos) {
    signal?.throwIfAborted();
    await clearStaleIndexLock(localRepos, r.path);
    await withGitSlot(() =>
      execFileP('git', [...REVIEW_LOCAL_GIT, 'reset', '-q', '--hard', 'HEAD'], {
        cwd: r.path,
        signal,
        maxBuffer: 20 * 1024 * 1024,
        env: {...process.env, GIT_TERMINAL_PROMPT: '0'},
      }),
    ).catch((err: unknown) => {
      if (signal?.aborted) throw new Error('The checkout was stopped.');
      const e = err as {stderr?: string; message?: string};
      throw new Error(
        `Couldn't check out the PR's files: ${(e.stderr || e.message || 'git failed').trim()}`,
      );
    });
  }
}

/**
 * Removes a review's worktree: its folder, the branch `werk-review/pr-N` it was on, and the remote-tracking ref an
 * update fetched to.
 */
export async function removeReviewWorktree(
  ctx: AppContext,
  projectId: string,
  worktreeId: string,
): Promise<void> {
  const {machineFor, exclusive} = worktreePlaces(ctx);

  await exclusive(projectId, 'local', async () => {
    const w = ctx.store
      .project(projectId)
      ?.worktrees?.find(x => x.id === worktreeId);

    if (!w) return;

    const m = machineFor(projectId, 'local');
    for (const r of w.repos)
      await m.g.removeWorktree(r.repoRoot, r.path, REVIEW_LOCAL_GIT);

    for (const r of w.repos) {
      // `branch -d` would keep a branch the PR's commits aren't merged into, and they never are: they're someone else's.
      await m.g
        .git(r.repoRoot, [...REVIEW_LOCAL_GIT, 'branch', '-D', r.branch])
        .catch(log.ignore(`Deleting ${r.branch}`));

      // Only there after an update; a missing ref is no failure.
      await m.g
        .git(r.repoRoot, [
          ...REVIEW_LOCAL_GIT,
          'update-ref',
          '-d',
          `refs/remotes/${r.branch}`,
        ])
        .catch(log.ignore(`Deleting refs/remotes/${r.branch}`));

      // In the data folder, a worktree's repositories sit in a folder named for it.
      if (path.basename(path.dirname(r.path)) === w.id)
        await removeIfEmpty(path.dirname(r.path));
    }

    ctx.store.removeWorktree(projectId, worktreeId);
  });
}

/**
 * Moves a review's worktree to the PR's head as GitHub has it now: fetched to {@link reviewRemoteRef}, then the
 * worktree reset hard onto it, both hardened as the first checkout is. The worktree holds nothing of the user's, so
 * nothing is lost. Returns the commit it's on now.
 */
export async function updateReviewWorktree(
  ctx: AppContext,
  projectId: string,
  worktreeId: string,
  pr: Pick<PrDetails, 'number' | 'baseRefName'>,
): Promise<string> {
  const {machineFor, exclusive} = worktreePlaces(ctx);

  return exclusive(projectId, 'local', async () => {
    const w = ctx.store
      .project(projectId)
      ?.worktrees?.find(x => x.id === worktreeId);

    if (!w) throw new Error("This PR review's worktree is gone.");
    const m = machineFor(projectId, 'local');
    const branch = reviewBranch(pr.number);
    let headSha = '';

    for (const r of w.repos.filter(x => x.branch === branch)) {
      await fetchPrHead(r.repoRoot, pr.number, pr.baseRefName, m.g, 'remote');
      await clearStaleIndexLock(m.g, r.path);
      await m.g.git(r.path, [
        ...REVIEW_LOCAL_GIT,
        'reset',
        '--hard',
        reviewRemoteRef(pr.number),
      ]);

      headSha ||= (await m.g.git(r.path, ['rev-parse', 'HEAD'])).trim();
    }

    return headSha;
  });
}

/**
 * A path already repo-relative and tidy: no leading `/` or `./`, no `.` or `..` segment. git refuses `<head>:../x` for
 * the whole batch, so one such path would cost every other its check.
 */
const isTidyPath = (p: string) =>
  !p.startsWith('/') && !p.split('/').some(s => s === '..' || s === '.');

/** A commit id, as `git rev-parse` prints it: anything else never reaches git as `<head>:<path>`. */
const COMMIT_ID = /^[0-9a-f]{7,64}$/;

/**
 * Which of `paths` exist at commit `head` in the repository at `root` (its main folder, where the fetched objects are,
 * or a worktree of it): one `git cat-file --batch-check` reads them all on stdin, hardened as every review git is, so
 * the files needn't be checked out. A path with a newline, CR or NUL, or only spaces, is skipped (it can't be named on
 * one line), and nothing is decoded: what the agent wrote is what's looked up. A `head` that isn't a commit id finds
 * nothing. git is killed after `timeoutMs`, and the call fails, as on any git failure.
 */
export async function existingSources(
  root: string,
  head: string,
  paths: readonly string[],
  timeoutMs = READONLY_GIT_TIMEOUT_MS,
): Promise<Set<string>> {
  const asked = [
    ...new Set(
      paths.filter(
        p => !/[\n\r\0]/.test(p) && p.trim() !== '' && isTidyPath(p),
      ),
    ),
  ];

  if (!COMMIT_ID.test(head) || asked.length === 0) return new Set();

  const out = await withGitSlot(
    () =>
      new Promise<string>((resolve, reject) => {
        const child = spawn(
          'git',
          [...REVIEW_LOCAL_GIT, 'cat-file', '--batch-check'],
          {
            cwd: root,
            env: {
              ...process.env,
              GIT_TERMINAL_PROMPT: '0',
              GIT_OPTIONAL_LOCKS: '0',
              // A partial clone would fetch each missing object, one at a time: absent is the answer instead.
              GIT_NO_LAZY_FETCH: '1',
            },
            stdio: ['pipe', 'pipe', 'pipe'],
          },
        );

        const timer = setTimeout(() => child.kill('SIGKILL'), timeoutMs);

        const chunks: Buffer[] = [];
        let stderr = '';
        child.stdout.on('data', (c: Buffer) => chunks.push(c));
        child.stderr.on('data', (c: Buffer) => (stderr += c.toString()));
        child.on('error', err => {
          clearTimeout(timer);
          reject(err);
        });

        // git may quit before reading all of stdin; its exit says how it went.
        child.stdin.on('error', () => undefined);
        child.on('close', (code, signal) => {
          clearTimeout(timer);

          if (signal) {
            reject(new Error(`Couldn't check the sources: git took too long`));

            return;
          }

          if (code === 0) resolve(Buffer.concat(chunks).toString('utf8'));
          else
            reject(
              new Error(
                `Couldn't check the sources: ${stderr.trim() || `git exited with ${code}`}`,
              ),
            );
        });

        child.stdin.end(asked.map(p => `${head}:${p}\n`).join(''));
      }),
  );

  // One line per path, in order: "<id> <type> <size>" when it's there, "<name> missing" (or ambiguous) when not. Only a
  // file (`blob`) counts: a folder (`tree`) isn't a source.
  const lines = out.split('\n');
  const found = new Set<string>();

  asked.forEach((p, i) => {
    if (/^[0-9a-f]{40,64} blob \d+$/.test(lines[i] ?? '')) found.add(p);
  });

  return found;
}
