/**
 * Whether a thread stays out of the user's lists: an agent reviewer's, or the one a PR review runs in. Checks that mean
 * "this is an agent reviewer" (its tools, its session) test `reviewOf` itself.
 */
export const isHiddenThread = (meta: {
  reviewOf?: string;
  prReview?: unknown;
}): boolean => Boolean(meta.reviewOf || meta.prReview);
