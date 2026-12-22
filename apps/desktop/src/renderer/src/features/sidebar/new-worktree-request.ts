import type {WorkspaceGroup} from '@n8n-werk/protocol/host-api/types';

type OpenWorktree = (group?: WorkspaceGroup) => void;

/**
 * Starting a worktree from outside the sidebar, e.g. the command palette. The dialog and what follows it (the busy
 * state, the notice, refreshing the places) belong to the project's places in the sidebar, so each git project
 * registers how to open its dialog here, and others ask for it by project.
 */
const openers = new Map<string, OpenWorktree>();

/** Called by a git project's places; returns the function that takes it back. */
export function registerNewWorktree(
  projectId: string,
  open: OpenWorktree,
): () => void {
  openers.set(projectId, open);

  return () => {
    if (openers.get(projectId) === open) openers.delete(projectId);
  };
}

/** Whether the project can start a worktree now: it's a git repository whose places are in the sidebar. */
export function canNewWorktree(projectId: string): boolean {
  return openers.has(projectId);
}

/** Opens the project's new worktree dialog; false when it has none. */
export function requestNewWorktree(
  projectId: string,
  group?: WorkspaceGroup,
): boolean {
  const open = openers.get(projectId);
  open?.(group);

  return Boolean(open);
}

const managerOpeners = new Map<string, () => void>();

/** Called by a git project's places; returns the function that takes it back. */
export function registerManageWorktrees(
  projectId: string,
  open: () => void,
): () => void {
  managerOpeners.set(projectId, open);

  return () => {
    if (managerOpeners.get(projectId) === open)
      managerOpeners.delete(projectId);
  };
}

/** Whether the project can open the worktree manager: it's a git repository or has worktrees. */
export function canManageWorktrees(projectId: string): boolean {
  return managerOpeners.has(projectId);
}

/** Opens the project's worktree manager dialog; false when it has none. */
export function requestManageWorktrees(projectId: string): boolean {
  const open = managerOpeners.get(projectId);
  open?.();

  return Boolean(open);
}
