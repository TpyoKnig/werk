import type {Placement} from './types.ts';

/**
 * Names the checkout whose files the file tree shows. A path in the tree doesn't say which checkout it is in, and what
 * is open is shared by every device and can be changed by an agent that moves its own thread. So the tree sends this
 * with each change it asks for, and the host makes the change only while the same checkout is open there. A cloud
 * thread is part of it, because one from before workspaces had machines has a machine of its own.
 *
 * `worktreeId` is null for the main checkout, also when the worktree a thread worked in is gone.
 */
export function fileTreeScope(at: {
  placement: Placement;
  workspaceId: string;
  worktreeId: string | null;
  threadId: string | null;
}): string {
  const checkout = `${at.placement}:${at.workspaceId}:${at.worktreeId ?? 'main'}`;

  return at.placement === 'cloud'
    ? `${checkout}:${at.threadId ?? 'main'}`
    : checkout;
}
