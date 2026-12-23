import {mkdir, rename, rm, writeFile} from 'node:fs/promises';
import path from 'node:path';

import type {CoreEvent} from '@n8n-werk/protocol';
import {
  type PrDetails,
  type PrOverview,
  type PrPatchFiles,
  type PrRetryOptions,
  PrReviewSession,
  type PrReviewStage,
} from '@n8n-werk/protocol/host-api/pr-review';
import {
  diffFingerprint,
  type PrSlot,
  type ReviewState,
} from '@n8n-werk/protocol/host-api/review';
import type {DiffScope} from '@n8n-werk/protocol/host-api/types';

import type {AppContext} from '../app-context';
import {
  inspectPrForReview,
  inspectPrOverview,
  listedPrBase,
  prHeadSha,
  prPatchFiles,
} from '../git/branch-pr';
import {gitRoots} from '../git/branch-sync';
import {logger} from '../log';
import type {StoredWorktree} from '../sources';
import {readJsonFileAsync} from '../stores/json-file';
import {destroyThread} from '../threads/archive-purge';
import {
  diffText,
  type Diffs,
  prContext,
  readReview,
  reviewWritesSettled,
  updateReview,
} from '../threads/review';
import {threadOwnSettings} from '../threads/thread-defaults';
import {
  guidelinesSection,
  REPORT_PR_DIAGRAM,
  REPORT_PR_SLOT,
  SLOT_RUNNER_POLICY,
} from './pr-roles';
import {
  checkoutReviewWorktree,
  createReviewWorktree,
  existingSources,
  removeReviewWorktree,
  updateReviewWorktree,
} from './review-worktree';

const log = logger('pr-review');

/** What a session reaches outside the app: GitHub, git, and deleting threads. Tests put stand-ins in their place. */
export interface PrReviewDeps {
  roots(ctx: AppContext, projectId: string): Promise<string[]>;
  inspect(root: string, prNumber: number): Promise<PrDetails>;
  /** The PR with whether it's a draft and its files, in one call to GitHub. */
  overview(root: string, prNumber: number): Promise<PrOverview>;
  /** Each file the PR changes with GitHub's patch for it, and the head it was read at. */
  patchFiles(root: string, prNumber: number): Promise<PrPatchFiles>;
  /** The PR's base as the last list of open PRs gave it, without asking GitHub; null when unknown. */
  listedBase(root: string, prNumber: number): string | null;
  headSha(root: string, prNumber: number): Promise<string | null>;
  /**
   * Makes the review worktree without its files: its fetch starts while `pr` is still on its way, taking `baseGuess`
   * along. `headSha` is the commit fetched. `checkoutWorktree` puts the files there.
   */
  createWorktree(
    ctx: AppContext,
    projectId: string,
    prNumber: number,
    pr: Promise<PrDetails>,
    baseGuess: string | null,
  ): Promise<{worktree: StoredWorktree; headSha: string}>;
  /** Checks out the files of a worktree `createWorktree` made; `signal` stops it. */
  checkoutWorktree(
    ctx: AppContext,
    projectId: string,
    worktreeId: string,
    signal: AbortSignal,
  ): Promise<void>;
  /** Moves the worktree to the PR's head, files and all; returns the commit it's on now. */
  updateWorktree(
    ctx: AppContext,
    projectId: string,
    worktreeId: string,
    pr: PrDetails,
  ): Promise<string>;
  removeWorktree(
    ctx: AppContext,
    projectId: string,
    worktreeId: string,
  ): Promise<void>;
  deleteThread(ctx: AppContext, threadId: string): Promise<void>;
  /** Which of `paths` exist at commit `head` in the repository at `root` (see `existingSources`). */
  existingSources(
    root: string,
    head: string,
    paths: readonly string[],
  ): Promise<Set<string>>;
}

export const defaultPrReviewDeps: PrReviewDeps = {
  roots: async (ctx, projectId) => {
    const p = ctx.store.project(projectId);
    if (!p) throw new Error('Project not found.');

    return gitRoots(p);
  },
  inspect: inspectPrForReview,
  overview: inspectPrOverview,
  patchFiles: prPatchFiles,
  listedBase: listedPrBase,
  headSha: prHeadSha,
  createWorktree: createReviewWorktree,
  checkoutWorktree: checkoutReviewWorktree,
  updateWorktree: updateReviewWorktree,
  removeWorktree: removeReviewWorktree,
  deleteThread: async (ctx, id) => {
    await destroyThread(ctx, id);
  },
  existingSources,
};

/** The review calls a session's runs go through, set by the review handlers (as `AgentReviews.diffs` is). */
export interface PrReviewWiring {
  /** The files the PR changed against `base`, as the diff calls name them. */
  changedPaths(threadId: string, base: string): Promise<string[]>;
  diffs: Diffs;
  /** Makes the guide (summary and steps) and saves it in the thread's review. */
  generateGuide(
    threadId: string,
    paths: string[],
    fingerprint: string,
    scope: DiffScope,
  ): Promise<unknown>;
}

/** How long what GitHub said of a PR serves again: the window's read and the open that follows it ask once. */
const DETAILS_FRESH_MS = 15_000;

/** How many PRs' patches are kept: the ones looked at lately. Each can be 8 MB of patches, so 24 MB at most. */
const PATCHES_KEPT = 3;

/** Whether the session's files are on disk, so runs that read them can start. One saved before stages were kept is. */
const checkedOut = (s: Pick<PrReviewSession, 'stage'>): boolean =>
  !s.stage || s.stage === 'ready';

/** The session's part of an overview: what's kept in `pr-session.json`. */
function detailsOf(o: PrOverview): PrDetails {
  const {isDraft: _draft, files: _files, ...pr} = o;

  return pr;
}

const sessionPath = (threadDir: string) =>
  path.join(threadDir, 'pr-session.json');

async function readSession(threadDir: string): Promise<PrReviewSession | null> {
  return readJsonFileAsync<PrReviewSession | null>(
    sessionPath(threadDir),
    null,
    {
      parse: raw => PrReviewSession.parse(raw),
      onError: err => log.warn(`Couldn't read ${sessionPath(threadDir)}`, err),
    },
  );
}

async function writeSession(
  threadDir: string,
  session: PrReviewSession,
): Promise<void> {
  await mkdir(threadDir, {recursive: true});
  // Whether a checkout runs is the host's to say as it lists sessions, not something to keep.
  const {checkingOut: _, ...saved} = session;
  // Written aside then moved, so a crash mid-write never leaves half a file.
  const tmp = `${sessionPath(threadDir)}.tmp`;
  await writeFile(tmp, JSON.stringify(saved));
  await rename(tmp, sessionPath(threadDir));
}

/** Whether a slot has its result: made, not needed, or failed saying why. `working` with nothing running was cut off. */
const slotFinished = (slot: PrSlot | undefined) =>
  !!slot && slot.state !== 'working';

