import type {
  Placement,
  Project,
  ThreadSummary,
  WorkspaceGroup,
} from '@n8n-werk/protocol/host-api/types';

import {startsInNewWorktree} from '@/features/composer/fresh-worktree';
import {
  canNewWorktree,
  requestNewWorktree,
} from '@/features/sidebar/new-worktree-request';
import {
  groupPlaces,
  groupThreadWorktree,
} from '@/features/sidebar/project-places';
import {host} from '@/lib/host';
import {dismissNotice, showNotice} from '@/lib/notify';
import {viewState} from '@/lib/view-state';

import {lastThreadKey} from './state';

/**
 * Starts a blank thread in a project other than Default. Set to start in a new worktree, it opens the project's blank
 * page, whose first message makes one there. Otherwise it starts in one of the project's worktrees, as the main
 * checkout belongs to Default; with none, it says to make one first and returns false.
 */
export function newGroupThread(
  project: Project,
  group: WorkspaceGroup,
  threads: readonly ThreadSummary[],
  placement: Placement,
  placements: readonly Placement[],
  plain: boolean,
): boolean {
  if (plain || startsInNewWorktree()) {
    void host.newThread(project.id, null, placement, null, group.id);

    return true;
  }

  const worktree = groupThreadWorktree(
    groupPlaces(project, [], group).visibleWorktrees,
    threads,
    viewState.get(lastThreadKey(project.id, group.id)),
    placement,
    placements,
  );

  if (worktree) {
    void host.newThread(project.id, worktree.id, worktree.placement);

    return true;
  }

  const id = showNotice({
    id: `no-worktree:${project.id}:${group.id}`,
    tone: 'info',
    title: `${group.name} has no worktree yet`,
    lines: ['Create a worktree to start a thread in this project.'],
    actions: canNewWorktree(project.id)
      ? [
          {
            label: 'New worktree…',
            primary: true,
            onClick: () => {
              dismissNotice(id);
              requestNewWorktree(project.id);
            },
          },
        ]
      : undefined,
  });

  return false;
}
