import {HistoryIcon} from 'lucide-react';

import {BrainIcon} from '@/components/icons';
import {Popover, PopoverContent, PopoverTrigger} from '@/components/ui/popover';
import {Tooltip, TooltipContent, TooltipTrigger} from '@/components/ui/tooltip';
import {cn} from '@/lib/utils';

import {Dot} from './activity-group';
import {
  kilo,
  type MemoryItem,
  memoryLabel,
  type memorySummary,
  resumeReason,
} from './memory-summary';

/**
 * A quiet row marking where observational memory changed, or is changing, the agent's context; click for why. Inline,
 * it takes the turn footer's text size and spacing instead of its own.
 */
export function MemoryDivider({
  item,
  inline,
  onRetry,
}: {
  item: MemoryItem;
  inline?: boolean;
  onRetry?: () => void;
}) {
  const {text, hint} = memoryLabel(item);
  const size =
    item.tokensAfter === undefined
      ? ''
      : `${item.tokensBefore ? `${kilo(item.tokensBefore)} → ` : ''}${kilo(item.tokensAfter)}`;

  const Icon = item.phase === 'resumed' ? HistoryIcon : BrainIcon;

  return (
    <div
      className={cn(
        'flex items-center gap-1.5 text-muted-soft transition-opacity duration-(--duration-fast) ease-(--ease-out)',
        !inline && 'py-1 type-caption',
        // Hidden until the turn is hovered, like the time; kept while observing, and after a failure.
        item.phase !== 'observing' &&
          item.phase !== 'failed' &&
          'opacity-0 group-hover/turn:opacity-100 [@media(hover:none)]:opacity-100',
        item.phase === 'failed' && 'text-danger',
      )}
    >
      <Tooltip>
        <TooltipTrigger
          render={
            <div
              className={cn(
                'flex items-center gap-1.5',
                item.phase !== 'failed' && 'hover:text-muted-ink',
              )}
            />
          }
        >
          <Icon size={12} className="shrink-0 opacity-70" />
          <span
            className={item.phase === 'observing' ? 'animate-pulse' : undefined}
          >
            {text}
          </span>
          {size && <span className="tabular-nums opacity-70">{size}</span>}
        </TooltipTrigger>
        <TooltipContent>{hint}</TooltipContent>
      </Tooltip>
      {item.phase === 'failed' && onRetry && (
        <button
          type="button"
          onClick={onRetry}
          className="cursor-pointer text-muted-ink underline decoration-hairline-strong underline-offset-2 transition-colors duration-(--duration-fast) ease-(--ease-out) hover:text-ink hover:decoration-ink"
        >
          Retry
        </button>
      )}
    </div>
  );
}

/**
 * One quiet trigger for a turn's context refreshes: either folded into the latest activity line while the turn runs
 * (`inline` = "refreshed context"), or in the turn footer on hover ("1 refresh" / "N refreshes"). Click opens the log.
 */
export function MemoryChip({
  summary,
  onRetry,
  inActivity,
}: {
  summary: NonNullable<ReturnType<typeof memorySummary>>;
  onRetry?: () => void;
  /** Folded into the end of an activity summary line while the turn is running. */
  inActivity?: boolean;
}) {
  const {resumes, memoryAt, memoryNow, memoryFirst, saves, observing, pending} =
    summary;

  // A save under way or failed is shown on its own, so it's seen.
  if (resumes.length === 0 || pending?.phase === 'failed')
    return pending ? (
      <MemoryDivider item={pending} inline onRetry={onRetry} />
    ) : null;

  const allFull = resumes.every(r => r.limit);

  return (
    <Popover>
      <PopoverTrigger
        render={
          <button
            type="button"
            // Inside an ActivityGroup <summary>, clicking the chip shouldn't also expand or collapse the group.
            onClick={inActivity ? e => e.preventDefault() : undefined}
            className={cn(
              'inline-flex cursor-pointer items-center gap-1.5 text-muted-soft transition-[color,opacity] duration-(--duration-fast) ease-(--ease-out) hover:text-ink data-popup-open:text-ink data-popup-open:opacity-100',
              inActivity
                ? 'underline decoration-hairline-strong decoration-dotted underline-offset-3 hover:decoration-ink'
                : cn(
                    'type-caption',
                    !observing &&
                      'opacity-0 group-hover/turn:opacity-100 [@media(hover:none)]:opacity-100',
                  ),
            )}
          />
        }
      >
        <span>
          {inActivity
            ? resumes.length === 1
              ? 'refreshed context'
              : `refreshed context ${resumes.length}×`
            : resumes.length === 1
              ? '1 refresh'
              : `${resumes.length} refreshes`}
        </span>
        {observing && (
          <>
            <Dot />
            <span className="animate-pulse">saving…</span>
          </>
        )}
      </PopoverTrigger>
      <PopoverContent
        aria-label="Memory updates"
        align="start"
        className="w-80"
      >
        <div className="flex flex-col gap-2">
          <div className="type-small font-medium text-ink">
            {resumes.length === 1
              ? 'Continued from summary once this turn'
              : `Context refreshed ${resumes.length} times this turn`}
          </div>
          <p className="type-caption text-muted-ink">
            {allFull
              ? 'Each time the context window filled up, the agent continued from a summary of earlier work.'
              : 'The agent continued from a summary when the context window filled up, the cache expired or the provider refused something in the conversation.'}{' '}
            The full history is kept.
          </p>
          <table className="w-full type-caption tabular-nums">
            <thead>
              <tr className="text-muted-soft">
                <th className="py-1 text-left font-normal">#</th>
                {!allFull && (
                  <th className="py-1 text-left font-normal">Why</th>
                )}
                <th className="py-1 text-right font-normal">Context</th>
                <th className="py-1 text-right font-normal">Summary</th>
              </tr>
            </thead>
            <tbody className="text-muted-ink">
              {resumes.map((r, i) => (
                <tr key={r.id} className="border-t border-hairline-soft">
                  <td className="py-1">{i + 1}</td>
                  {!allFull && <td className="py-1">{resumeReason(r)}</td>}
                  <td className="py-1 text-right">
                    {r.tokensAfter === undefined ? (
                      '–'
                    ) : (
                      <>
                        {r.tokensBefore !== undefined &&
                          `${kilo(r.tokensBefore)} → `}
                        <span className="text-ink">{kilo(r.tokensAfter)}</span>
                      </>
                    )}
                  </td>
                  <td className="py-1 text-right">
                    {memoryAt[i] === undefined ? '–' : kilo(memoryAt[i])}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
          {saves > 0 &&
            memoryFirst !== undefined &&
            memoryNow !== undefined && (
              <div className="type-caption text-muted-soft">
                Summary grew {kilo(memoryFirst)} → {kilo(memoryNow)} over{' '}
                {saves} {saves === 1 ? 'save' : 'saves'}.
              </div>
            )}
        </div>
      </PopoverContent>
    </Popover>
  );
}