/** The diff scope of a PR review: the PR's base as GitHub names it, never the repository's default branch. */
export const prScope = (pr: Pick<PrDetails, 'baseRefName'>): DiffScope => ({
  stage: 'branch',
  base: `origin/${pr.baseRefName}`,
});

/** What the PR changed, loaded once for the runs that start together. */
interface Changes {
  scope: DiffScope;
  paths: string[];
  loaded: Awaited<ReturnType<Diffs>>;
  fingerprint: string;
}

/** The PR as the runs' prompts give it: who, what, and its description, which is data and not instructions. */
function prBlock(pr: PrDetails): string {
  return [
    '<pull_request>',
    `#${pr.number}: ${pr.title}${pr.author ? ` (by @${pr.author})` : ''}`,
    pr.url,
    `Base: ${pr.baseRefName}. Head: ${pr.headSha}.${pr.isFork ? ' From a fork.' : ''}`,
    prContext(pr.body),
    '</pull_request>',
  ]
    .filter(Boolean)
    .join('\n');
}

/**
 * PR Review sessions: each a hidden thread (`prReview`) on a hidden worktree at the PR's head, with its PR in
 * `pr-session.json` beside the thread's review. One is active at a time; making another active stops what the first
 * still had running and keeps what it made. A session's runs are the guide, the agent review, and the slot runners
 * (hidden threads under `reviewOf` with `reviewMode: 'slots'`) that make its diagram.
 */
export class PrReviews {
  /** The session in front, whose runs go on; the others' stop. */
  private active: string | null = null;
  /** Sessions whose guide is being made, by thread. */
  private readonly guiding = new Set<string>();
  /** Opens under way, by project and PR, so two clicks make one session. */
  private readonly opening = new Map<string, Promise<PrReviewSession>>();
  /** The PR the user asked for last, by project and PR: a slower open of another one doesn't take its place. */
  private lastAsked: string | null = null;
  /** Sessions an update or a regeneration is starting in, so no other can start there meanwhile. */
  private readonly changing = new Set<string>();
  /** Sessions Done is closing: nothing starts in them anymore, and opening one waits for it to go. */
  private readonly closing = new Set<string>();
  /** What GitHub said of a PR lately, by project and PR, while it's fresh (see `details`). */
  private readonly asked = new Map<
    string,
    {at: number; overview: Promise<PrOverview>; head?: string}
  >();
  /** Each session's last change to `pr-session.json`, so changes go one after another, each on the one before. */
  private readonly sessionWrites = new Map<string, Promise<unknown>>();
  /** Runs being started in a session, so two callers (an activation, the checkout ending) start them once. */
  private readonly startingRuns = new Map<string, Promise<void>>();
  /** GitHub's patches by project, PR and head (see `files`), newest last. */
  private readonly patches = new Map<string, PrPatchFiles>();
  /** Checkouts running in the background, by session, with how to stop them (see `startCheckout`). */
  private readonly checkouts = new Map<
    string,
    {
      /** Settles when git is done, well or not. */
      git: Promise<unknown>;
      /** Settles once what follows it (the stage saved, the runs started) is done too. */
      done: Promise<void>;
      abort: AbortController;
    }
  >();
  /** Leftovers of sessions that went wrong, cleared once, before the first list (see `sweep`). */
  private swept: Promise<void> | undefined;
  wiring: PrReviewWiring | undefined;

  constructor(
    private readonly ctx: AppContext,
    private readonly deps: PrReviewDeps = defaultPrReviewDeps,
  ) {}

  private dir(threadId: string): string {
    return this.ctx.store.attachmentsDir(threadId);
  }

  /** A session by its thread; null when the thread isn't one. */
  async session(threadId: string): Promise<PrReviewSession | null> {
    if (!this.ctx.store.thread(threadId)?.prReview) return null;

    return readSession(this.dir(threadId));
  }

  private async mustSession(threadId: string): Promise<PrReviewSession> {
    const s = await this.session(threadId);
    if (!s) throw new Error('This PR review is gone.');

    return s;
  }

  /** Whether the session is still there to start runs in: its thread exists and Done isn't closing it. */
  private live(threadId: string): boolean {
    return !this.closing.has(threadId) && !!this.ctx.store.thread(threadId);
  }

  /**
   * Whether the session still takes what its runs report: it's there and Done isn't closing it. A report checks it
   * right before it writes, so nothing lands in the folder Done deletes (see `close`).
   */
  accepting(threadId: string): boolean {
    return this.live(threadId);
  }

  /** Whether runs may start in the session now: it's live and in front. */
  private inFront(threadId: string): boolean {
    return this.active === threadId && this.live(threadId);
  }

  /**
   * Clears, once, what a session that went wrong left behind: a review worktree no session owns (its removal failed, or
   * the app stopped mid-way), and a session whose `pr-session.json` can't be read, with its worktree and runs. Either
   * would keep a checkout of the PR's code nobody sees.
   */
  sweep(): Promise<void> {
    this.swept ??= this.sweepNow().catch(
      log.ignore('Clearing what PR reviews left behind'),
    );

    return this.swept;
  }

  private async sweepNow(): Promise<void> {
    const {store} = this.ctx;
    const sessions = () => store.threads.filter(t => t.prReview && !t.reviewOf);

    // Runners an older build started for a slot there is no more (the e2e video): never started again, so they go.
    for (const t of store.threads.filter(
      t => t.reviewMode === 'slots' && t.prSlot && t.prSlot.kind !== 'diagram',
    ))
      await this.dropRunner(t.id);

    for (const t of sessions()) {
      const s = await readSession(this.dir(t.id));

      // The app stopped while its files were checked out: it says so, and Resume checks them out again.
      if (s?.stage === 'fetched' && !this.checkouts.has(t.id))
        await writeSession(this.dir(t.id), {
          ...s,
          stage: 'failed',
          checkoutError:
            'The app stopped before the PR’s files were checked out.',
        }).catch(log.ignore('Marking a cut-off PR review checkout'));

      if (s) continue;
      log.warn(`PR review ${t.id} has no readable session; removing it.`);
      for (const r of this.slotRunners(t.id)) await this.dropRunner(r.id);

      try {
        if (t.worktreeId)
          await this.deps.removeWorktree(this.ctx, t.projectId, t.worktreeId);
        await this.deps.deleteThread(this.ctx, t.id);
      } catch (err) {
        // Kept, to be tried again at the next start.
        log.warn(`Couldn't remove PR review ${t.id}`, err);
      }
    }

    const owned = new Set(sessions().map(t => t.worktreeId));

    for (const p of store.projects)
      for (const w of p.worktrees ?? [])
        if (w.reviewManaged && !owned.has(w.id))
          await this.deps
            .removeWorktree(this.ctx, p.id, w.id)
            .catch(log.ignore(`Removing PR review worktree ${w.id}`));
  }

