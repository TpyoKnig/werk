import {projectBoardStages} from '@n8n-werk/protocol/host-api/board';
import type {Project, ThreadSummary} from '@n8n-werk/protocol/host-api/types';
import {PinIcon} from 'lucide-react';
import {memo} from 'react';

import {useFeatureFlag} from '@/features/feature-flags';

import {ThreadListRow} from './thread-list-row';

/**
 * A thread in its project's sidebar list: one line, and when it is on the project's board, its stage as a quiet word
 * after its title. Memoized like the row it draws.
 */
export const ProjectThreadRow = memo(function ProjectThreadRow({
  project,
  thread,
  active,
  pinned = false,
  prefix,
  trailing,
  onOpen,
  children,
}: {
  project: Project;
  thread: ThreadSummary;
  active: boolean;
  /** Listed among the project's pinned threads: led by a pin, and its worktree named, as it isn't under it there. */
  pinned?: boolean;
  prefix?: React.ReactNode;
  trailing?: React.ReactNode;
  onOpen?: () => void;
  children?: React.ReactNode;
}): React.JSX.Element {
  const boardOn = useFeatureFlag('board');
  const stage =
    boardOn && thread.board
      ? (projectBoardStages(project.board).find(
          s => s.id === thread.board!.stageId,
        )?.name ?? thread.board.stageId)
      : null;

  const worktree =
    pinned && thread.worktreeId
      ? project.worktrees.find(w => w.id === thread.worktreeId)?.name
      : null;

  return (
    <ThreadListRow
      thread={thread}
      active={active}
      prefix={prefix}
      icon={
        pinned ? <PinIcon size={12} className="text-muted-soft" /> : undefined
      }
      title={stage ? `${thread.title} · Board · ${stage}` : thread.title}
      note={stage ?? worktree}
      trailing={trailing}
      onOpen={onOpen}
    >
      {children}
    </ThreadListRow>
  );
});
