import {z} from 'zod';

/** The pull request a PR Review session is about, as GitHub reports it. */
export const PrDetails = z.object({
  number: z.number().int().min(1),
  title: z.string().max(1000),
  author: z.string().max(200),
  url: z.string().max(2000),
  headRefName: z.string().max(500),
  baseRefName: z.string().max(500),
  headSha: z.string().max(64),
  body: z.string().max(200_000),
  /** From a fork, so its code is untrusted: nothing of it runs without a click. */
  isFork: z.boolean(),
});
export type PrDetails = z.infer<typeof PrDetails>;

/** One file a PR changes, as GitHub counts it. */
export const PrFile = z.object({
  path: z.string().max(4096),
  additions: z.number().int().min(0),
  deletions: z.number().int().min(0),
});
export type PrFile = z.infer<typeof PrFile>;

/**
 * What PR Review shows of a PR before its session is ready: its details, whether it's a draft, and the files it changes
 * as GitHub lists them (GitHub gives the first hundred).
 */
export const PrOverview = PrDetails.extend({
  isDraft: z.boolean(),
  files: z.array(PrFile).max(3000),
});
export type PrOverview = z.infer<typeof PrOverview>;

/** Most files GitHub lists for a PR: its pulls/N/files endpoint stops at 3000. */
export const PR_FILES_MAX = 3000;
/** The longest patch kept for one file; GitHub leaves out bigger ones itself, and the local diff shows them. */
export const PR_PATCH_MAX = 1_000_000;
/** The most patch text kept for one PR, in all: past it, files come without their patch, and the local diff shows them. */
export const PR_PATCHES_TOTAL_MAX = 8_000_000;

/**
 * One file a PR changes with its patch, as GitHub's pulls/N/files gives it: what Code review shows before the local
 * diff loads. `patch` is GitHub's unified diff hunks, untrusted text; it's missing for a binary file or one too big.
 */
export const PrPatchFile = z.object({
  filename: z.string().max(4096),
  status: z.enum([
    'added',
    'removed',
    'modified',
    'renamed',
    'copied',
    'changed',
    'unchanged',
  ]),
  additions: z.number().int().min(0),
  deletions: z.number().int().min(0),
  previous_filename: z.string().max(4096).optional(),
  patch: z.string().max(PR_PATCH_MAX).optional(),
});
export type PrPatchFile = z.infer<typeof PrPatchFile>;

/**
 * A PR's files with their patches, and the head commit GitHub read them at (null when it can't be told, or changed
 * between pages): a patch is shown for that head only.
 */
export interface PrPatchFiles {
  headSha: string | null;
  files: PrPatchFile[];
}

/**
 * Where a session's checkout is. `fetched`: the PR's commits are in, so its diff, comments and Submit work, while its
 * files are checked out in the background. `ready`: the files are on disk, so the runs that read them can start.
 * `failed`: the checkout failed (`checkoutError` says why); Resume tries it again.
 */
export const PrReviewStage = z.enum(['fetched', 'ready', 'failed']);
export type PrReviewStage = z.infer<typeof PrReviewStage>;

/** A PR Review session: the hidden thread and worktree made for one PR. */
export const PrReviewSession = z.object({
  threadId: z.string(),
  projectId: z.string(),
  worktreeId: z.string(),
  pr: PrDetails,
  openedAt: z.number(),
  /** The PR's head as of the last check, when it moved past `pr.headSha`. */
  latestHeadSha: z.string().optional(),
  /** Where its checkout is; a session saved before stages were kept has its files on disk: `ready`. */
  stage: PrReviewStage.optional(),
  /** Why the checkout failed, when `stage` is `failed`. */
  checkoutError: z.string().max(2000).optional(),
  /**
   * Whether a checkout is running for it now, as the host lists it; never saved. `fetched` with none running was cut
   * off, and Resume starts it again.
   */
  checkingOut: z.boolean().optional(),
});
export type PrReviewSession = z.infer<typeof PrReviewSession>;

/**
 * The P levels of a PR review finding, named as Conventional Comments (conventionalcomments.org) name them, with what
 * each means for the reader. `tag` is the label a finding's comment on GitHub starts with. The stored codes stay P0-P3.
 */
export const P_LEVELS: Record<
  'P0' | 'P1' | 'P2' | 'P3',
  {label: string; tag: string; meaning: string}
> = {
  P0: {
    label: 'Blocker',
    tag: 'blocker',
    meaning:
      "Breaks something or is unsafe: data loss, security hole, crash. Don't merge.",
  },
  P1: {
    label: 'Issue',
    tag: 'issue',
    meaning: 'A real bug or a missing case. Fix before merging.',
  },
  P2: {
    label: 'Suggestion',
    tag: 'suggestion',
    meaning: 'Design, readability or test gap. Worth fixing, not blocking.',
  },
  P3: {
    label: 'Nitpick',
    tag: 'nitpick',
    meaning: 'Style or naming. Take it or leave it.',
  },
};

/**
 * What a retry of a PR review's agent review may carry: the guidelines from the Code review tab's box, for that run
 * only. Without it, the run reads the saved ones.
 */
export const PrRetryOptions = z.strictObject({
  guidelines: z.strictObject({
    all: z.string().max(4000),
    repo: z.string().max(4000),
  }),
});
export type PrRetryOptions = z.infer<typeof PrRetryOptions>;
