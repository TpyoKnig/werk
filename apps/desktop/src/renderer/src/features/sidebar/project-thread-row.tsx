import {projectBoardStages} from '@n8n-werk/protocol/host-api/board';
import type {Project, ThreadSummary} from '@n8n-werk/protocol/host-api/types';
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
  prefix,
  trailing,
  onOpen,
  children,
}: {
  project: Project;
  thread: ThreadSummary;
  active: boolean;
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

  return (
    <ThreadListRow
      thread={thread}
      active={active}
      prefix={prefix}
      title={stage ? `${thread.title} · Board · ${stage}` : thread.title}
      note={stage}
      trailing={trailing}
      onOpen={onOpen}
    >
      {children}
    </ThreadListRow>
  );
});
