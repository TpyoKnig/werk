import type {Worktree} from '@n8n-werk/protocol/host-api/types';
import type {ReactNode} from 'react';

import {DropdownMenuItem} from '@/components/ui/dropdown-menu';
import {
  isModEnabledForWorkspace,
  ModMenuItems,
  useModUiContext,
} from '@/features/mods';

export function WorktreeModItems({
  workspaceId,
  worktree,
}: {
  workspaceId: string;
  worktree: Worktree;
}): ReactNode {
  const {snapshot} = useModUiContext();
  const [repo] = worktree.repos;
  if (!repo?.path || worktree.problem) return null;

  return (
    <ModMenuItems
      items={snapshot.worktreeMenus.filter(m =>
        isModEnabledForWorkspace(snapshot, m.modId, workspaceId),
      )}
      kind="worktree-menu"
      context={{
        workspaceId,
        projectId: workspaceId,
        workspacePath: repo.path,
        branch: repo.branch,
      }}
      Item={DropdownMenuItem}
    />
  );
}
