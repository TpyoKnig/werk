import type {PostPrReviewInput} from '@n8n-werk/protocol/host-api/inputs';

import type {ReviewComment} from './review';

/**
 * A thread's review comments as GitHub takes them: each on the lines it covers, a range from its first line when it
 * spans several. The host checks each against the PR's diff before posting.
 */
export function onTheirLines(comments: ReviewComment[]): {
  comments: PostPrReviewInput['comments'];
  body: string;
  sent: string[];
} {
  return {
    comments: comments.map(c => ({
      path: c.path,
      side: c.side === 'old' ? 'LEFT' : 'RIGHT',
      line: c.endLine,
      ...(c.startLine < c.endLine ? {startLine: c.startLine} : {}),
      body: c.text,
    })),
    body: '',
    sent: comments.map(c => c.id),
  };
}
