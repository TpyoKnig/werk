import {shortCommand} from '@n8n-werk/protocol';
import {EyeIcon, SquareIcon} from 'lucide-react';
import {useEffect, useMemo, useState} from 'react';

import {
  ComposerTab,
  TAB_ICON_ACTION_DANGER,
  TAB_ICON_ACTION_LAST,
  TabIconAction,
} from '@/components/composer-tab';
import {useArtifacts} from '@/features/artifacts/context';
import {cn} from '@/lib/utils';

import {jobIndex, showJobRow} from './job-refs';
import {runningJobs} from './running-jobs';
import {clock, stopJob} from './tool-calls';
import type {Item} from './transcript-reducer';

/**
 * The thread's background commands, in a tab above the message box while they run (like the queue and changes bars),
 * so a dev server or a release scrolled far up the transcript stays in sight: each shows what it does (the agent's
 * description, else the command's short name), its latest line, how long it has run, Show (its row in the transcript)
 * and Stop.
 */
export function JobBar({
  items,
}: {
  items: readonly Item[];
}): React.JSX.Element | null {
  const jobs = useMemo(() => runningJobs(items), [items]);
  const index = useMemo(() => jobIndex(items), [items]);
  const {openCommand} = useArtifacts();
  const [now, setNow] = useState(() => Date.now());
  const live = jobs.length > 0;
  useEffect(() => {
    if (!live) return;
    const timer = setInterval(() => {
      if (!document.hidden) setNow(Date.now());
    }, 1000);

    return () => clearInterval(timer);
  }, [live]);

  if (!live) return null;

  return (
    // A tab per command, so two of them stack with the same rounded edges as the tabs below.
    <>
      {jobs.map(job => {
        const ref = index.byId.get(job.id);

        return (
          <ComposerTab
            key={job.id}
            className="animate-in duration-200 fade-in-0"
          >
            <div className="flex min-w-0 items-center gap-1.5 py-1 pr-2 pl-4">
              {/* In a 12px slot, so it lines up with the icons of the tabs below. */}
              <span className="inline-flex size-3 shrink-0 items-center justify-center">
                <span className="relative inline-flex size-2">
                  <span className="absolute inline-flex size-full animate-ping rounded-full bg-diff-insert-ink opacity-60" />
                  <span className="relative inline-flex size-2 rounded-full bg-diff-insert-ink" />
                </span>
              </span>
              {job.description ? (
                <span
                  className="max-w-[60%] min-w-0 truncate py-1 text-[12.5px] font-medium"
                  title={job.command}
                >
                  {job.description}
                </span>
              ) : (
                <span
                  className="min-w-0 truncate py-1 font-mono text-[11.5px] font-medium"
                  title={job.command}
                >
                  {shortCommand(job.command)}
                </span>
              )}
              <span
                className="ml-1 min-w-0 flex-1 truncate font-mono text-[11px] text-muted-ink"
                title={job.latest}
              >
                {job.latest}
              </span>
              {job.waiting && (
                <span className="shrink-0 pl-1 whitespace-nowrap text-muted-ink">
                  agent is waiting
                </span>
              )}
              <span className="shrink-0 px-1 font-mono text-[11px] text-muted-ink tabular-nums">
                {clock(now - job.startedAt)}
              </span>
              {ref && (
                <TabIconAction
                  label="Show in transcript"
                  onClick={() => showJobRow(job.id, ref, openCommand)}
                >
                  <EyeIcon size={13} />
                </TabIconAction>
              )}
              <TabIconAction
                label="Stop"
                className={cn(TAB_ICON_ACTION_LAST, TAB_ICON_ACTION_DANGER)}
                onClick={() => stopJob(job.id)}
              >
                <SquareIcon size={11} />
              </TabIconAction>
            </div>
          </ComposerTab>
        );
      })}
    </>
  );
}