  /** The project's sessions, newest first. */
  async list(projectId: string): Promise<PrReviewSession[]> {
    await this.sweep();
    const threads = this.ctx.store.threads.filter(
      t => t.projectId === projectId && t.prReview && !t.reviewOf,
    );

    const sessions = await Promise.all(
      threads.map(t => readSession(this.dir(t.id))),
    );

    return sessions
      .filter((s): s is PrReviewSession => s !== null)
      .map(s => ({...s, checkingOut: this.checkouts.has(s.threadId)}))
      .sort((a, b) => b.openedAt - a.openedAt);
  }

  /**
   * The PR as GitHub has it now, without touching git: what the window shows while the session is made. A read from
   * the last few seconds serves again, so the open that follows the window's read doesn't ask GitHub twice.
   */
  async details(projectId: string, prNumber: number): Promise<PrOverview> {
    const [root] = await this.deps.roots(this.ctx, projectId);
    if (!root)
      throw new Error("None of this project's folders is a git repository.");

    return this.overview(projectId, root, prNumber);
  }

  private overview(
    projectId: string,
    root: string,
    prNumber: number,
  ): Promise<PrOverview> {
    const key = `${projectId}\0${prNumber}`;
    const hit = this.asked.get(key);
    if (hit && Date.now() - hit.at < DETAILS_FRESH_MS) return hit.overview;

    const overview = this.deps.overview(root, prNumber);
    const entry: {at: number; overview: Promise<PrOverview>; head?: string} = {
      at: Date.now(),
      overview,
    };

    this.asked.set(key, entry);
    overview.then(
      o => {
        entry.head = o.headSha;
      },
      () => {
        if (this.asked.get(key) === entry) this.asked.delete(key);
      },
    );

    return overview;
  }

  /**
   * Each file the PR changes with GitHub's patch, for Code review to show before the local diff is there, with the head
   * GitHub read them at. Kept by that head: details read a moment ago naming it serve the kept patches without asking
   * GitHub. Nothing waits on the details; both are asked at once.
   */
  async files(projectId: string, prNumber: number): Promise<PrPatchFiles> {
    const [root] = await this.deps.roots(this.ctx, projectId);
    if (!root)
      throw new Error("None of this project's folders is a git repository.");

    const key = (head: string) => `${projectId}\0${prNumber}\0${head}`;
    const known = this.asked.get(`${projectId}\0${prNumber}`);

    if (known?.head && Date.now() - known.at < DETAILS_FRESH_MS) {
      const hit = this.patches.get(key(known.head));
      if (hit) return hit;
    }

    const got = await this.deps.patchFiles(root, prNumber);
    // Without a head to keep them by, they aren't kept.
    if (!got.headSha) return got;
    this.patches.set(key(got.headSha), got);

    for (const old of this.patches.keys()) {
      if (this.patches.size <= PATCHES_KEPT) break;
      this.patches.delete(old);
    }

    return got;
  }

  /** Opens the project's session for the PR, making it when there is none, and makes it the active one. */
  open(projectId: string, prNumber: number): Promise<PrReviewSession> {
    const key = `${projectId}\0${prNumber}`;
    this.lastAsked = key;
    const pending = this.opening.get(key);
    if (pending) return pending;

    const opened = this.openNow(projectId, prNumber).finally(() =>
      this.opening.delete(key),
    );

    this.opening.set(key, opened);

    return opened;
  }

  private async openNow(
    projectId: string,
    prNumber: number,
  ): Promise<PrReviewSession> {
    const existing = (await this.list(projectId)).find(
      s => s.pr.number === prNumber,
    );

    if (existing) {
      if (this.closing.has(existing.threadId))
        throw new Error(
          'This PR review is being closed. Open it again once it’s gone.',
        );

      this.ctx.telemetry.track('pr_review_opened', {
        is_fork: existing.pr.isFork,
        reused: true,
      });

      if (this.stillAsked(projectId, prNumber))
        await this.activate(existing.threadId, false);

      return existing;
    }

    const {store, settings} = this.ctx;
    if (!store.project(projectId)) throw new Error('Project not found.');
    const [root] = await this.deps.roots(this.ctx, projectId);
    if (!root)
      throw new Error("None of this project's folders is a git repository.");

    // GitHub is asked while the PR's head is fetched, rather than before.
    const details = this.overview(projectId, root, prNumber).then(detailsOf);
    // A worktree that fails first is the error; GitHub's then goes unread.
    details.catch(() => undefined);
    const made = await this.deps.createWorktree(
      this.ctx,
      projectId,
      prNumber,
      details,
      this.deps.listedBase(root, prNumber),
    );

    const {worktree} = made;
    // The review is of the commit fetched: a push between GitHub's answer and the fetch, or details read a few seconds
    // earlier, would otherwise stamp comments with a head the diff isn't from. A newer head on GitHub shows as New
    // commits at the next check.
    const asked = await details;
    const pr = {...asked, headSha: made.headSha || asked.headSha};
    let threadId: string | undefined;
    let session: PrReviewSession;

    try {
      const modelId = settings.modelFor(null)?.id;
      const thread = store.createThread(
        projectId,
        `PR #${pr.number}: ${pr.title}`.slice(0, 300),
        modelId,
        worktree.id,
        'local',
        {
          ...threadOwnSettings(settings, modelId),
          // The head stamps what its runs report (see `report_pr_slot`).
          prReview: {prNumber: pr.number, headSha: pr.headSha},
          mcpServers: [],
        },
      );

      threadId = thread.id;
      session = {
        threadId,
        projectId,
        worktreeId: worktree.id,
        pr,
        openedAt: Date.now(),
        // Its diff reads from git already; its files are checked out next, in the background.
        stage: 'fetched',
      };

      await writeSession(this.dir(threadId), session);
    } catch (err) {
      if (threadId)
        await this.deps
          .deleteThread(this.ctx, threadId)
          .catch(log.ignore('Deleting a PR review thread after a failed open'));
      await this.deps
        .removeWorktree(this.ctx, projectId, worktree.id)
        .catch(log.ignore('Removing a PR review worktree after a failed open'));

      throw err;
    }

    this.ctx.telemetry.track('pr_review_opened', {
      is_fork: pr.isFork,
      reused: false,
    });

    // The checkout is registered before anything else can run, so Done landing from here on finds it to stop. The
    // runs that read the files start once they're there (see `startCheckout`), if the session is in front then; one
    // that ends before the activation below is started by it instead, once (see `startUnfinished`).
    void this.startCheckout(session);
    this.changed(projectId);
    // Made while the user went on to another PR: it's kept, and its runs start when it's selected.
    if (this.stillAsked(projectId, prNumber))
      await this.activate(session.threadId, true);

    return session;
  }

  private stillAsked(projectId: string, prNumber: number): boolean {
    return this.lastAsked === `${projectId}\0${prNumber}`;
  }

