import type {PermissionRule} from '@n8n-werk/protocol';

/** The answers an approval card offers: this once, from now on (when it has rules to save), or no. */
export type ApprovalChoice = 'allow' | 'always' | 'reject';

/** What a choice sends to the agent: `note` only with a no, `remember` only with Always allow. */
export interface ApprovalReply {
  approved: boolean;
  note?: string;
  remember?: PermissionRule[];
}

/**
 * What a card's choice sends. Always allow saves the rules ticked in `picked`: the only one a card with one rule
 * offers, or those the user kept of several. The note goes with a Reject alone, as what the agent should do instead.
 */
export function approvalReply(
  choice: ApprovalChoice,
  {
    rules,
    picked,
    note,
  }: {
    rules: readonly PermissionRule[];
    picked: readonly boolean[];
    note: string;
  },
): ApprovalReply {
  if (choice === 'reject') {
    const text = note.trim();

    return text ? {approved: false, note: text} : {approved: false};
  }

  if (choice === 'allow') return {approved: true};

  return {approved: true, remember: rules.filter((_, i) => picked[i])};
}

/**
 * Which rules start ticked when Always allow is chosen: all of them. A card with several (one per command in a chain,
 * e.g. `pnpm build && git push`) lists them for the user to untick what they'd rather be asked about again.
 */
export const initialPicks = (rules: readonly PermissionRule[]): boolean[] =>
  rules.map(() => true);
