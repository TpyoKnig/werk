import {
  type AppProposal,
  describeProposal,
  type MemoryScope,
} from '@n8n-werk/protocol';
import {useState} from 'react';

import {
  AlertIcon,
  BrainIcon,
  CheckIcon,
  SpinnerIcon,
  XIcon,
} from '@/components/icons';
import {type ProposalCardProps, ProposalNote} from '@/components/proposal-card';
import {Button} from '@/components/ui/button';
import {CARD_TARGET, cardAnswerTarget} from '@/features/vim/nav-targets';
import {VimKeyHint} from '@/features/vim/vim-key-hint';

type MemoryProposal = Extract<AppProposal, {domain: 'memory'}>;

const scopeLabel = (scope: MemoryScope) =>
  scope.kind === 'user'
    ? 'Your memory'
    : scope.kind === 'repo'
      ? scope.remote
      : scope.kind === 'system'
        ? `${scope.name} (shared)`
        : 'This workspace';

/**
 * Something the agent wants to remember, change or forget. The user can reword a new or changed entry, and move a
 * new one between their own memory and the project's, before approving it.
 */
export function MemoryProposalCard({
  proposal,
  status,
  result,
  onAnswer,
}: ProposalCardProps<MemoryProposal>) {
  const {change} = proposal;
  const initial =
    change.kind === 'remove'
      ? ''
      : (change.fields.text ?? proposal.current ?? '');

  const [text, setText] = useState(initial);
  const [toUser, setToUser] = useState(proposal.scope.kind === 'user');
  const [projectScope] = useState<MemoryScope>(
    proposal.scope.kind === 'user' ? {kind: 'user'} : proposal.scope,
  );

  const [busy, setBusy] = useState(false);

  if (status === 'rejected')
    return (
      <ProposalNote icon={<XIcon size={12} />}>
        Declined: {describeProposal(proposal)}
      </ProposalNote>
    );

  if (status === 'approved') {
    if (result?.status === 'error')
      return (
        <ProposalNote icon={<AlertIcon size={12} />}>
          Didn't save: {result.summary}
        </ProposalNote>
      );

    return (
      <ProposalNote
        icon={
          result?.status === 'running' ? (
            <SpinnerIcon size={12} />
          ) : (
            <CheckIcon size={12} />
          )
        }
      >
        {describeProposal(proposal)}
      </ProposalNote>
    );
  }

  const editable = change.kind !== 'remove';
  // Only a new entry can move: user ↔ the project scope it was proposed for (or the project's, when it began as the user's).
  const movable = change.kind === 'add' && proposal.scope.kind !== 'user';

  const revised = (): MemoryProposal | undefined => {
    const scope: MemoryScope = toUser ? {kind: 'user'} : projectScope;
    const trimmed = text.trim();
    if (change.kind === 'remove') return undefined;
    if (trimmed === initial && scope.kind === proposal.scope.kind)
      return undefined;

    return {
      ...proposal,
      scope,
      change: {...change, fields: {...change.fields, text: trimmed}},
    } as MemoryProposal;
  };

  const answer = async (approved: boolean) => {
    setBusy(true);
    await onAnswer(approved, approved ? revised() : undefined).catch(() =>
      setBusy(false),
    );
  };

  const title =
    change.kind === 'add'
      ? 'Remember this?'
      : change.kind === 'update'
        ? 'Change this memory?'
        : 'Forget this?';

  // Laid out like the subagents card: a header line, the entry in an inset panel, then the decision.
  return (
    <div
      {...CARD_TARGET}
      className="overflow-hidden rounded-[16px] border border-hairline bg-surface-card"
    >
      <div className="flex items-center gap-2 px-4 pt-2.5 pb-2 type-small font-medium text-ink">
        <BrainIcon size={14} className="text-muted-ink" />
        {title}
        <span className="type-caption font-normal text-muted-ink">
          · {scopeLabel(toUser ? {kind: 'user'} : proposal.scope)}
        </span>
      </div>
      <div className="mx-2 flex flex-col gap-1.5 rounded-[12px] border border-hairline-soft bg-surface px-3 py-2.5">
        {change.kind !== 'add' && proposal.current && (
          <p className="type-small text-muted-ink line-through decoration-muted-ink/50">
            {proposal.current}
          </p>
        )}
        {editable && (
          <textarea
            aria-label="Memory"
            value={text}
            onChange={e => setText(e.target.value)}
            maxLength={500}
            rows={2}
            disabled={busy}
            className="field-sizing-content min-h-6 w-full resize-none bg-transparent type-small font-medium text-ink outline-none placeholder:text-muted-soft disabled:opacity-60"
          />
        )}
        {proposal.reason && (
          <p className="type-caption text-muted-ink">{proposal.reason}</p>
        )}
      </div>
      <div className="flex items-center gap-2 px-4 py-2">
        {movable && (
          <label className="flex items-center gap-1.5 type-caption text-muted-ink">
            <input
              type="checkbox"
              checked={toUser}
              onChange={e => setToUser(e.target.checked)}
              disabled={busy}
            />
            Keep for all my workspaces
          </label>
        )}
        <div className="ml-auto flex shrink-0 items-center gap-2">
          <Button
            size="sm"
            variant="outline"
            {...cardAnswerTarget('reject')}
            onClick={() => void answer(false)}
            disabled={busy}
          >
            Cancel
            <VimKeyHint command="card.reject" />
          </Button>
          <Button
            size="sm"
            variant={change.kind === 'remove' ? 'destructive' : 'default'}
            {...cardAnswerTarget('allow')}
            onClick={() => void answer(true)}
            disabled={busy || (editable && !text.trim())}
          >
            {busy && <SpinnerIcon size={13} />}
            {change.kind === 'remove' ? 'Forget' : 'Remember'}
            <VimKeyHint command="card.allow" />
          </Button>
        </div>
      </div>
    </div>
  );
}