  /**
   * Checks out the session's files in the background; the one already running when there is one. Once they're there
   * the session is `ready` and, if it's in front, its runs start: they're the first thing to read its files. A failure
   * leaves it `failed`, saying why, for Resume to try again. Done stops it (see `close`).
   */
  private startCheckout(session: PrReviewSession): Promise<void> {
    const {threadId, projectId, worktreeId} = session;
    const running = this.checkouts.get(threadId);
    if (running) return running.done;
    // Done is closing it, or it's gone: its worktree is on its way out.
    if (!this.live(threadId)) return Promise.resolve();
    const abort = new AbortController();
    const git = this.deps.checkoutWorktree(
      this.ctx,
      projectId,
      worktreeId,
      abort.signal,
    );

    const done = git
      .then(
        async () => {
          if (!this.live(threadId)) return;
          const ready = await this.setStage(threadId, 'ready');
          // Told once the runs are on their way, so the window goes from the checkout's note straight to the review's.
          if (ready && this.inFront(threadId))
            await this.startUnfinished(ready).catch(
              log.ignore(`Starting PR #${ready.pr.number}'s runs`),
            );
        },
        async (err: unknown) => {
          // Done stopped it, and takes the worktree away.
          if (!this.live(threadId)) return;
          log.warn(`Checking out PR #${session.pr.number} failed`, err);
          await this.setStage(
            threadId,
            'failed',
            (err instanceof Error ? err.message : String(err)).slice(0, 2000) ||
              'It failed.',
          );
        },
      )
      .catch(log.ignore('Ending a PR review checkout'))
      .finally(async () => {
        // Saving `ready` or `failed` above can fail too, and a session left `fetched` with nothing running would wait
        // for a checkout that never ends: it's marked failed, once more, for Resume to start it again. Still listed as
        // running meanwhile, so nothing starts another, and `whenCheckedOut` waits for it.
        if (this.live(threadId))
          await this.editSession(threadId, s =>
            s.stage === 'fetched'
              ? {
                  ...s,
                  stage: 'failed',
                  checkoutError:
                    'The checkout ended without saving how it went.',
                }
              : s,
          ).catch(
            log.ignore('Marking a PR review checkout that ended unsaved'),
          );

        this.checkouts.delete(threadId);
        if (this.live(threadId)) this.changed(projectId);
      });

    this.checkouts.set(threadId, {
      git: git.catch(() => undefined),
      done,
      abort,
    });

    return done;
  }

  /**
   * Changes the session's saved file as `change` says, after any change still being saved, so none is lost: the
   * checkout's end, a check of GitHub and an update can land at once. `change` returning the session as it was saves
   * nothing. The session as saved, or null when it's gone.
   */
  private editSession(
    threadId: string,
    change: (s: PrReviewSession) => PrReviewSession,
  ): Promise<PrReviewSession | null> {
    const prev = this.sessionWrites.get(threadId) ?? Promise.resolve();
    const next = prev
      .catch(() => undefined)
      .then(async () => {
        const s = await this.session(threadId);
        if (!s) return null;
        const changed = change(s);
        if (changed !== s) await writeSession(this.dir(threadId), changed);

        return changed;
      });

    this.sessionWrites.set(threadId, next);
    void next
      .catch(() => undefined)
      .then(() => {
        if (this.sessionWrites.get(threadId) === next)
          this.sessionWrites.delete(threadId);
      });

    return next;
  }

  /** Saves where the session's checkout is; the session as saved, or null when it's gone or closing. */
  private async setStage(
    threadId: string,
    stage: PrReviewStage,
    reason?: string,
  ): Promise<PrReviewSession | null> {
    if (!this.live(threadId)) return null;

    return this.editSession(threadId, s => {
      const {checkoutError: _, ...rest} = s;

      return {...rest, stage, ...(reason && {checkoutError: reason})};
    });
  }

  /** Settles once the session's files are checked out (or failed to be) and the runs that follow have started. */
  async whenCheckedOut(threadId: string): Promise<void> {
    await this.checkouts.get(threadId)?.done;
  }

  /** Refuses what needs the session's files on disk while they aren't: the runs read them. */
  private needFiles(session: PrReviewSession): void {
    if (checkedOut(session)) return;
    throw new Error(
      session.stage === 'failed'
        ? 'This PR’s files couldn’t be checked out. Resume tries again.'
        : 'This PR’s files are still being checked out. Try again once they’re there.',
    );
  }

  /**
   * Makes the session the active one: the previous one's running work stops (what it made stays). On its first open
   * its runs start: its guide, its agent review and its diagram. After that nothing re-runs by itself (spec §5): what
   * didn't finish waits for Resume.
   */
  private async activate(threadId: string, first: boolean): Promise<void> {
    if (!this.live(threadId)) return;
    await this.takeFront(threadId);
    if (!this.inFront(threadId)) return;
    const session = await this.mustSession(threadId);
    if (!first && (await this.started(threadId))) return;
    await this.startUnfinished(session);
  }

  /** Whether any of the session's runs ever started: a guide, an agent review or a diagram, made or on its way. */
  private async started(threadId: string): Promise<boolean> {
    if (this.guiding.has(threadId)) return true;
    const review = await readReview(this.dir(threadId));

    return !!(review.guide || review.agentReview || review.prSlots?.diagram);
  }

  /**
   * Resume: puts the session in front and starts only what didn't finish for its head: the guide, an agent review that
   * was stopped, the diagram cut off. What finished, well or not, stays.
   */
  resume(threadId: string): Promise<void> {
    return this.exclusively(threadId, async () => {
      const session = await this.mustSession(threadId);
      if (!this.live(threadId)) throw new Error('This PR review is gone.');
      await this.takeFront(threadId);

      // Its files first: the runs start once they're checked out.
      if (!checkedOut(session)) {
        if (!this.checkouts.has(threadId)) {
          const again = await this.setStage(threadId, 'fetched');
          this.changed(session.projectId);
          if (again) void this.startCheckout(again);
        }

        return;
      }

      await this.startUnfinished(session, true);
    });
  }

  /** Puts the session in front, stopping the previous one's runs. */
  private async takeFront(threadId: string): Promise<void> {
    const previous = this.active;
    this.active = threadId;

    if (previous && previous !== threadId && this.ctx.store.thread(previous))
      await this.cancelRuns(previous);
  }

  /** Stops what a session started after another took its place while it was starting. */
  private async stopIfBehind(threadId: string): Promise<void> {
    if (this.active !== threadId && this.ctx.store.thread(threadId))
      await this.cancelRuns(threadId);
  }

  /** Runs `fn` as the only change starting in the session: an update, a retry, a resume or a regeneration. */
  private async exclusively<T>(
    threadId: string,
    fn: () => Promise<T>,
  ): Promise<T> {
    if (this.changing.has(threadId))
      throw new Error(
        'This review is busy with another change. Try again in a moment.',
      );
    this.changing.add(threadId);

    try {
      return await fn();
    } finally {
      this.changing.delete(threadId);
    }
  }

