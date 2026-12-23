import type {AppProposal} from '@n8n-werk/protocol';
import {useState} from 'react';

import {CheckIcon, SpinnerIcon, XIcon} from '@/components/icons';
import type {ProposalCardProps} from '@/components/proposal-card';
import {Button} from '@/components/ui/button';
import {CARD_TARGET, cardAnswerTarget} from '@/features/vim/nav-targets';
import {VimKeyHint} from '@/features/vim/vim-key-hint';
import {focusArrived} from '@/lib/focus';
import {cn} from '@/lib/utils';

import {BotFace} from './bot-face';
import {useBots} from './use-bots';

type BotProposal = Extract<AppProposal, {domain: 'bot'}>;

/**
 * A bot offers to make another bot, or to change its own settings. Laid out like the approval and subagents cards: a
 * header line saying what it asks, each setting in an inset panel (with what it was, for a change), then the decision.
 * Once answered the card stays, with how it went in the header.
 */
export function BotProposalCard({
  proposal,
  status,
  result,
  onAnswer,
}: ProposalCardProps<BotProposal>) {
  const [busy, setBusy] = useState(false);
  const [note, setNote] = useState('');
  const view = useBots();
  const creating = proposal.action === 'create';
  const pending = status === 'pending';
  const existing = !creating
    ? view?.bots.find(b => b.id === proposal.botId)
    : view?.bots.find(b => b.name === proposal.name);

  const answer = async (approved: boolean) => {
    setBusy(true);
    await onAnswer(
      approved,
      undefined,
      approved ? undefined : note.trim() || undefined,
    ).catch(() => setBusy(false));
  };

  const title = pending
    ? creating
      ? `Make a new bot, ${proposal.name}?`
      : `Change ${proposal.name}'s settings?`
    : creating
      ? `New bot: ${proposal.name}`
      : `${proposal.name}'s settings`;

  const failed = status === 'approved' && result?.status === 'error';
  const why = failed
    ? `Didn't apply${result?.summary ? `: ${result.summary}` : '.'}`
    : [
        proposal.reason,
        proposal.sensitive &&
          'This changes what it may reach or do without asking.',
      ]
        .filter(Boolean)
        .join(' ');

  return (
    <div
      {...(pending && CARD_TARGET)}
      className={cn(
        'overflow-hidden rounded-[16px] border border-hairline bg-surface-card',
        status === 'rejected' && 'opacity-65',
      )}
    >
      <div className="flex items-start gap-2 px-4 pt-2.5 pb-2 type-small text-ink">
        <span className="flex h-5 shrink-0 items-center">
          <BotFace
            face={proposal.input.face ?? existing?.face}
            shape={proposal.input.shape ?? existing?.shape}
            size={16}
            seed={proposal.name}
          />
        </span>
        <span className="flex min-w-0 flex-1 flex-col gap-0.5">
          <span className="min-w-0 truncate leading-5 font-medium">
            {title}
          </span>
          {why && (
            <span
              className={cn(
                'type-caption text-pretty',
                failed ? 'text-warning-ink' : 'text-muted-ink',
              )}
            >
              {why}
            </span>
          )}
        </span>
        {!pending && (
          <Outcome
            state={
              status === 'rejected'
                ? 'rejected'
                : result?.status === 'running'
                  ? 'running'
                  : failed
                    ? 'failed'
                    : 'done'
            }
            creating={creating}
          />
        )}
      </div>
      <dl
        className={cn(
          'mx-2 overflow-hidden rounded-[12px] border border-hairline-soft bg-surface',
          !pending && 'mb-2',
        )}
      >
        {proposal.changes.map(c => (
          <ChangeRow key={c.label} change={c} />
        ))}
      </dl>
      {pending && (
        <div className="flex items-center gap-1.5 py-2 pr-2.5 pl-4">
          {/* A quiet line rather than a field, as on the approval card: most answers are a click. */}
          <input
            className="h-7 min-w-0 flex-1 bg-transparent type-small text-ink outline-none placeholder:text-muted-soft"
            placeholder="Or tell the bot what to do instead…"
            aria-label="Note for the bot"
            value={note}
            disabled={busy}
            onChange={e => setNote(e.target.value)}
            onKeyDown={e => e.key === 'Enter' && void answer(false)}
          />
          <Button
            variant="ghost"
            size="sm"
            {...cardAnswerTarget('reject')}
            onClick={() => void answer(false)}
            disabled={busy}
          >
            Reject
            <VimKeyHint command="card.reject" />
          </Button>
          <Button
            size="sm"
            {...cardAnswerTarget('allow')}
            onClick={() => void answer(true)}
            disabled={busy}
            ref={focusArrived}
          >
            {busy && <SpinnerIcon size={13} />}
            {creating ? 'Make bot' : 'Save'}
            <VimKeyHint command="card.allow" />
          </Button>
        </div>
      )}
    </div>
  );
}

type Change = BotProposal['changes'][number];

/** A value longer than this, or a line of one, starts clamped, with a line to open it. */
const LONG = 280;
const LONG_LINE = 140;

/**
 * One setting: its name above, then what it becomes, with what it was as a quiet line above that. Each line of a value
 * is its own paragraph, so a list reads as one; a long value starts clamped so the card fits on screen.
 */
function ChangeRow({change: c}: {change: Change}) {
  const lines = c.after.split('\n').filter(l => l.trim());
  const list = lines.length > 1;
  const long = list
    ? lines.some(l => l.length > LONG_LINE)
    : c.after.length > LONG;

  const [open, setOpen] = useState(false);
  const short = !open && long;

  return (
    <div className="flex flex-col gap-1 px-3 py-2.5 type-small [&+&]:border-t [&+&]:border-hairline-soft">
      <dt className="type-caption text-muted-ink">{c.label}</dt>
      <dd className="flex min-w-0 flex-col gap-1.5 wrap-break-word text-ink">
        {c.before !== undefined && (
          <span className="line-clamp-2 type-caption text-muted-soft">
            Was: {c.before}
          </span>
        )}
        {lines.map((line, i) => (
          <p
            key={i}
            className={cn(short && (list ? 'line-clamp-2' : 'line-clamp-4'))}
          >
            {line}
          </p>
        ))}
        {long && (
          <button
            type="button"
            className="self-start type-caption text-muted-ink hover:text-ink"
            onClick={() => setOpen(o => !o)}
          >
            {open ? 'Show less' : 'Show more'}
          </button>
        )}
      </dd>
    </div>
  );
}

/** How it was answered, drawn like the approval card's: a quiet round mark and a muted word, no colour. */
function Outcome({
  state,
  creating,
}: {
  state: 'running' | 'done' | 'failed' | 'rejected';
  creating: boolean;
}) {
  return (
    <span className="flex h-5 shrink-0 items-center gap-1.5 type-caption text-muted-ink">
      <span className="inline-flex size-4 items-center justify-center rounded-full bg-ink/10 text-ink">
        {state === 'running' ? (
          <SpinnerIcon size={10} />
        ) : state === 'done' ? (
          <CheckIcon size={10} />
        ) : (
          <XIcon size={10} />
        )}
      </span>
      {state === 'running'
        ? creating
          ? 'Making'
          : 'Saving'
        : state === 'done'
          ? creating
            ? 'Made'
            : 'Saved'
          : state === 'failed'
            ? 'Failed'
            : 'Rejected'}
    </span>
  );
}
