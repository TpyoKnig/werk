import type {ThreadSummary} from '@n8n-werk/protocol/host-api/types';
import {useCallback, useSyncExternalStore} from 'react';

export interface ThreadGroup {
  root: ThreadSummary;
  children: ThreadSummary[];
}

const byRecent = (a: ThreadSummary, b: ThreadSummary) =>
  b.updatedAt - a.updatedAt;

/** How a place lists its threads: the pinned ones first, each part newest first. */
export const pinnedThenRecent = (a: ThreadSummary, b: ThreadSummary) =>
  Number(Boolean(b.pinned)) - Number(Boolean(a.pinned)) || byRecent(a, b);

/**
 * Group threads belonging to a single place (no-git project, main checkout, or one worktree) into
 * parent + same-place children. Threads whose parent lives in a different worktree or is archived
 * stay top-level here, so a thread never nests children from other branches or worktrees.
 * Multi-level chains within the same place flatten to one level under their top-most root.
 */
export function groupPlaceThreads(
  threads: readonly ThreadSummary[],
): ThreadGroup[] {
  const byId = new Map<string, ThreadSummary>();
  for (const t of threads) byId.set(t.id, t);

  const rootOf = (t: ThreadSummary): ThreadSummary => {
    let cur = t;
    const seen = new Set<string>([cur.id]);

    while (cur.startedBy && !seen.has(cur.startedBy)) {
      const next = byId.get(cur.startedBy);
      if (!next) break;
      cur = next;
      seen.add(cur.id);
    }

    return cur;
  };

  const groups = new Map<string, ThreadGroup>();

  for (const t of threads) {
    const r = rootOf(t);
    let g = groups.get(r.id);

    if (!g) {
      g = {root: r, children: []};
      groups.set(r.id, g);
    }

    if (t.id !== r.id) {
      g.children.push(t);
    }
  }

  const list = [...groups.values()];

  for (const g of list) {
    g.children.sort(byRecent);
  }

  const latestActivity = (g: ThreadGroup) => {
    const newestChild = g.children[0];

    return newestChild
      ? Math.max(g.root.updatedAt, newestChild.updatedAt)
      : g.root.updatedAt;
  };

  // A pinned thread leads its place's list, its sub-threads with it.
  list.sort(
    (a, b) =>
      Number(Boolean(b.root.pinned)) - Number(Boolean(a.root.pinned)) ||
      latestActivity(b) - latestActivity(a),
  );

  return list;
}

export function groupContains(
  group: ThreadGroup,
  threadId: string | null,
): boolean {
  if (!threadId) return false;

  return (
    group.root.id === threadId || group.children.some(c => c.id === threadId)
  );
}

/** Session-only expanded state for nested thread groups (collapsed by default). */
const expandedIds = new Set<string>();
let expandedVersion = 0;
const expandedListeners = new Set<() => void>();

const subscribeExpanded = (l: () => void) => {
  expandedListeners.add(l);

  return () => {
    expandedListeners.delete(l);
  };
};

export function useThreadGroupExpanded(
  rootId: string,
): readonly [boolean, () => void] {
  useSyncExternalStore(subscribeExpanded, () => expandedVersion);
  const toggle = useCallback(() => {
    if (expandedIds.has(rootId)) expandedIds.delete(rootId);
    else expandedIds.add(rootId);
    expandedVersion++;
    expandedListeners.forEach(l => l());
  }, [rootId]);

  return [expandedIds.has(rootId), toggle] as const;
}
