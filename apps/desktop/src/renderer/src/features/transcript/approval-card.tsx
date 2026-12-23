import {
  describeRule,
  type PendingAction,
  type PermissionRule,
} from '@n8n-werk/protocol';
import {ClockIcon} from 'lucide-react';
import {useRef, useState} from 'react';

import {CodePre} from '@/components/code-block';
import {
  CheckIcon,
  ChevronRightIcon,
  ShieldIcon,
  TerminalIcon,
  XIcon,
} from '@/components/icons';
import {Button} from '@/components/ui/button';
import {type ArtifactFix, useArtifacts} from '@/features/artifacts/context';
import {FollowReplyCard, McpLogo} from '@/features/mcp';
import {focusAfterAnswer} from '@/features/vim/cards';
import {CARD_TARGET, cardAnswerTarget} from '@/features/vim/nav-targets';
import {VimKeyHint} from '@/features/vim/vim-key-hint';
import {focusArrived} from '@/lib/focus';
import {cn} from '@/lib/utils';
import {useVimMode} from '@/lib/vim-mode';

import {
  type ApprovalChoice,
  approvalReply,
  initialPicks,
} from './approval-answers';
import type {Answer, Item} from './transcript-reducer';

function reasonLine(action: PendingAction): string | null {
  if (action.kind === 'exec') {
    if (action.outsideSandbox)
      return `The sandbox blocked it${action.reason ? `: ${action.reason}.` : '.'} Outside it, it can change any of your files.`;

    return action.reason ?? null;
  }

  if (action.kind === 'mcp') return action.reason ?? null;

  if (action.kind === 'external')
    return `It wants ${action.path}, which opens this folder to the thread.`;

  return null;
}

