/**
 * Whether a thread stays out of the user's lists, home, search and attention: an agent review's, or the one a PR review
 * runs in. Places that mean "this is an agent review" (its header, its parent link) test `reviewOf` itself.
 */
export const isHiddenThread = (t: {
  reviewOf?: string;
  prReview?: unknown;
}): boolean => Boolean(t.reviewOf || t.prReview);
