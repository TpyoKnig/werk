import type {ReactNode} from 'react';

import {Button} from '@/components/ui/button';
import {
  Tooltip,
  TooltipContent,
  TooltipShortcut,
  TooltipTrigger,
} from '@/components/ui/tooltip';
import {sideNeed} from '@/features/sidebar';
import {shortcutHint} from '@/lib/shortcuts';
import {cn} from '@/lib/utils';

import type {NextNeedy} from './use-next-needy';

/**
 * Goes to the next thread that needs the user: its dot and how many there are, with the title for a moment after it
 * chimed, so the sound has a name. With the sidebar hidden there's only room for the dot and the count.
 */
export function NextNeedyButton({
  next,
  onOpen,
}: {
  next: NextNeedy;
  onOpen(): void;
}): ReactNode {
  const need = sideNeed([next.source]);
  if (!need) return null;
  const title = next.target.title || 'Untitled thread';
  const total = `${next.count} ${next.count === 1 ? 'thread needs' : 'threads need'} you`;

  return (
    <Tooltip>
      <TooltipTrigger
        render={
          <Button
            variant="ghost"
            size="sm"
            onClick={onOpen}
            aria-label={`Next unread thread: ${title}, ${need.label}. ${total}`}
            className="ml-1 h-6 min-w-0 shrink gap-1.5 rounded-md px-2 text-xs font-medium text-muted-ink hover:bg-floor-hover hover:text-ink"
          />
        }
      >
        <span className={cn('shrink-0', need.dot)} />
        {next.announced && (
          <span className="max-w-40 min-w-0 truncate text-ink group-data-[sidebar=hidden]/app:hidden">
            {title}
          </span>
        )}
        <span
          className={cn(
            'tabular-nums',
            next.announced && 'hidden group-data-[sidebar=hidden]/app:inline',
          )}
        >
          {next.count}
        </span>
      </TooltipTrigger>
      <TooltipContent
        side="bottom"
        align="start"
        className="flex-col items-start gap-0.5"
      >
        <div className="flex max-w-64 items-center gap-1.5">
          <span className="truncate">{title}</span>
          <TooltipShortcut>{shortcutHint('next-needy')}</TooltipShortcut>
        </div>
        <span className={cn('text-[11px] leading-3.5 font-normal', need.tone)}>
          {need.label}
        </span>
      </TooltipContent>
    </Tooltip>
  );
}