export function ApprovalCard({
  item,
  onAnswer,
}: {
  item: Extract<Item, {kind: 'approval'}>;
  onAnswer: Answer;
}) {
  const [note, setNote] = useState('');
  // Suggested rules, and which ones Always allow saves: all, unless the user unticks some of several.
  const rules: PermissionRule[] = item.suggest ?? [];
  const [picked, setPicked] = useState<boolean[]>(() => initialPicks(rules));
  // With several rules, Always allow first lists them to choose from, and saves on the second press.
  const [choosing, setChoosing] = useState(false);
  const alwaysRef = useRef<HTMLButtonElement>(null);
  const cardRef = useRef<HTMLDivElement>(null);
  const vim = useVimMode();
  const only = rules.length === 1 ? rules[0] : undefined;
  const {fix} = useArtifacts();
  const {action} = item;
  const pending = item.status === 'pending';
  // App proposals and questions have their own cards; see ProposalCard and QuestionCard.
  if (action.kind === 'app' || action.kind === 'question') return null;
  if (action.kind === 'mcp' && action.followReply)
    return (
      <FollowReplyCard
        action={action}
        status={item.status}
        expired={item.expired}
        onAnswer={approved => onAnswer(item.id, approved)}
      />
    );

  const answer = (choice: ApprovalChoice) => {
    const reply = approvalReply(choice, {rules, picked, note});
    const card = cardRef.current;

    // Answered from the keyboard in Vim mode, it goes on to the next card waiting, or the composer, not the page.
    if (vim && card?.contains(document.activeElement)) focusAfterAnswer(card);
    onAnswer(item.id, reply.approved, reply.note, undefined, reply.remember);
  };

  const always = () => {
    if (rules.length < 2 || choosing) {
      answer('always');

      return;
    }

    setChoosing(true);
    // The same button now saves what's ticked; it keeps the keyboard so a second press does.
    alwaysRef.current?.focus();
  };

  // Laid out like the subagents card: a header line, what it would do in an inset panel, then the decision.
  const code =
    'rounded-none border-0 bg-transparent px-3 py-2.5 text-[12px] leading-[1.6]';

  // Why it's asked, in a quiet line under the title.
  const why = reasonLine(action);

  return (
    <div
      ref={cardRef}
      {...(pending && CARD_TARGET)}
      onKeyDown={
        pending && choosing
          ? e => {
              if (e.key !== 'Escape') return;
              e.preventDefault();
              e.stopPropagation();
              setChoosing(false);
              alwaysRef.current?.focus();
            }
          : undefined
      }
      className={cn(
        'overflow-hidden rounded-[16px] border border-hairline bg-surface-card',
        item.status === 'rejected' && !item.expired && 'opacity-65',
      )}
    >
      <div className="flex items-start gap-2 px-4 pt-2.5 pb-2 type-small text-ink">
        <span className="flex h-5 shrink-0 items-center text-muted-ink">
          {action.kind === 'exec' ? (
            <TerminalIcon size={14} />
          ) : action.kind === 'mcp' ? (
            <McpLogo server={action.server} size={14} />
          ) : (
            <ShieldIcon size={14} />
          )}
        </span>
        <span className="flex min-w-0 flex-1 flex-col gap-0.5">
          <span
            className={cn(
              'min-w-0 leading-5 font-medium',
              action.kind === 'write'
                ? 'flex items-baseline gap-1 whitespace-pre'
                : (action.kind === 'mcp' || action.kind === 'exec') &&
                    action.summary
                  ? 'text-pretty'
                  : 'truncate',
            )}
          >
            {action.kind === 'write' ? (
              <>
                <span className="shrink-0">{pending ? 'Write' : 'Wrote'}</span>
                <PathText path={action.path} />
              </>
            ) : action.kind === 'mcp' && action.summary ? (
              action.summary
            ) : action.kind === 'exec' && action.summary ? (
              action.summary
            ) : action.kind === 'exec' ? (
              action.outsideSandbox ? (
                pending ? (
                  'Run this command outside the sandbox?'
                ) : (
                  'Command outside the sandbox'
                )
              ) : pending ? (
                'Run this command?'
              ) : (
                'Command'
              )
            ) : action.kind === 'mcp' ? (
              `${pending ? 'Use' : 'Used'} ${action.tool} from ${action.server}${pending ? '?' : ''}`
            ) : action.kind === 'external' ? (
              pending ? (
                'Allow access outside the workspace?'
              ) : (
                'Access outside the workspace'
              )
            ) : null}
          </span>
          {why && (
            <span className="type-caption text-pretty text-muted-ink">
              {why}
            </span>
          )}
        </span>
        {!pending && (
          <Outcome
            outcome={
              item.expired
                ? 'expired'
                : item.status === 'approved'
                  ? 'approved'
                  : item.cancelled
                    ? 'cancelled'
                    : 'rejected'
            }
          />
        )}
      </div>
      <div
        className={cn(
          'mx-2 overflow-hidden rounded-[12px] border border-hairline-soft bg-surface',
          !pending && !(item.expired && fix) && 'mb-2',
        )}
      >
        {action.kind === 'exec' && action.summary ? (
          <details className="group type-caption text-muted-ink">
            <summary className="flex w-fit cursor-pointer list-none items-center gap-1 px-3 py-2 select-none hover:text-ink [&::-webkit-details-marker]:hidden">
              <ChevronRightIcon
                size={12}
                className="transition-transform group-open:rotate-90"
              />
              {action.outsideSandbox
                ? 'View command (outside sandbox)'
                : 'View command'}
            </summary>
            <CodePre
              className={cn(code, 'max-h-60 border-t border-hairline-soft')}
            >
              {action.command}
            </CodePre>
          </details>
        ) : action.kind === 'exec' ? (
          <CodePre className={code}>{action.command}</CodePre>
        ) : action.kind === 'mcp' && action.summary ? (
          // The sentence says what it would do; the request itself stays a click away for whoever wants to check it.
          <details className="group type-caption text-muted-ink">
            <summary className="flex w-fit cursor-pointer list-none items-center gap-1 px-3 py-2 select-none hover:text-ink [&::-webkit-details-marker]:hidden">
              <ChevronRightIcon
                size={12}
                className="transition-transform group-open:rotate-90"
              />
              {action.tool} from {action.server}
            </summary>
            <CodePre
              className={cn(code, 'max-h-60 border-t border-hairline-soft')}
            >
              {JSON.stringify(action.input, null, 2)}
            </CodePre>
          </details>
        ) : action.kind === 'mcp' ? (
          <CodePre className={cn(code, 'max-h-60')}>
            {JSON.stringify(action.input, null, 2)}
          </CodePre>
        ) : action.kind === 'external' ? (
          <CodePre className={code}>{action.directory}</CodePre>
        ) : (
          <CodePre className={cn(code, 'max-h-80')}>
            {action.preview.split('\n').map((line, i) => (
              <div
                // Diff lines repeat and never reorder
                key={i}
                className={cn(
                  line.startsWith('+ ') && 'bg-success-soft text-success-ink',
                  line.startsWith('- ') && 'bg-error-soft text-error-ink',
                )}
              >
                {line}
              </div>
            ))}
          </CodePre>
        )}
      </div>
      {item.expired && fix && <RunItNow item={item} fix={fix} />}
      {pending && choosing && (
        <fieldset className="flex flex-col gap-1 px-4 pt-2.5">
          <legend className="pb-1 type-caption text-muted-ink">
            Always allow:
          </legend>
          {rules.map((rule, i) => (
            <label
              // Suggestions are fixed for the card's lifetime
              key={i}
              title={describeRule(rule)}
              className="flex w-fit max-w-full min-w-0 items-center gap-2 type-caption text-muted-ink"
            >
              <input
                type="checkbox"
                className="size-3.5 shrink-0"
                checked={picked[i]}
                onChange={e =>
                  setPicked(p =>
                    p.map((v, j) => (j === i ? e.target.checked : v)),
                  )
                }
              />
              <span className="truncate">{describeRule(rule)}</span>
            </label>
          ))}
        </fieldset>
      )}
      {pending && (
        <div className="flex flex-wrap items-center justify-end gap-1.5 py-2 pr-2.5 pl-4">
          {/* A quiet line rather than a field: most answers are a click, a note is the exception. */}
          <input
            className="h-7 min-w-32 flex-1 bg-transparent type-small text-ink outline-none placeholder:text-muted-soft"
            placeholder="Or tell the agent what to do instead…"
            aria-label="Note for the agent"
            value={note}
            onChange={e => setNote(e.target.value)}
            onKeyDown={e => e.key === 'Enter' && answer('reject')}
          />
          <Button
            variant="ghost"
            size="sm"
            {...cardAnswerTarget('reject')}
            onClick={() => answer('reject')}
          >
            Reject
            <VimKeyHint command="card.reject" />
          </Button>
          {rules.length > 0 && (
            <Button
              ref={alwaysRef}
              variant="outline"
              size="sm"
              disabled={choosing && !picked.some(Boolean)}
              // One rule needs no telling apart: the card already shows what it covers.
              title={
                only
                  ? `Don't ask again: ${describeRule(only)}`
                  : choosing
                    ? 'Save the ticked rules and allow this'
                    : 'Choose what to stop asking about'
              }
              {...cardAnswerTarget('always')}
              onClick={always}
            >
              {choosing ? 'Always allow these' : 'Always allow'}
              <VimKeyHint command="card.always" />
            </Button>
          )}
          <Button
            size="sm"
            {...cardAnswerTarget('allow')}
            onClick={() => answer('allow')}
            ref={focusArrived}
          >
            Allow
            <VimKeyHint command="card.allow" />
          </Button>
        </div>
      )}
    </div>
  );
}

