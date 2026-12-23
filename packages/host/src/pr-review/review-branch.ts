/** Every review's branch starts with this; PR Review mode owns them, so they're never offered to the user. */
const REVIEW_BRANCH_PREFIX = 'werk-review/';

/** The branch a review's worktree is on; its own name, so it never collides with a branch the user has. */
export const reviewBranch = (prNumber: number): string =>
  `${REVIEW_BRANCH_PREFIX}pr-${prNumber}`;

/**
 * Whether a branch is one PR Review mode made: `werk-review/pr-N` as a local branch, or as the remote-tracking ref an
 * update fetches to. Once both exist git's short names turn ambiguous and come out as `heads/werk-review/pr-N`, so
 * that form counts too. Lists of branches shown to the user leave these out.
 */
export const isReviewBranch = (name: string): boolean =>
  name.replace(/^(heads|remotes)\//, '').startsWith(REVIEW_BRANCH_PREFIX);
