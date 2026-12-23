import type {
  BranchPr,
  BranchStatus,
  RepoBranchStatus,
  Worktree,
} from '@n8n-werk/protocol/host-api/types';

/** A branch, as a caption on its own line under a place's name. */
export const BRANCH_LINE =
  'flex max-w-full min-w-0 items-center gap-1 self-start type-caption leading-4';

/**
 * A place row's own icon as a button that opens its picker. A little wider than the 16px icon column it sits in, with
 * the overhang taken back by negative margins, so its hover fill has room without moving the name.
 */
export const PLACE_ICON_BUTTON =
  '-mx-0.5 flex size-5 shrink-0 cursor-pointer items-center justify-center rounded-(--radius-xs) text-inherit hover:bg-hairline-soft hover:text-ink focus-visible:outline-2 focus-visible:outline-focus-ring disabled:cursor-default data-popup-open:bg-hairline-soft data-popup-open:text-ink';

/** A repository's folder name, from its path. */
export const repoName = (r: {path: string}): string =>
  r.path.split(/[\\/]/).filter(Boolean).pop() ?? r.path;

/** A folder as the user would type it in a terminal, with the home folder as ~. */
export const displayPath = (path: string): string =>
  path.replace(/^(\/Users\/[^/]+|\/home\/[^/]+|[A-Za-z]:\\Users\\[^\\]+)/, '~');

/** A repository's state as a tooltip line, e.g. "rokura: feat/x, 3 ahead, 2 uncommitted". */
export const repoLine = (r: RepoBranchStatus): string =>
  [
    `${r.name}: ${r.branch ?? 'detached HEAD'}`,
    r.ahead ? `${r.ahead} ahead` : '',
    r.dirty ? `${r.dirty} uncommitted` : '',
  ]
    .filter(Boolean)
    .join(', ');

/** A worktree's branches, each once: one per repository, usually all the same. */
export const branchesOf = (w: Worktree): string =>
  [...new Set(w.repos.map(r => r.branch))].join(', ');

/** Files conflict, or a merge or rebase waits to be finished. */
export const hasConflicts = (s: BranchStatus): boolean =>
  s.conflicts > 0 || s.unfinished;

/** Why a worktree is finished and moved into Closed. */
export type WorktreeFinished = 'merged' | 'closed' | 'deleted';

/** Whether a worktree is finished: its folder was deleted on disk, its branch/PR was merged, or its PR was closed. */
export function worktreeFinished(
  worktree: Worktree,
  ws: BranchStatus | undefined,
  pr: BranchPr | null | undefined,
  hasThreads: boolean,
): WorktreeFinished | null {
  if (ws?.missing) return 'deleted';
  const repo = worktree.repos[0];
  const base = repo?.baseBranch ?? null;
  const branch = repo?.branch ?? null;
  // A branch's own remote ref (e.g. origin/<branch>) is not a merge base: ahead === 0 only means pushed.
  const selfRemoteBase =
    !!base && !!branch && (base === branch || base === `origin/${branch}`);

  const prOpen = pr?.state === 'open' || pr?.state === 'draft';
  const clean = !ws || (ws.dirty === 0 && !hasConflicts(ws));
  const localMerged =
    !!base &&
    !selfRemoteBase &&
    !prOpen &&
    !!ws &&
    !ws.missing &&
    !!ws.movedFromBase &&
    ws.ahead === 0 &&
    clean &&
    hasThreads;

  // A PR that ended before the worktree was made belongs to earlier work on the branch.
  const prEndedHere = pr?.closedAt == null || pr.closedAt >= worktree.createdAt;

  if (localMerged || (pr?.state === 'merged' && prEndedHere)) return 'merged';
  if (pr?.state === 'closed' && prEndedHere) return 'closed';

  return null;
}
