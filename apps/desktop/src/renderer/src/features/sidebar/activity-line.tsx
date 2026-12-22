import {ClockIcon} from 'lucide-react';
import type {ReactNode} from 'react';

import {SpinnerIcon} from '@/components/icons';
import {Tooltip, TooltipContent, TooltipTrigger} from '@/components/ui/tooltip';
import {cn} from '@/lib/utils';

import {BRANCH_LINE} from './place-format';

/** A git change running in a place, shown on that place's row: 'local', 'cloud' or a worktree's id. */
export interface Activity {
  at: string;
  /** The row's line, e.g. "Merging from main…". */
  text: string;
  /** Its tooltip's heading, e.g. "Merging main into feat/bots". */
  title: string;
}

/**
 * What's happening to a place, on the line under its name: being made or removed, a git change running, or one waiting
 * its turn. A spinner while it runs, a clock while it waits, and the steps on hover. Every kind of git work a place
 * goes through says so here, so there's one place to look.
 */
export function ActivityLine({
  text,
  title,
  waiting = false,
  lines = [],
  note,
}: {
  text: string;
  title: string;
  /** It hasn't started: something before it goes first. */
  waiting?: boolean;
  lines?: string[];
  /** Muted, after the lines. */
  note?: string;
}): ReactNode {
  return (
    <Tooltip>
      <TooltipTrigger
        render={
          <span
            role="status"
            className={cn(BRANCH_LINE, 'cursor-default text-muted-soft')}
          />
        }
      >
        {waiting ? (
          <ClockIcon size={10} className="shrink-0" />
        ) : (
          <SpinnerIcon size={10} className="shrink-0" />
        )}
        <span className="min-w-0 truncate">{text}</span>
      </TooltipTrigger>
      <TooltipContent
        // Centred on the line: the shared tooltip pins a side arrow to the popup's middle.
        side="right"
        className="flex-col items-start gap-0.5 py-2"
      >
        <span className="font-medium">{title}</span>
        {lines.map(line => (
          <span key={line}>{line}</span>
        ))}
        {note && <span className="opacity-70">{note}</span>}
      </TooltipContent>
    </Tooltip>
  );
}
