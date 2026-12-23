import type {
  Project,
  WorkspaceGroup,
  Workspace,
} from '@n8n-werk/protocol/host-api/types';
import {useEffect, useSyncExternalStore} from 'react';

import {host, OPEN_OVERVIEW_EVENT, OPEN_BOARD_EVENT} from '@/lib/host';
import {viewState} from '@/lib/view-state';

export const defaultGroup: WorkspaceGroup = {
  id: 'default',
  name: 'No project',
  description: '',
  notes: '',
  issueIds: [],
  linearProjectIds: [],
  worktreeIds: [],
};
const listeners = new Set<() => void>();

function subscribe(fn: () => void) {
  listeners.add(fn);

  return () => {
    listeners.delete(fn);
  };
}

function notify() {
  for (const fn of listeners) fn();
}

const key = 'workspaceGroups';

export function visitKey(projectId: string, groupId: string): string {
  return 'visit.' + projectId + '.' + groupId;
}

/** Last conversation the user opened, not whichever agent finished most recently. */
export function lastThreadKey(projectId: string, groupId: string): string {
  return 'last.' + projectId + '.' + groupId;
}

function choices() {
  return (viewState.get(key) ?? {}) as Record<string, string>;
}

export function selectGroup(projectId: string, groupId: string): void {
  if (choices()[projectId] === groupId) return;
  viewState.set(key, {...choices(), [projectId]: groupId});
  notify();
}

export function forgetGroup(projectId: string, groupId: string): void {
  if (choices()[projectId] === groupId) selectGroup(projectId, 'default');
  viewState.set(visitKey(projectId, groupId), undefined);
  viewState.set(lastThreadKey(projectId, groupId), undefined);
}

/** The project selected in a workspace, read now: for a handler. A component uses `useWorkspaceGroup`. */
export function selectedGroup(project: Project): WorkspaceGroup {
  const id = choices()[project.id] ?? 'default';

  return project.groups?.find(g => g.id === id) ?? defaultGroup;
}

export function useWorkspaceGroup(project?: Project): WorkspaceGroup {
  return useSyncExternalStore(subscribe, () =>
    project ? selectedGroup(project) : defaultGroup,
  );
}

// Project details are a subpage of the workspace overview, not a second checkout or a thread.
let pageSeq = 0;
let page: {
  projectId: string;
  create: boolean;
  seq: number;
  /** The section to show first, when what opened the page asked for one. */
  tab?: string;
} | null = null;

export function useGroupPage(projectId?: string): typeof page {
  return useSyncExternalStore(subscribe, () =>
    page?.projectId === projectId ? page : null,
  );
}

export function openGroupPage(
  projectId: string,
  create = false,
  tab?: string,
): void {
  void host.openOverview(projectId);
  page = {projectId, create, seq: ++pageSeq, ...(tab && {tab})};
  notify();
}

/** History has already opened the workspace overview, or is moving within it. */
export function restoreGroupPage(
  projectId: string,
  groupId: string | null,
): void {
  if (groupId) selectGroup(projectId, groupId);
  page = groupId ? {projectId, create: false, seq: ++pageSeq} : null;
  notify();
}

export function useGroupNavigation(
  workspace: Workspace | null | undefined,
  enabled = true,
): void {
  useEffect(() => {
    const clear = () => {
      page = null;
      notify();
    };

    const stop = viewState.subscribe(key, notify);
    window.addEventListener(OPEN_OVERVIEW_EVENT, clear);
    window.addEventListener(OPEN_BOARD_EVENT, clear);

    return () => {
      stop();
      window.removeEventListener(OPEN_OVERVIEW_EVENT, clear);
      window.removeEventListener(OPEN_BOARD_EVENT, clear);
    };
  }, []);

  const project = workspace?.projects.find(
    p => p.id === workspace.activeProjectId,
  );

  const thread = workspace?.activeThreadId
    ? workspace.threads.find(t => t.id === workspace.activeThreadId)
    : undefined;

  const tree = thread ? thread.worktreeId : workspace?.activeWorktreeId;

  const owner =
    thread?.orchestratorGroupId ??
    thread?.workspaceGroupId ??
    (!thread ? workspace?.activeDraftGroupId : undefined) ??
    project?.groups?.find(g => tree && g.worktreeIds.includes(tree))?.id ??
    'default';

  const inThread = workspace && !workspace.overview && !workspace.board;
  const id = project?.id;
  useEffect(() => {
    if (!enabled) {
      if (page) {
        page = null;
        notify();
      }

      return;
    }

    if (id && inThread) {
      selectGroup(id, owner);

      if (workspace.activeThreadId) {
        const last = lastThreadKey(id, owner);
        if (viewState.get(last) !== workspace.activeThreadId)
          viewState.set(last, workspace.activeThreadId);
      }

      page = null;
      notify();
    }
  }, [enabled, id, owner, inThread, tree, workspace?.activeThreadId]);
}

export async function assignWorktree(
  projectId: string,
  groupId: string,
  worktreeId: string,
): Promise<void> {
  await host.moveWorktreesToGroup(projectId, groupId, [worktreeId]);
}
