import {type ReactElement, type ReactNode, useState} from 'react';

import {BOT_ROW} from '@/components/bot-row';
import {CodePre} from '@/components/code-block';
import {ChevronRightIcon} from '@/components/icons';
import {Button} from '@/components/ui/button';
import {CARD_TARGET, cardAnswerTarget} from '@/features/vim/nav-targets';
import {VimKeyHint} from '@/features/vim/vim-key-hint';
import {cn} from '@/lib/utils';

import type {PendingItem} from './other-thread';
import {PendingCard} from './pending-card';
import type {Answer} from './transcript-reducer';

/**
 * Another bot's request for the user's go-ahead, at the foot of the chat that asked it: who needs it and what for, in
 * a line, with the request itself a click away. Questions and proposals need the user's input, so keep their card.
 * Without `avatar` it's the card alone, for a place that already shows who's asking (the requests panel), so the same
 * request looks and reads the same wherever it's answered.
 */
export function BotAskCard({
  name,
  avatar,
  item,
  onAnswer,
  onOpen,
}: {
  name: string;
  avatar?: ReactNode;
  item: PendingItem;
  onAnswer: Answer;
  /** Opens the source bot or thread when the user clicks its name/path. */
  onOpen?: () => void;
}): ReactElement {
  // Gone as soon as it's answered, rather than once the other bot's conversation is read again.
  const [answered, setAnswered] = useState(false);
  const plain = askedFor(item);

  const sourceName = onOpen ? (
    <button
      type="button"
      onClick={onOpen}
      className="cursor-pointer font-medium text-ink underline-offset-2 hover:underline"
    >
      {name}
    </button>
  ) : (
    name
  );

  if (!plain) {
    if (avatar === undefined && !onOpen) {
      return <PendingCard item={item} onAnswer={onAnswer} />;
    }

    const content = (
      <div className="flex min-w-0 flex-1 flex-col gap-1.5">
        <span className="truncate type-caption text-muted-ink">
          {sourceName} needs your input
        </span>
        <PendingCard item={item} onAnswer={onAnswer} />
      </div>
    );

    if (avatar === undefined) return <div data-bot-ask>{content}</div>;

    return (
      <div data-bot-ask className={cn(BOT_ROW, 'w-full')}>
        <span className="mt-0.5 flex size-[22px] shrink-0">{avatar}</span>
        {content}
      </div>
    );
  }

  if (answered) return <></>;

  const answer = (approved: boolean) => {
    setAnswered(true);
    void onAnswer(item.id, approved);
  };

  // A card laid out like the approval and subagents cards: a header line, the request itself in an inset panel, then
  // the decision.
  const card = (
    <div
      {...CARD_TARGET}
      className="min-w-0 flex-1 overflow-hidden rounded-[16px] border border-hairline bg-surface-card"
    >
      <div className="flex items-start gap-2 px-4 pt-2.5 pb-2 type-small text-ink">
        <span className="flex min-w-0 flex-1 flex-col gap-0.5">
          <span className="leading-5 font-medium text-pretty">
            {plain.title}
          </span>
          <span className="truncate type-caption text-muted-ink">
            {sourceName} needs your OK
          </span>
        </span>
      </div>
      {plain.detail && (
        <div className="mx-2 overflow-hidden rounded-[12px] border border-hairline-soft bg-surface">
          <details className="group type-caption text-muted-ink">
            <summary className="flex w-fit cursor-pointer list-none items-center gap-1 px-3 py-2 select-none hover:text-ink [&::-webkit-details-marker]:hidden">
              <ChevronRightIcon
                size={12}
                className="transition-transform group-open:rotate-90"
              />
              Details
            </summary>
            <CodePre className="max-h-60 rounded-none border-0 border-t border-hairline-soft bg-transparent px-3 py-2.5 text-[12px] leading-[1.6]">
              {plain.detail}
            </CodePre>
          </details>
        </div>
      )}
      <div className="flex items-center justify-end gap-1.5 py-2 pr-2.5 pl-4">
        <Button
          variant="ghost"
          size="sm"
          {...cardAnswerTarget('reject')}
          onClick={() => answer(false)}
        >
          Don't allow
          <VimKeyHint command="card.reject" />
        </Button>
        <Button
          size="sm"
          {...cardAnswerTarget('allow')}
          onClick={() => answer(true)}
        >
          Allow
          <VimKeyHint command="card.allow" />
        </Button>
      </div>
    </div>
  );

  if (avatar === undefined) return <div data-bot-ask>{card}</div>;

  // The asking bot's face on the left, as beside its bubbles.
  return (
    <div data-bot-ask className={cn(BOT_ROW, 'w-full')}>
      {/* At the size and drop of a bot's face beside its bubbles, in line with the card's first line. */}
      <span className="mt-2.5 flex size-[22px] shrink-0">{avatar}</span>
      {card}
    </div>
  );
}

/** What the request is for in a few plain words, and what exactly it would do; none for questions and proposals. */
function askedFor(
  item: PendingItem,
): {title: string; detail?: string} | undefined {
  const a = item.action;

  switch (a.kind) {
    case 'exec':
      return {
        title: item.purpose ?? 'Run a command',
        detail: a.command,
      };
    case 'mcp':
      return {
        title: a.summary ?? item.purpose ?? `Use ${a.tool} in ${a.server}`,
        detail: JSON.stringify(a.input, null, 2),
      };
    case 'write':
      return {
        title: item.purpose ?? `Change ${a.path.split('/').at(-1)}`,
        detail: a.preview,
      };
    case 'external':
      return {
        title: `Open a folder outside its workspace`,
        detail: a.directory,
      };
    default:
      return undefined;
  }
}