  /**
   * Starts what the session has no result for and isn't running, while it stays in front: each step checks again, so
   * a session closed or left meanwhile starts nothing more. `exclusive`: called from within `exclusively`.
   */
  private startUnfinished(
    session: PrReviewSession,
    exclusive = false,
  ): Promise<void> {
    const {threadId} = session;
    const pending = this.startingRuns.get(threadId);
    if (pending && !exclusive) return pending;
    // A Resume or regeneration waits for one under way, then starts its own: that one stood back for it.
    const started = (pending ?? Promise.resolve())
      .catch(() => undefined)
      .then(() => this.startUnfinishedNow(session, exclusive))
      .finally(() => {
        if (this.startingRuns.get(threadId) === started)
          this.startingRuns.delete(threadId);
      });

    this.startingRuns.set(threadId, started);

    return started;
  }

  private async startUnfinishedNow(
    session: PrReviewSession,
    exclusive: boolean,
  ): Promise<void> {
    const {threadId, pr} = session;
    // An update or regeneration is under way there; it starts what it needs.
    if (!exclusive && this.changing.has(threadId)) return;
    // Nothing reads the PR's files before they're checked out: the checkout starts the runs when it's done.
    const now = await this.session(threadId);
    if (!now || !checkedOut(now)) return;
    const review = this.ctx.agentReviews.settled(
      await readReview(this.dir(threadId)),
    );

    if (!this.inFront(threadId)) return;

    const run = review.agentReview;
    const needGuide = !review.guide && !this.guiding.has(threadId);
    // A review that ended, well or not, has its result; one stopped or cut off didn't finish.
    // The switches in Settings gate every start made here (open, checkout done, re-activation, Resume); the guide isn't
    // theirs. What the user starts by hand (Retry, Regenerate) runs whatever they say.
    const needReview =
      (!run || run.status === 'stopped') && this.ctx.settings.prAutoReview;

    const needDiagram =
      !slotFinished(review.prSlots?.diagram) &&
      !this.slotRunning(threadId) &&
      this.ctx.settings.prAutoDiagram;

    if (!needGuide && !needReview && !needDiagram) return;
    let changes: Changes;

    try {
      changes = await this.changes(session);
    } catch (err) {
      // The session is there either way; its runs start the next time it's made active.
      log.warn(`Couldn't read what PR #${pr.number} changes`, err);

      return;
    }

    // Another session was made active, or this one closed, while the changes loaded.
    if (!this.inFront(threadId)) return;

    if (!changes.paths.length) {
      log.info(`PR #${pr.number} changes no files; nothing to review.`);

      return;
    }

    if (needGuide) this.startGuide(threadId, changes);

    if (needReview) {
      this.ctx.telemetry.track('agent_review_started', {mode: 'review'});
      await this.ctx.agentReviews
        .start(
          threadId,
          changes.paths,
          changes.fingerprint,
          this.requireWiring().diffs,
          changes.scope,
          {pr: this.reviewerOpts(session)},
        )
        .catch(log.ignore(`Starting PR #${pr.number}'s agent review`));
    }

    if (needDiagram && this.inFront(threadId))
      await this.startDiagram(session, changes).catch(
        log.ignore(`Starting PR #${pr.number}'s diagram`),
      );

    // Starting takes a while (diffs, a thread, the turn): another session may have been selected meanwhile.
    await this.stopIfBehind(threadId);
  }

  private requireWiring(): PrReviewWiring {
    if (!this.wiring) throw new Error('PR reviews aren’t set up.');

    return this.wiring;
  }

  /**
   * The files a session's PR changed, as its runs see them (against the PR's base on origin): what a reported diagram's
   * paths are checked against.
   */
  async changedPaths(threadId: string): Promise<string[]> {
    const session = await this.mustSession(threadId);

    return this.requireWiring().changedPaths(
      threadId,
      prScope(session.pr).base,
    );
  }

  /**
   * Which of `paths` exist at the session's head, what a reported diagram's sources are checked against. Asked of the
   * project's repository, where the PR's commits were fetched, so it holds before the files are checked out; the
   * review worktree's folder when the project has none.
   */
  async existingSources(
    threadId: string,
    paths: readonly string[],
  ): Promise<Set<string>> {
    const session = await this.mustSession(threadId);
    if (paths.length === 0) return new Set();
    const [root] = await this.deps.roots(this.ctx, session.projectId);

    const worktree = this.ctx.store
      .project(session.projectId)
      ?.worktrees?.find(w => w.id === session.worktreeId)?.repos[0]?.path;

    const where = root ?? worktree;
    if (!where) throw new Error("The pull request's repository is gone.");

    return this.deps.existingSources(where, session.pr.headSha, paths);
  }

  private async changes(session: PrReviewSession): Promise<Changes> {
    const w = this.requireWiring();
    const scope = prScope(session.pr);
    const paths = await w.changedPaths(session.threadId, scope.base);
    const loaded = paths.length
      ? await w.diffs(session.threadId, paths, scope)
      : [];

    const fingerprint = diffFingerprint(
      paths.map((p, i) => [p, loaded[i] ?? {error: 'missing'}] as const),
      scope,
    );

    return {scope, paths, loaded, fingerprint};
  }

  private startGuide(threadId: string, changes: Changes): void {
    this.guiding.add(threadId);
    // Why an earlier try failed no longer holds once it's being made again. It goes through the same queue of review
    // writes as the guide, and changes nothing else.
    void this.setGuideError(threadId, undefined).catch(
      log.ignore('Clearing why a PR review guide failed'),
    );

    void this.requireWiring()
      .generateGuide(
        threadId,
        changes.paths,
        changes.fingerprint,
        changes.scope,
      )
      // Made in the background, so the window learns of it here; it already shows the rest as it comes.
      .then(async () => {
        this.guiding.delete(threadId);

        if (!this.live(threadId)) {
          // Closed while it was made: what it saved went into a folder that's gone with the thread.
          if (!this.ctx.store.thread(threadId))
            await rm(this.dir(threadId), {recursive: true, force: true});

          return;
        }

        const review = this.settled(
          threadId,
          this.ctx.agentReviews.settled(await readReview(this.dir(threadId))),
        );

        this.ctx.events.push('reviewChanged', {threadId, review});
      })
      .catch(async (err: unknown) => {
        log.ignore('Making a PR review guide')(err);
        this.guiding.delete(threadId);
        // Code review says why; Resume in the header starts it again.
        await this.setGuideError(
          threadId,
          (err instanceof Error ? err.message : String(err)).slice(0, 2000) ||
            'It failed.',
        ).catch(log.ignore('Saving why a PR review guide failed'));
      })
      .finally(() => this.guiding.delete(threadId));
  }

