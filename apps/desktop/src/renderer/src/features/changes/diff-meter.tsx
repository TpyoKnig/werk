import type {LineCount} from '@n8n-werk/protocol/host-api/types';
import type {ReactNode} from 'react';

import {Tooltip, TooltipContent, TooltipTrigger} from '@/components/ui/tooltip';
import {cn} from '@/lib/utils';

/** Plain-text "+N −M" label for tooltips and screen readers. */
function formatLineStat(additions: number, deletions: number): string {
  const parts: string[] = [];
  if (additions > 0) parts.push(`+${additions}`);
  if (deletions > 0) parts.push(`−${deletions}`);

  return parts.join(' ');
}

/** Log-scaled 1..5 bucket for how large a diff is. */
function diffMagnitude(total: number): number {
  if (total <= 8) return 1;
  if (total <= 25) return 2;
  if (total <= 80) return 3;
  if (total <= 220) return 4;

  return 5;
}

function diffBlockColor(
  index: number,
  addBlocks: number,
  delBlocks: number,
): string {
  if (index < addBlocks) return 'bg-diff-insert-ink';
  if (index < addBlocks + delBlocks) return 'bg-diff-delete-ink';

  return 'bg-hairline/75';
}

/** Five-block diff magnitude/ratio bar showing additions and deletions. */
function DiffBar({
  additions,
  deletions,
  scale = 'ratio',
}: {
  additions: number;
  deletions: number;
  scale?: 'ratio' | 'magnitude';
}): ReactNode {
  const total = additions + deletions;
  if (total === 0) return null;
  const blocks = 5;
  const lit = scale === 'magnitude' ? diffMagnitude(total) : blocks;

  let addBlocks = Math.round((additions / total) * lit);
  let delBlocks = lit - addBlocks;

  if (lit >= 2) {
    if (additions > 0 && addBlocks === 0) {
      addBlocks = 1;
      delBlocks = lit - 1;
    } else if (deletions > 0 && delBlocks === 0) {
      delBlocks = 1;
      addBlocks = lit - 1;
    }
  } else if (scale === 'ratio') {
    addBlocks = Math.max(
      additions > 0 ? 1 : 0,
      Math.round((additions / total) * blocks),
    );

    delBlocks = Math.min(
      blocks - addBlocks,
      deletions > 0 ? Math.max(1, blocks - addBlocks) : 0,
    );
  }

  return (
    <span className="inline-flex shrink-0 items-center gap-[2px]" aria-hidden>
      {Array.from({length: blocks}).map((_, i) => (
        <span
          key={i}
          className={cn(
            'size-[5px] rounded-[1px]',
            diffBlockColor(i, addBlocks, delBlocks),
          )}
        />
      ))}
    </span>
  );
}

/** A file's lines added and removed, at the end of its row or a diff tab's title; a side with none is left out. */
export function LineStat({
  additions,
  deletions,
  className = 'text-[12px]',
  'aria-hidden': ariaHidden,
}: LineCount & {
  className?: string;
  'aria-hidden'?: boolean;
}): ReactNode {
  return (
    <span
      className={cn(
        'shrink-0 font-mono whitespace-nowrap tabular-nums',
        className,
      )}
      aria-hidden={ariaHidden}
    >
      {additions > 0 && (
        <span className="text-diff-insert-ink">+{additions}</span>
      )}
      {additions > 0 && deletions > 0 && ' '}
      {deletions > 0 && (
        <span className="text-diff-delete-ink">−{deletions}</span>
      )}
    </span>
  );
}

/** A 5-block diff meter whose tooltip shows the exact "+N −M" count and optional context line. */
export function DiffMeter({
  additions,
  deletions,
  detail,
  side,
  align = 'start',
  onClick,
  nativeTooltip = false,
  showCounts = false,
  countsClassName,
}: {
  additions: number;
  deletions: number;
  detail?: string;
  side?: 'top' | 'bottom' | 'left' | 'right';
  align?: 'start' | 'center' | 'end';
  onClick?: () => void;
  /** Use a native `title` attribute instead of a floating Tooltip, for virtualized rows. */
  nativeTooltip?: boolean;
  /** Also print the exact "+N −M" counts next to the blocks. */
  showCounts?: boolean;
  /** Extra classes for the counts, e.g. to hide them below a container width. */
  countsClassName?: string;
}): ReactNode {
  if (additions === 0 && deletions === 0) return null;

  const label = formatLineStat(additions, deletions);
  const counts = showCounts ? (
    <LineStat
      additions={additions}
      deletions={deletions}
      className={cn('text-[11px]', countsClassName)}
      // The meter's own label already reads these out.
      aria-hidden
    />
  ) : null;

  if (nativeTooltip) {
    return (
      <span
        className={cn(
          'inline-flex shrink-0 items-center py-0.5',
          showCounts && 'gap-1.5',
        )}
        title={detail ? `${label} - ${detail}` : label}
      >
        {counts}
        <DiffBar
          additions={additions}
          deletions={deletions}
          scale="magnitude"
        />
        <span className="sr-only">{label}</span>
      </span>
    );
  }

  return (
    <Tooltip>
      <TooltipTrigger
        render={
          onClick ? (
            <button
              type="button"
              onClick={onClick}
              className={cn(
                'inline-flex shrink-0 cursor-pointer items-center py-1',
                showCounts && 'gap-1.5',
              )}
              aria-label={label}
            />
          ) : (
            <span
              className={cn(
                'inline-flex shrink-0 items-center py-0.5',
                showCounts && 'gap-1.5',
              )}
            />
          )
        }
      >
        {counts}
        <DiffBar
          additions={additions}
          deletions={deletions}
          scale="magnitude"
        />
        {!onClick && <span className="sr-only">{label}</span>}
      </TooltipTrigger>
      <TooltipContent
        side={side}
        align={align}
        className={cn(detail && 'flex-col items-start gap-0.5 py-1.5')}
      >
        <LineStat
          additions={additions}
          deletions={deletions}
          className="text-[11px]"
        />
        {detail && (
          <span className="text-[11px] font-normal text-muted-soft">
            {detail}
          </span>
        )}
      </TooltipContent>
    </Tooltip>
  );
}
