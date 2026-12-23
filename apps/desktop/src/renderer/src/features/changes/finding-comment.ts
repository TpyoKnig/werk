import {P_LEVELS} from '@n8n-werk/protocol/host-api/pr-review';
import type {ReviewFinding} from '@n8n-werk/protocol/host-api/review';

const isPLevel = (s: string): s is keyof typeof P_LEVELS => s in P_LEVELS;

/**
 * The words of the pending comment a finding becomes when it's added, which the user can edit before it goes out. A PR
 * review's finding starts with its Conventional Comments label in bold (`**blocker:** title`), then its
 * comment; a chat thread's agent review's reads as one line for the agent. A suggested change follows either way.
 */
export function findingCommentText(
  f: Pick<ReviewFinding, 'severity' | 'title' | 'comment' | 'suggestion'>,
): string {
  const suggestion = f.suggestion
    ? `\n\nSuggested change:\n\`\`\`\n${f.suggestion}\n\`\`\``
    : '';

  if (isPLevel(f.severity))
    return `**${P_LEVELS[f.severity].tag}:** ${f.title}\n\n${f.comment}${suggestion}`;

  return `${f.title}. ${f.comment}${suggestion}`;
}
