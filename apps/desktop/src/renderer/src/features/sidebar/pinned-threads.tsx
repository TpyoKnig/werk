import type {Project, ThreadSummary} from '@n8n-werk/protocol/host-api/types';
import type {ReactNode} from 'react';

import {splitPinned} from './project-places';
import {ProjectThreadRow} from './project-thread-row';

/**
 * The threads the user pinned, at the top of their project (or of the whole list, without projects): each an ordinary
 * thread row led by a pin, and listed only here, not again in its worktree or under Threads.
 */
export function PinnedThreads({
  project,
  threads,
  activeThreadId,
  onOpenThread,
}: {
  project: Project;
  threads: readonly ThreadSummary[];
  activeThreadId: string | null;
  onOpenThread?: () => void;
}): ReactNode {
  const {pinned} = splitPinned(threads);
  if (pinned.length === 0) return null;

  return (
    <ul className="mt-0.5 mb-1.5 flex flex-col gap-px">
      {pinned.map(t => (
        <ProjectThreadRow
          key={t.id}
          project={project}
          thread={t}
          pinned
          active={t.id === activeThreadId}
          onOpen={onOpenThread}
        />
      ))}
    </ul>
  );
}
