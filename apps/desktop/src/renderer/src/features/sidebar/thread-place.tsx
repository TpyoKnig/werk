import type {Project, ThreadSummary} from '@n8n-werk/protocol/host-api/types';
import {CloudIcon, GitBranchIcon, GitForkIcon, LaptopIcon} from 'lucide-react';
import type {ReactNode} from 'react';

/**
 * Where a thread works, as its row's second line says it: the worktree's name, Cloud, or the branch Local has
 * checked out. Returns null for a project without git (`localBranch` null) so Home shows only the project name.
 */
export function threadPlace(
  thread: Pick<
    ThreadSummary,
    'worktreeId' | 'placement' | 'orchestratorGroupId'
  >,
  project: Project | undefined,
  localBranch: string | null,
  cloudBranch: string | null = null,
): {icon: ReactNode; label: string} | null {
  if (thread.orchestratorGroupId) return null;

  if (thread.worktreeId) {
    const w = project?.worktrees.find(x => x.id === thread.worktreeId);

    return {
      icon: <GitForkIcon size={10} />,
      label: w?.name ?? 'Worktree',
    };
  }

  // By the branch the cloud machine has checked out, when known, with the cloud icon saying where.
  if (thread.placement === 'cloud')
    return {icon: <CloudIcon size={10} />, label: cloudBranch ?? 'Cloud'};

  // As the worktree list draws Local: by its branch with the branch icon, or as Local on the laptop when unknown.
  if (!localBranch) return null;

  return {
    icon:
      localBranch === 'Local' ? (
        <LaptopIcon size={10} />
      ) : (
        <GitBranchIcon size={10} />
      ),
    label: localBranch,
  };
}