  /** Saves why the session's guide failed (or clears it) and tells clients of a change; nothing once it's closing. */
  private async setGuideError(threadId: string, reason: string | undefined) {
    if (!this.live(threadId)) return;
    let changed = false;
    const review = await updateReview(this.dir(threadId), prev => {
      if (prev.guideError === reason) return prev;
      changed = true;
      const {guideError: _, ...rest} = prev;

      return reason ? {...rest, guideError: reason} : rest;
    });

    if (changed) this.ctx.events.push('reviewChanged', {threadId, review});
  }

  /** The session's slot runner threads: its diagram's, and any an older build started for another slot. */
  private slotRunners(threadId: string) {
    return this.ctx.store.threads.filter(
      t => t.reviewOf === threadId && t.reviewMode === 'slots',
    );
  }

  private slotRunning(threadId: string): boolean {
    return this.slotRunners(threadId).some(t => this.ctx.threads.running(t.id));
  }

  /** Stops a slot runner if it runs, and deletes its thread (and the pages it made). */
  private async dropRunner(runnerId: string): Promise<void> {
    if (this.ctx.threads.running(runnerId))
      this.ctx.threads.liveSession(runnerId)?.cancel();
    await this.deps
      .deleteThread(this.ctx, runnerId)
      .catch(log.ignore('Deleting a PR slot run'));
  }

  /** Sets the session's diagram slot and tells clients; nothing once the session is closing. */
  private async setDiagram(threadId: string, slot: PrSlot) {
    if (!this.live(threadId)) return;
    const review = await updateReview(this.dir(threadId), prev => ({
      ...prev,
      prSlots: {...prev.prSlots, diagram: slot},
    }));

    this.ctx.events.push('reviewChanged', {threadId, review});
  }

  /** Starts the diagram's run in a new hidden thread, replacing the last one. */
  private async startDiagram(
    session: PrReviewSession,
    loaded?: Changes,
  ): Promise<void> {
    const {store, settings} = this.ctx;
    const {threadId, pr} = session;
    const meta = store.thread(threadId);
    if (!meta || !this.live(threadId))
      throw new Error('This PR review is gone.');
    this.needFiles((await this.session(threadId)) ?? session);
    if (this.slotRunning(threadId))
      throw new Error('The diagram is already being drawn.');

    const model = settings.modelFor(meta.modelId);
    if (!model)
      throw new Error('There is no model to run it with. Add one in Settings.');
    const changes = loaded ?? (await this.changes(session));

    for (const old of this.slotRunners(threadId)) await this.dropRunner(old.id);

    // Closed while the changes loaded or the old run went.
    if (!this.live(threadId)) throw new Error('This PR review is gone.');

    const runner = store.createThread(
      meta.projectId,
      `Diagram: PR #${pr.number}`,
      model.id,
      meta.worktreeId ?? undefined,
      'local',
      {
        ...threadOwnSettings(settings, model.id, meta),
        reviewOf: threadId,
        reviewMode: 'slots',
        prSlot: {kind: 'diagram', isFork: pr.isFork},
        policy: SLOT_RUNNER_POLICY,
        // The diagram only reads: no network (see `prRunNetwork`).
        network: 'off',
        mcpServers: [],
      },
    );

    await this.setDiagram(threadId, {state: 'working', sha: pr.headSha});

    if (!this.live(threadId)) {
      await this.dropRunner(runner.id);

      return;
    }

    const text = diagramPrompt(pr, changes);

    try {
      await this.ctx.startTurn(runner.id, {text, attachments: []});
    } catch (err) {
      await this.dropRunner(runner.id);
      await this.setDiagram(threadId, {
        state: 'failed',
        reason: (err as Error).message.slice(0, 2000),
        sha: pr.headSha,
      });

      throw err;
    }

    this.ctx.broadcastWorkspace();
  }

  /**
   * A session's review as it stands: a slot left working that nothing runs anymore was cut off, and shows as failed so
   * it can be tried again. Only what's shown changes; the saved slot stays working, so making the session active again
   * starts it over.
   */
  settled(threadId: string, review: ReviewState): ReviewState {
    const slots = review.prSlots;
    if (!slots) return review;

    const slot = slots.diagram;
    if (slot?.state !== 'working' || this.slotRunning(threadId)) return review;

    return {
      ...review,
      prSlots: {
        ...slots,
        diagram: {
          ...slot,
          state: 'failed',
          reason: 'Stopped before it finished',
          cutOff: true,
        },
      },
    };
  }

  /**
   * Makes the session's guide, agent review and diagram again, for its head as it is now: what Update left stale.
   * Refused while any of its runs works.
   */
  regenerate(threadId: string): Promise<void> {
    return this.exclusively(threadId, () => this.regenerateNow(threadId));
  }

  private async regenerateNow(threadId: string): Promise<void> {
    const session = await this.mustSession(threadId);
    this.needFiles(session);
    const review = this.ctx.agentReviews.settled(
      await readReview(this.dir(threadId)),
    );

    if (!this.live(threadId)) throw new Error('This PR review is gone.');

    if (this.busy(threadId, review))
      throw new Error(
        'This review is still working. Wait for it to finish, or stop it, then regenerate.',
      );

    const {pr} = session;
    // What it starts is the session in front's, so selecting another PR stops it.
    await this.takeFront(threadId);
    if (!this.inFront(threadId)) return;
    const changes = await this.changes(session);
    if (!changes.paths.length)
      throw new Error(`PR #${pr.number} changes no files.`);
    if (!this.inFront(threadId)) return;

    this.startGuide(threadId, changes);
    this.ctx.telemetry.track('agent_review_started', {mode: 'review'});
    await this.ctx.agentReviews.start(
      threadId,
      changes.paths,
      changes.fingerprint,
      this.requireWiring().diffs,
      changes.scope,
      {pr: this.reviewerOpts(session)},
    );

    if (this.inFront(threadId)) await this.startDiagram(session, changes);
    await this.stopIfBehind(threadId);
  }

  /**
   * Makes one result again for the session's head as it is now: the diagram, when it failed or was cut off, or the
   * agent review, when it failed or was stopped (replacing its findings). Nothing else runs again. Refused while that
   * run is still going.
   */
  retrySlot(
    threadId: string,
    kind: 'diagram' | 'review',
    opts?: PrRetryOptions,
  ): Promise<void> {
    return this.exclusively(threadId, async () => {
      const session = await this.mustSession(threadId);
      if (!this.live(threadId)) throw new Error('This PR review is gone.');
      if (kind === 'review') return this.retryReview(session, opts);
      if (this.slotRunning(threadId))
        throw new Error(
          `The ${kind} is still being made. Wait for it to finish.`,
        );
      // What it starts is the session in front's, so selecting another PR stops it.
      await this.takeFront(threadId);
      if (this.inFront(threadId)) await this.startDiagram(session);
      await this.stopIfBehind(threadId);
    });
  }

