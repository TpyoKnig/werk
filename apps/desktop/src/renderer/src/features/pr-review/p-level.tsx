import {P_LEVELS} from '@n8n-werk/protocol/host-api/pr-review';

import {Tooltip, TooltipContent, TooltipTrigger} from '@/components/ui/tooltip';
import {SEVERITY} from '@/features/changes/severity';
import {cn} from '@/lib/utils';

import type {PLevel} from './pr-review-logic';

/** A finding's level as a pill in plain words ("Blocker"), with what the level means on hover. */
export function PLevelChip({level}: {level: PLevel}) {
  return (
    <Tooltip>
      <TooltipTrigger
        render={
          <span
            className={cn(
              'shrink-0 cursor-default rounded-full px-1.5 type-caption leading-5 font-medium',
              SEVERITY[level].pill,
            )}
          />
        }
      >
        {SEVERITY[level].label}
      </TooltipTrigger>
      <TooltipContent className="max-w-72">
        {P_LEVELS[level].meaning}
      </TooltipContent>
    </Tooltip>
  );
}
