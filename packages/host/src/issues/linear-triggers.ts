import type {BranchPr} from '@n8n-werk/protocol/host-api/types';

import type {AppContext} from '../app-context';
import type {ThreadMeta} from '../stores/workspace/types';
import {advanceLinearIssue} from './linear-progress';
import {projectsEnabled} from './projects-flag';

function linkedIssue(t: ThreadMeta) {
  const link = t.issue;
  if (
    !t.archivedAt &&
    !t.reviewOf &&
    (link?.provider ?? 'linear') === 'linear' &&
    (link?.source === 'start' || link?.source === 'user')
  )
    return link.id;
}

export function createLinearTriggers(
  ctx: AppContext,
  refresh: (ctx: AppContext, projectId: string) => void | Promise<void>,
  advance = advanceLinearIssue,
  boot = Date.now(),
): {
  turnStarted(threadId: string): Promise<void> | undefined;
  threadPr(threadId: string, pr: BranchPr): Promise<void> | undefined;
  worktreePr(
    projectId: string,
    worktreeId: string,
    pr: BranchPr,
  ): Promise<void> | undefined;
} {
  const pending = new Map<string, Promise<void>>();
  const drafts = new Set<string>();

  function enabled(t: ThreadMeta) {
    if (!projectsEnabled(ctx)) return false;
    const project = ctx.store.project(t.projectId);
    if (!project) return false;
    const group =
      project.groups?.find(g =>
        t.worktreeId
          ? g.worktreeIds.includes(t.worktreeId)
          : g.id === t.workspaceGroupId,
      ) ?? project.groups?.find(g => g.id === 'default');

    return group?.autoLinearStatus !== false;
  }

  function trigger(t: ThreadMeta, target: 'started' | 'review') {
    if (!projectsEnabled(ctx)) return;
    const id = linkedIssue(t);
    if (
      !id ||
      t.linearProgress?.[target] ||
      (t.owner && t.owner.hostId !== ctx.store.hostId)
    )
      return;

    // Consume the event before any async work. A skipped action is not permission to retry on a later poll.
    try {
      ctx.store.updateThread(t.id, {
        linearProgress: {...t.linearProgress, [target]: true},
      });
    } catch (error) {
      console.warn('Could not record Linear progress', error);

      return;
    }

    if (!enabled(t)) return;

    // A PR can appear while the first turn's status update is still in flight.
    const task = (pending.get(t.id) ?? Promise.resolve())
      .then(async () => {
        const current = ctx.store.thread(t.id);
        if (!current || linkedIssue(current) !== id || !enabled(current))
          return;
        if (await advance(ctx, id, target)) await refresh(ctx, t.projectId);
      })
      .catch(error => {
        console.warn('Could not sync Linear status', error);
        ctx.env.desktop?.notify?.({
          title: 'Linear sync failed',
          body: 'Check the issue status in Linear.',
          threadId: t.id,
        });
      })
      .finally(() => {
        if (pending.get(t.id) === task) pending.delete(t.id);
      });

    pending.set(t.id, task);

    return task;
  }

  // Threads without a worktree share the main checkout, so `worktreeId` may be absent.
  function worktreePr(
    projectId: string,
    worktreeId: string | null | undefined,
    pr: BranchPr,
  ) {
    const linked = ctx.store.threads.filter(
      t =>
        t.projectId === projectId &&
        (t.worktreeId || null) === (worktreeId || null) &&
        linkedIssue(t),
    );

    // The PR belongs to the checkout. Don't guess which ticket it concerns when threads share it.
    if (!linked.length || new Set(linked.map(linkedIssue)).size !== 1) return;
    // Keep the same owner for a draft and its review transition when a follow-up thread joins.
    const first = linked.sort((a, b) => a.createdAt - b.createdAt)[0];
    if (first) return observe(first, pr);
  }

  function observe(t: ThreadMeta, pr: BranchPr) {
    if (t.linearProgress?.review || !linkedIssue(t)) return;
    const key = t.id + ':' + pr.url;
    if (pr.state === 'draft') drafts.add(key);
    if (pr.state !== 'open') return;
    // Polls also return PRs already open at startup. Only act on new ones or a witnessed draft becoming ready.
    if (
      !drafts.delete(key) &&
      (!pr.createdAt || pr.createdAt < Math.max(boot, t.createdAt))
    )
      return;

    return trigger(t, 'review');
  }

  return {
    turnStarted(threadId: string) {
      const t = ctx.store.thread(threadId);
      if (!t || !linkedIssue(t) || t.linearProgress?.started) return;
      // The registry has appended the live event. Older threads have no marker; their history still counts.
      const events = ctx.threads.cachedEvents(threadId);
      if (
        !events.length ||
        events.findIndex(e => e.type === 'turn.started') !== events.length - 1
      )
        return;

      return trigger(t, 'started');
    },
    threadPr(threadId: string, pr: BranchPr) {
      const t = ctx.store.thread(threadId);
      if (!t || !linkedIssue(t)) return;

      return worktreePr(t.projectId, t.worktreeId, pr);
    },
    worktreePr,
  };
}