  /** Starts the session's agent review again, alone: the guide and the diagram stay as they are. */
  private async retryReview(
    session: PrReviewSession,
    opts?: PrRetryOptions,
  ): Promise<void> {
    const {threadId, pr} = session;
    this.needFiles(session);
    // Runs still starting (an open's, or a checkout's) go first: the review they start would race this one.
    await this.startingRuns.get(threadId)?.catch(() => undefined);
    const review = this.ctx.agentReviews.settled(
      await readReview(this.dir(threadId)),
    );

    if (review.agentReview?.status === 'running')
      throw new Error(
        'The agent review is still running. Wait for it to finish.',
      );

    await this.takeFront(threadId);
    if (!this.inFront(threadId)) return;
    const changes = await this.changes(session);
    if (!changes.paths.length)
      throw new Error(`PR #${pr.number} changes no files.`);
    if (!this.inFront(threadId)) return;

    this.ctx.telemetry.track('agent_review_started', {mode: 'review'});
    await this.ctx.agentReviews.start(
      threadId,
      changes.paths,
      changes.fingerprint,
      this.requireWiring().diffs,
      changes.scope,
      {pr: this.reviewerOpts(session, opts)},
    );

    await this.stopIfBehind(threadId);
  }

  /**
   * What the session's PR reviewer starts with: the PR, and the user's guidelines, read now: those the box sent with
   * `opts`, or else the saved ones (the settings', then the session's project's). Only whether the box's differ from
   * the saved ones is recorded, never their text.
   */
  private reviewerOpts(session: PrReviewSession, opts?: PrRetryOptions) {
    const {settings, store} = this.ctx;
    const saved = {
      all: settings.prReviewGuidelines,
      repo: store.project(session.projectId)?.reviewGuidelines ?? '',
    };

    const used = opts?.guidelines ?? saved;
    const guidelines = guidelinesSection(used.all, used.repo);
    // Compared as sent: an edit of whitespace around the text changes nothing the reviewer reads.
    const edited =
      used.all.trim() !== saved.all.trim() ||
      used.repo.trim() !== saved.repo.trim();

    return {
      isFork: session.pr.isFork,
      headSha: session.pr.headSha,
      ...(guidelines && {guidelines}),
      ...(edited && {editedGuidelines: true}),
    };
  }

  /**
   * Stops what the session has running: its agent review, and its slot runs, whose threads go (a finished one's
   * result, and the pages it made, stay).
   */
  private async cancelRuns(threadId: string): Promise<void> {
    await this.ctx.agentReviews
      .stop(threadId)
      .catch(log.ignore('Stopping a PR review’s agent review'));

    const review = await readReview(this.dir(threadId));

    for (const t of this.slotRunners(threadId)) {
      // One an older build started for a slot there is no more (the video) goes whatever it did.
      const legacy = t.prSlot?.kind !== 'diagram';
      if (
        legacy ||
        this.ctx.threads.running(t.id) ||
        !slotFinished(review.prSlots?.diagram)
      )
        await this.dropRunner(t.id);
    }
  }

  /** Whether any of the session's runs is working: its guide, its agent review or a slot run. */
  private busy(threadId: string, review: ReviewState): boolean {
    const run = review.agentReview;

    return (
      this.guiding.has(threadId) ||
      (run?.status === 'running' &&
        this.ctx.threads.running(run.reviewThreadId)) ||
      this.slotRunning(threadId)
    );
  }

  /** Asks GitHub for the PR's head, keeping it on the session when it moved past the session's. */
  async check(threadId: string): Promise<{latestHeadSha: string | null}> {
    const session = await this.mustSession(threadId);
    const [root] = await this.deps.roots(this.ctx, session.projectId);
    if (!root) return {latestHeadSha: null};
    const sha = await this.deps.headSha(root, session.pr.number);
    if (!sha) return {latestHeadSha: null};
    const latest = sha === session.pr.headSha ? undefined : sha;

    if (latest !== session.latestHeadSha) {
      await this.editSession(threadId, s => {
        const {latestHeadSha: _, ...rest} = s;
        // An update since the session was read moved its head: what's latest is judged against that one.
        const newer = sha === s.pr.headSha ? undefined : sha;

        return newer ? {...rest, latestHeadSha: newer} : rest;
      });

      this.changed(session.projectId);
    }

    return {latestHeadSha: sha};
  }

  /**
   * Moves the session to the PR's head on GitHub: the worktree is reset onto it, and the session and its thread take
   * the new head. What was made stays, stale by its head; comments made on another head need another look.
   */
  update(threadId: string): Promise<PrReviewSession> {
    return this.exclusively(threadId, () => this.updateNow(threadId));
  }

  private async updateNow(threadId: string): Promise<PrReviewSession> {
    const session = await this.mustSession(threadId);
    const before = this.ctx.agentReviews.settled(
      await readReview(this.dir(threadId)),
    );

    if (this.busy(threadId, before))
      throw new Error(
        'This review is still working. Wait for it to finish, or stop it, then update.',
      );

    if (this.checkouts.has(threadId))
      throw new Error(
        'This PR’s files are still being checked out. Update once they’re there.',
      );

    const [root] = await this.deps.roots(this.ctx, session.projectId);
    if (!root)
      throw new Error("None of this project's folders is a git repository.");
    const asked = await this.deps.inspect(root, session.pr.number);
    // As on open: the head is the commit now checked out, not what GitHub said a moment before.
    const headSha = await this.deps
      .updateWorktree(this.ctx, session.projectId, session.worktreeId, asked)
      .catch(async (err: unknown) => {
        // The reset may have stopped part way, leaving a tree that's neither head: no run starts on it, and Retry
        // checks the files out again.
        await this.setStage(
          threadId,
          'failed',
          `The update failed: ${(err instanceof Error ? err.message : String(err)).slice(0, 1900) || 'it failed.'}`,
        ).catch(log.ignore('Marking a failed PR review update'));

        this.changed(session.projectId);
        throw err;
      });

    const pr = {...asked, headSha: headSha || asked.headSha};

    // The update checks out the new head's files too, so a checkout that failed or was cut off is done with.
    const saved = await this.editSession(threadId, s => {
      const {latestHeadSha: _, checkoutError: _e, ...rest} = s;

      return {...rest, pr, stage: 'ready'};
    });

    if (!saved) throw new Error('This PR review is gone.');
    const next = saved;
    this.ctx.store.updateThread(threadId, {
      prReview: {prNumber: pr.number, headSha: pr.headSha},
    });

    // Runs built before this stamp the old head; the next one is built again.
    for (const t of this.slotRunners(threadId))
      this.ctx.threads.invalidate(t.id);

    // Done may have begun meanwhile: nothing's written into the folder it deletes.
    if (!this.live(threadId)) throw new Error('This PR review is gone.');
    const review = await updateReview(this.dir(threadId), prev => ({
      ...prev,
      comments: prev.comments.map(c =>
        c.sha && c.sha !== pr.headSha ? {...c, recheck: true} : c,
      ),
    }));

    this.ctx.events.push('reviewChanged', {threadId, review});
    this.changed(session.projectId);

    return next;
  }

