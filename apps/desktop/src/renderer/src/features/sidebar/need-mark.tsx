import type {ThreadSummary} from '@n8n-werk/protocol/host-api/types';
import type {ReactNode} from 'react';

import {Tooltip, TooltipContent, TooltipTrigger} from '@/components/ui/tooltip';
import {host} from '@/lib/host';
import {cn} from '@/lib/utils';

import {neediest, sideNeed} from './thread-needs';

/** The most urgent thing threads out of sight need, as a dot; a click opens that thread. Nothing when none needs you. */
export function NeedMark({
  threads,
  onOpenThread,
}: {
  threads: ThreadSummary[];
  /** Called when the dot opens a thread, before it's asked to open. */
  onOpenThread?: () => void;
}): ReactNode {
  const need = sideNeed(threads);
  const needy = neediest(threads);
  if (!need || !needy) return null;

  return (
    <Tooltip>
      <TooltipTrigger
        render={
          <button
            type="button"
            data-need
            className="relative z-10 flex size-4 shrink-0 cursor-pointer items-center justify-center rounded-full hover:bg-hairline-soft"
            aria-label={`Open ${needy.title}, ${need.text}`}
            onClick={() => {
              onOpenThread?.();
              void host.openThread(needy.id);
            }}
          />
        }
      >
        <span className={need.dot} />
      </TooltipTrigger>
      <TooltipContent
        side="right"
        className="flex-col items-start gap-0.5 py-1.5"
      >
        <span className="truncate font-medium text-ink">{needy.title}</span>
        <span className={cn('text-[11px] leading-3.5', need.tone)}>
          {need.label}
        </span>
      </TooltipContent>
    </Tooltip>
  );
}
