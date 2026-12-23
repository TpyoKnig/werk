import type {SessionInfo, Workspace} from '@n8n-werk/protocol/host-api/types';
import {useEffect, useMemo} from 'react';

import {useConflicts} from '@/features/conflicts';
import {
  placeKey,
  rememberOrchestrator,
  rememberPlaceView,
  usesLocalCheckout,
} from '@/lib/places';

import {isHiddenThread} from '../lib/hidden-thread';

/**
 * Where the open thread works (its worktree or Local, on this computer or in the cloud), the git jobs waiting there,
 * and the checkout's conflicts. A blank thread works where the draft does.
 */
export function usePlace(
  workspace: Workspace | null,
  session: SessionInfo | null,
  running: boolean,
) {
  const threadId = session?.threadId ?? null;
  const projectId = session?.projectId ?? null;
  const thread = threadId
    ? workspace?.threads.find(t => t.id === threadId)
    : undefined;

  const cloudOnly = workspace?.local === false;

  // Tool tabs belong to the place the thread works in: its worktree, or Local.
  // On a cloud-only host, a synced thread whose worktree only exists on desktop runs in Cloud's main checkout.
  const rawWorktreeId = threadId
    ? (thread?.worktreeId ?? null)
    : (workspace?.activeWorktreeId ?? null);

  const project = projectId
    ? workspace?.projects.find(p => p.id === projectId)
    : undefined;

  const rawWorktree = rawWorktreeId
    ? project?.worktrees.find(w => w.id === rawWorktreeId)
    : undefined;

  const worktreeId =
    cloudOnly && rawWorktreeId && rawWorktree?.placement !== 'cloud'
      ? null
      : rawWorktreeId;

  // Cloud threads keep their files in a sandbox, so nothing on this computer (terminals, worktrees) applies to them.
  // On a cloud-only host, every thread runs in the cloud (even synced local threads).
  const placement = cloudOnly
    ? 'cloud'
    : threadId
      ? (thread?.placement ?? 'local')
      : (workspace?.activePlacement ?? 'local');

  const cloudThread = thread?.placement === 'cloud';

  // A synced desktop thread viewed on a cloud-only host: its checkout only lives on the user's Mac.
  const localOnCloud = cloudOnly && usesLocalCheckout(thread);

  // What the open place shows now, so going back to it from another place returns here rather than to a new thread.
  // Read from the workspace alone, whose selection changes all at once, so a thread is never noted in a stale place.
  useEffect(() => {
    if (!workspace?.activeProjectId) return;
    const {activeProjectId, activeThreadId} = workspace;

    // Overview and Board aren't a place's new thread view: what's remembered for the place stays as it was.
    if (workspace.overview || workspace.board) return;

    if (activeThreadId === null) {
      rememberPlaceView(
        {
          projectId: activeProjectId,
          worktreeId: workspace.activeWorktreeId,
          placement: workspace.activePlacement ?? 'local',
        },
        null,
      );

      return;
    }

    const open = workspace.threads.find(t => t.id === activeThreadId);
    if (
      !open ||
      open.archivedAt ||
      open.automationId ||
      isHiddenThread(open) ||
      open.privateTo
    )
      return;

    if (open.orchestratorGroupId)
      return rememberOrchestrator(open.projectId, open.id);

    rememberPlaceView(
      {
        projectId: open.projectId,
        worktreeId: open.worktreeId ?? null,
        placement: open.placement ?? 'local',
      },
      open.id,
    );
  }, [workspace]);

  // Git changes waiting in the open thread's place, and the threads there (and in any other place a job waits on).
  const checkoutProjectId = thread?.orchestratorGroupId ? null : projectId;
  const gitJobs = useMemo(
    () =>
      (workspace?.gitJobs ?? []).filter(
        j =>
          j.projectId === checkoutProjectId &&
          ((j.worktreeId === worktreeId &&
            (worktreeId !== null || j.placement === placement)) ||
            (j.also?.includes(worktreeId) &&
              (worktreeId !== null || j.placement === placement))),
      ),
    [workspace?.gitJobs, checkoutProjectId, worktreeId, placement],
  );

  const gitThreads = useMemo(() => {
    if (!gitJobs.length) return [];
    const ids = new Set<string | null>([worktreeId]);

    for (const j of gitJobs) {
      ids.add(j.worktreeId);
      for (const a of j.also ?? []) ids.add(a);
    }

    return (workspace?.threads ?? []).filter(
      t =>
        t.projectId === projectId &&
        !t.orchestratorGroupId &&
        ids.has(t.worktreeId ?? null) &&
        (t.worktreeId !== null || t.placement === placement),
    );
    // eslint-disable-next-line react-hooks/exhaustive-deps -- read again only when the jobs change, as before
  }, [gitJobs, workspace?.threads, projectId]);

  // Another non-archived thread actively running or waiting for input in the same checkout.
  const activeOtherThread = useMemo(() => {
    if (!checkoutProjectId) return null;

    return (
      (workspace?.threads ?? []).find(
        t =>
          t.id !== threadId &&
          t.archivedAt === null &&
          t.status !== 'idle' &&
          !t.orchestratorGroupId &&
          t.projectId === checkoutProjectId &&
          (t.worktreeId ?? null) === worktreeId &&
          (worktreeId !== null || t.placement === placement),
      ) ?? null
    );
  }, [workspace?.threads, threadId, checkoutProjectId, worktreeId, placement]);

  // One object per checkout, so effects keyed on it run when it changes, not on every render.
  const place = useMemo(
    () => (projectId ? {projectId, worktreeId, placement} : null),
    [projectId, worktreeId, placement],
  );

  const validProjectId = project ? checkoutProjectId : null;
  const conflictPlace = useMemo(
    () =>
      validProjectId && !localOnCloud
        ? {projectId: validProjectId, worktreeId}
        : null,
    [validProjectId, worktreeId, localOnCloud],
  );

  // Read again when a turn ends and when the workspace changes, as it does after the sidebar's branch actions.
  const conflicts = useConflicts(conflictPlace, `${running}`);
  const reloadConflicts = conflicts.reload;
  // With several agents running, pushes come in bursts as their turns start and end; one read covers a burst.
  useEffect(() => {
    if (localOnCloud) return;
    const timer = setTimeout(() => void reloadConflicts(), 300);

    return () => clearTimeout(timer);
  }, [workspace, reloadConflicts, localOnCloud]);

  return {
    worktreeId,
    placement,
    /**
     * Whether the place was read rather than guessed: a thread's comes from the workspace's list, and until it's
     * there the thread counts as Local.
     */
    known: threadId ? Boolean(thread) : Boolean(workspace),
    cloudThread,
    localOnCloud,
    /** The checkout in view, by `placeKey`. */
    place,
    key: projectId ? placeKey(projectId, worktreeId) : null,
    gitJobs,
    gitThreads,
    activeOtherThread,
    conflicts,
  };
}