  /**
   * Ends the session: its runs stop, and its threads, worktree and everything made for it go. From the start nothing
   * new starts in it, whatever was on its way. The worktree goes first: when it can't, the session stays, so Done can
   * be tried again, rather than leave a checkout of the PR's code nothing points at.
   */
  async close(threadId: string): Promise<void> {
    const meta = this.ctx.store.thread(threadId);
    if (!meta?.prReview || meta.reviewOf) return;
    if (this.closing.has(threadId))
      throw new Error('This PR review is already being closed.');
    this.closing.add(threadId);
    if (this.active === threadId) this.active = null;

    try {
      const session = await this.session(threadId);
      // A checkout still running is stopped and waited for, so the worktree it was filling goes whole. What would
      // follow it starts nothing in a session that's closing.
      const checkout = this.checkouts.get(threadId);

      if (checkout) {
        checkout.abort.abort();
        await checkout.git;
      }

      await this.ctx.agentReviews
        .stop(threadId)
        .catch(log.ignore('Stopping a PR review’s agent review'));

      for (const t of this.slotRunners(threadId)) await this.dropRunner(t.id);
      const worktreeId = session?.worktreeId ?? meta.worktreeId;
      if (worktreeId)
        await this.deps.removeWorktree(this.ctx, meta.projectId, worktreeId);
      // Its reviewer threads go with it (see `destroyThread`).
      await this.deps.deleteThread(this.ctx, threadId);
      // A report that was already writing when Done began lands after the folder went, and would make it again with
      // the PR's content: it's waited for, and what it left goes. Nothing new is written once closing (see `accepting`).
      await reviewWritesSettled(this.dir(threadId));
      await rm(this.dir(threadId), {recursive: true, force: true});
    } finally {
      this.closing.delete(threadId);
    }

    this.guiding.delete(threadId);
    this.ctx.telemetry.track('pr_review_closed', {});
    this.changed(meta.projectId);
  }

  /**
   * Follows slot runner threads: a turn that ends without reporting its slot ends it as failed, saying why. A stopped
   * one stays working, so making its session active again starts it over.
   */
  onThreadEvent(threadId: string, event: CoreEvent): void {
    if (event.type !== 'turn.finished') return;
    const meta = this.ctx.store.thread(threadId);
    if (meta?.reviewMode !== 'slots' || !meta.reviewOf || !meta.prSlot) return;
    if (event.status === 'cancelled' || event.status === 'interrupted') return;
    // A runner an older build started for another slot (the video) has nothing to end.
    if (meta.prSlot.kind !== 'diagram') return;
    const sessionId = meta.reviewOf;
    // Asked right before the write: Done may be closing it (see `accepting`).
    if (!this.live(sessionId)) return;

    const reason =
      event.status === 'completed'
        ? 'It ended without saying how it went.'
        : (event.error ?? 'The run failed.');

    void updateReview(this.dir(sessionId), prev => {
      const slot = prev.prSlots?.diagram;
      if (slot?.state !== 'working') return prev;

      return {
        ...prev,
        prSlots: {
          ...prev.prSlots,
          diagram: {...slot, state: 'failed', reason: reason.slice(0, 2000)},
        },
      };
    })
      .then(review =>
        this.ctx.events.push('reviewChanged', {threadId: sessionId, review}),
      )
      .catch(log.ignore('Ending a PR slot run'));
  }

  private changed(projectId: string): void {
    this.ctx.events.push('prReviewsChanged', {projectId});
    this.ctx.broadcastWorkspace();
  }
}

function changedFiles(changes: Changes): string {
  return `Changed files (against ${changes.scope.base}):\n${changes.paths.join('\n')}`;
}

/**
 * How the diagram run maps a PR (spec §8): runtime components and one hop of neighbours, not files; every link says
 * what happens; flows are user journeys. The pr-review skill says the same at more length.
 */
const DIAGRAM_METHOD = `Draw the parts of the running system this PR touches and how they talk, for a reviewer: components and flows, not a map of files. You can read, list and search files; use search to find call sites, routes, registrations and where things are stored.
1. Start from the changed files and find what each is part of at runtime: the route, view, service, job or store it belongs to. Name the role, not the file.
2. Go at most one hop out from each changed component along call sites (who calls it; what it calls, reads or writes), and include those unchanged neighbours as change "context". If that doesn't reach an actor or a store, stop anyway: not the whole application.
3. One component may stand for many files; a single file is a component only when it is one at runtime. Tests, fixtures and config are evidence: cite them under the component they exercise, or leave them out. A migration belongs to its store.
4. Every link says what happens: an action or protocol. Use boundaries only where a real runtime or trust edge exists (the browser, a process, a separate service), never for a folder or package.
5. Add zero to four flows, named for the user journeys the PR changes, each as its links in order; zero when the PR changes no user journey (a refactor, an internal job). Mark a step async when the caller doesn't wait. For a call whose answer matters (data, an id, an error), add a return step right after the callee's work (kind "return", along the link the other way), labelled with what comes back, e.g. \`200 · comparisonId\`. Returns you leave out are drawn automatically. Give each other step a short label too, such as "POST /comparisons".
6. Cite sources (path and line) as you read; never invent a component from a folder or package name.
Labels:
- For editor-ui view → REST controller → service → database. Good components: "Agent sessions UI" (sublabel "Vue · editor-ui"), "Agents REST controller" (sublabel "REST /rest/agents"), "Agent session service", "Postgres". Bad: "AgentSessions.vue", "agents.controller.ts", "src/services", "packages/cli".
- Without a UI. Good components: "Webhook trigger node" → "Execution queue (Bull)" → "Worker". Bad: "Webhook.node.ts".
- Good links: "REST GET /rest/agents", "SQL insert", "enqueue", "emit event". Bad: "imports", "uses", "calls", or no label.
Before reporting, check: would a reviewer recognise each box as a running part of n8n? Does every link say what happens? Is any box just one changed file?`;

/** The diagram run's message: map the PR as components and flows. */
export function diagramPrompt(pr: PrDetails, changes: Changes): string {
  return [
    `Load the pr-review skill and follow it. Read the diff below, then the code around it, and report one diagram of what this pull request changes with ${REPORT_PR_DIAGRAM}.`,
    DIAGRAM_METHOD,
    `${REPORT_PR_DIAGRAM}'s result says what it stored, what it dropped and any warnings, such as components that look like files or no context. When they matter, fix the diagram and report it once more.`,
    `When you can't make the diagram, say so with ${REPORT_PR_SLOT}, with the reason.`,
    prBlock(pr),
    changedFiles(changes),
    `<diff>\n${diffText(changes.paths, changes.loaded)}\n</diff>`,
  ].join('\n\n');
}
