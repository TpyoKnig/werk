import type {AppContext} from '../app-context';
import type {Handlers} from '../dispatcher';

type PrReviewHandlers = Pick<
  Handlers,
  | 'listPrReviews'
  | 'getPrDetails'
  | 'getPrFiles'
  | 'openPrReview'
  | 'checkPrReview'
  | 'updatePrReview'
  | 'regeneratePrReview'
  | 'resumePrReview'
  | 'retryPrSlot'
  | 'closePrReview'
>;

/** PR Review mode's sessions (see `PrReviews`). */
export function prReviewHandlers(ctx: AppContext): PrReviewHandlers {
  const s = ctx.prReviews;

  return {
    listPrReviews: projectId => s.list(projectId),
    getPrDetails: (projectId, prNumber) => s.details(projectId, prNumber),
    getPrFiles: (projectId, prNumber) => s.files(projectId, prNumber),
    openPrReview: (projectId, prNumber) => s.open(projectId, prNumber),
    checkPrReview: threadId => s.check(threadId),
    updatePrReview: threadId => s.update(threadId),
    regeneratePrReview: threadId => s.regenerate(threadId),
    resumePrReview: threadId => s.resume(threadId),
    retryPrSlot: (threadId, slot, opts) => s.retrySlot(threadId, slot, opts),
    closePrReview: threadId => s.close(threadId),
  };
}
