import type {
  PostPrReviewInput,
  SharedChoice,
} from '@n8n-werk/protocol/host-api/inputs';
import type {
  AgentStaging,
  BranchLog,
  BranchPr,
  ChangeStage,
  DiffScope,
  FileDiff,
  GitState,
  PostPrReviewResult,
  SharedFile,
  StagedChange,
  UnstagedChange,
} from '@n8n-werk/protocol/host-api/types';

/**
 * The changes bar's git work for one thread, wherever the thread runs: in a checkout on this computer that other
 * threads may share ({@link LocalThreadGit}), or alone in its cloud box ({@link CloudThreadGit}). Paths are as the
 * agent wrote them.
 */
export interface ThreadGit {
  /** Whether the files are committed and pushed. */
  state(paths: string[]): Promise<GitState>;
  /** Commits the files, those other threads changed too as `choice` says; throws when there's nothing to commit. */
  commit(
    paths: string[],
    message: string,
    choice: SharedChoice,
  ): Promise<GitState>;
  /** The files other threads in the same checkout changed too. */
  shared(paths: string[]): Promise<SharedFile[]>;
  /** Stages what a commit of the files would take, for the agent to commit; see the stageForAgent handler. */
  stage(
    paths: string[],
    choice: SharedChoice,
    others: 'include' | 'unstage' | undefined,
  ): Promise<AgentStaging>;
  /** Pushes every repository with commits to push. */
  push(paths: string[]): Promise<GitState>;
  /** Pulls every repository whose branch tracks a remote one; see the pullChanges handler. */
  pull(paths: string[]): Promise<GitState>;
  /** Puts the files back as HEAD has them, or with 'unstaged' as the index has them; returns those it left alone. */
  discard(paths: string[], stage?: 'unstaged'): Promise<string[]>;
  /** The branch of the thread's first repository and its latest commits, against `base` when given; null when there's none to show. */
  branchLog(base?: string, prTarget?: string): Promise<BranchLog | null>;
  /** The pull request opened from that branch; null when there's none or it can't be told. */
  branchPr(): Promise<BranchPr | null>;
  /** Posts a pull request review (summary + inline comments) to GitHub. */
  postPrReview(input: PostPrReviewInput): Promise<PostPrReviewResult>;
  /** What's in the real index of each repository, the thread's own files named as `paths` names them. */
  staged(paths: string[]): Promise<StagedChange[]>;
  /** What git hasn't staged, untracked files included, named like {@link staged}. */
  unstaged(paths: string[]): Promise<UnstagedChange[]>;
  /** Stages the files, deletions included, in the real index. */
  stagePaths(paths: string[]): Promise<void>;
  /** Takes the files out of the real index, leaving their changes on disk. */
  unstagePaths(paths: string[]): Promise<void>;
  /** Commits whatever is staged in each repository, as a plain `git commit` does; throws when nothing is. */
  commitStaged(message: string): Promise<void>;
  /** A file against HEAD; with a stage, its staged change (HEAD to the index), the rest (the index to disk), or with 'branch' what the branch committed since it left `base`. */
  diff(path: string, stage?: ChangeStage, base?: string): Promise<FileDiff>;
  /** {@link diff} for many files, in order; a file that fails gets its error instead. */
  diffs(
    paths: string[],
    scope?: DiffScope,
  ): Promise<(FileDiff | {error: string})[]>;
}

/** How many files' diffs are worked out at once. */
export const DIFF_CONCURRENCY = 8;

export function asError(err: unknown): {error: string} {
  return {error: err instanceof Error ? err.message : String(err)};
}