/** A path as the rest of the app draws paths: its folder quiet and cut short first, its name in full. */
function PathText({path}: {path: string}) {
  const slash = path.lastIndexOf('/');

  return (
    <span className="flex min-w-0" title={path}>
      {slash > -1 && (
        <span className="min-w-0 truncate font-normal text-muted-ink">
          {path.slice(0, slash + 1)}
        </span>
      )}
      <span className="shrink-0">{path.slice(slash + 1)}</span>
    </span>
  );
}

/** How it was answered, drawn like a finished subagent row: a quiet round mark and a muted word, no colour. */
function Outcome({
  outcome,
}: {
  outcome: 'approved' | 'rejected' | 'expired' | 'cancelled';
}) {
  return (
    <span className="flex h-5 shrink-0 items-center gap-1.5 type-caption text-muted-ink">
      <span className="inline-flex size-4 items-center justify-center rounded-full bg-ink/10 text-ink">
        {outcome === 'approved' ? (
          <CheckIcon size={10} />
        ) : outcome === 'expired' ? (
          <ClockIcon size={10} />
        ) : (
          <XIcon size={10} />
        )}
      </span>
      {outcome === 'approved'
        ? 'Approved'
        : outcome === 'expired'
          ? 'Skipped, nobody answered'
          : outcome === 'cancelled'
            ? 'Cancelled'
            : 'Rejected'}
    </span>
  );
}

/**
 * A card nobody answered in time: the agent skipped it and went on. Asking again sends the user's message to try it
 * now, which brings a new card up while they're here to answer it.
 */
function RunItNow({
  item,
  fix,
}: {
  item: Extract<Item, {kind: 'approval'}>;
  fix: ArtifactFix;
}) {
  const key = `retry:${item.id}`;
  const queued = fix.queued(key);

  return (
    <div className="flex items-center gap-1.5 py-2 pr-2.5 pl-4">
      <span className="min-w-0 flex-1 type-caption text-muted-ink">
        {queued
          ? 'Asked to run it after the current turn.'
          : 'It waited while nobody was here, so it was skipped.'}
      </span>
      {queued ? (
        <Button variant="ghost" size="sm" onClick={() => fix.unqueue(key)}>
          Cancel
        </Button>
      ) : (
        <Button
          size="sm"
          variant="outline"
          onClick={() =>
            fix.send(
              `I'm here now: please ${asked(item.action)}, the one that was skipped because nobody answered.`,
              key,
            )
          }
        >
          Run it now
        </Button>
      )}
    </div>
  );
}

/** What the card asked to do, in a few words, for the message that asks again. */
function asked(action: PendingAction): string {
  switch (action.kind) {
    case 'exec':
      return action.summary
        ? `try again to ${lowerFirst(action.summary.replace(/\?$/, ''))}`
        : `run \`${action.command.slice(0, 200)}\` again`;
    case 'mcp':
      return action.summary
        ? `try again to ${lowerFirst(action.summary.replace(/\?$/, ''))}`
        : `try ${action.tool} from ${action.server} again`;
    case 'write':
      return `write ${action.path} again`;
    case 'external':
      return `try reaching ${action.path} again`;
    default:
      return 'try that again';
  }
}

function lowerFirst(text: string): string {
  return text.charAt(0).toLowerCase() + text.slice(1);
}
