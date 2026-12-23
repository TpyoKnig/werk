import {isHiddenThread} from '../pr-review/hidden-thread';
import type {ThreadMeta} from '../stores/workspace-store';

/**
 * What opens when `thread` is archived while open, as its project's column lists them (most recently active first):
 * the thread below it, the one above when it was the last, or none when it was the only one. Automation runs, agent
 * reviews and bots' own threads aren't listed there, so archiving one has nothing to move on to. The sidebar passes its own pick when the
 * thread is archived from a list; this is for the rest (the tab's menu, the changes bar).
 */
export function threadAfterArchive(
  threads: readonly ThreadMeta[],
  thread: ThreadMeta,
): ThreadMeta | undefined {
  if (thread.automationId || isHiddenThread(thread) || thread.privateTo)
    return undefined;
  const list = threads
    .filter(
      t =>
        t.id === thread.id ||
        (!t.archivedAt &&
          !t.automationId &&
          !isHiddenThread(t) &&
          !t.privateTo &&
          t.projectId === thread.projectId),
    )
    .toSorted((a, b) => b.updatedAt - a.updatedAt);

  const i = list.findIndex(t => t.id === thread.id);
  if (i === -1) return undefined;

  return list[i + 1] ?? list[i - 1];
}

type SubthreadNode = Pick<
  ThreadMeta,
  'id' | 'startedBy' | 'archivedAt' | 'projectId' | 'worktreeId' | 'placement'
>;

const sameThreadPlace = (a: SubthreadNode, b: SubthreadNode) =>
  a.projectId === b.projectId &&
  (a.worktreeId ?? null) === (b.worktreeId ?? null) &&
  (a.placement ?? 'local') === (b.placement ?? 'local');

/**
 * Expands `ids` with every non-archived same-place descendant thread (transitively via `startedBy`), keeping the
 * given `ids` first, skipping already-archived descendants (while still traversing through them), and guarding
 * against cycles. Threads in a different project, worktree, or placement are detached and never cascaded.
 */
export function expandWithSubthreads(
  threads: readonly SubthreadNode[],
  ids: readonly string[],
): string[] {
  const byId = new Map<string, SubthreadNode>();
  for (const t of threads) byId.set(t.id, t);

  const byParent = new Map<string, SubthreadNode[]>();

  for (const t of threads) {
    if (!t.startedBy) continue;
    const parent = byId.get(t.startedBy);
    if (!parent || !sameThreadPlace(parent, t)) continue;
    let kids = byParent.get(t.startedBy);

    if (!kids) {
      kids = [];
      byParent.set(t.startedBy, kids);
    }

    kids.push(t);
  }

  const seen = new Set<string>();
  const result: string[] = [];
  const queue: string[] = [];

  for (const id of ids) {
    if (seen.has(id)) continue;
    seen.add(id);
    result.push(id);
    queue.push(id);
  }

  for (let i = 0; i < queue.length; i++) {
    const kids = byParent.get(queue[i]!);
    if (!kids) continue;

    for (const kid of kids) {
      if (seen.has(kid.id)) continue;
      seen.add(kid.id);
      if (!kid.archivedAt) result.push(kid.id);
      queue.push(kid.id);
    }
  }

  return result;
}
