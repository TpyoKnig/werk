import type {AppContext} from '../app-context';
import type {ThreadMeta} from '../stores/workspace/types';

/**
 * Whether a thread sits in a project (`WorkspaceGroup`): with its worktree when it works in one, else by its own
 * mark, as a thread in a plain folder or in a Git workspace's main checkout carries it.
 */
export function threadInGroup(
  t: Pick<ThreadMeta, 'worktreeId' | 'workspaceGroupId'>,
  groupId: string,
  worktreeIds: {has(id: string): boolean},
): boolean {
  return t.worktreeId
    ? worktreeIds.has(t.worktreeId)
    : (t.workspaceGroupId ?? 'default') === groupId;
}

/**
 * The one rule for which threads a project's readers may list and read: the user's own live threads in the project.
 * Never an archived, private, review, automation, bot-started or cloud-hidden thread, or a thread of another project
 * or workspace.
 */
export function isProjectMember(
  ctx: Pick<AppContext, 'cloudHidden'>,
  t: ThreadMeta,
  scope: {
    projectId: string;
    groupId: string;
    /** The project's worktrees, as the caller counts them (e.g. without cloud-hidden ones). */
    worktreeIds: {has(id: string): boolean};
  },
): boolean {
  return (
    t.projectId === scope.projectId &&
    !t.archivedAt &&
    !t.privateTo &&
    !t.fromBot &&
    !t.automationId &&
    !t.reviewOf &&
    !ctx.cloudHidden(t) &&
    threadInGroup(t, scope.groupId, scope.worktreeIds)
  );
}
