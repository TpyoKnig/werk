import type {
  Placement,
  WorktreeStatus,
} from '@n8n-werk/protocol/host-api/types';
import {useCallback, useEffect, useMemo, useRef, useState} from 'react';

import {cachedWorktreeStatus} from '@/features/sidebar';
import {host, local} from '@/lib/host';

/** Aligned with `useGitState` and `useWorktreeStatus` so turn-end bursts coalesce. */
const REFRESH_DELAY_MS = 400;

/** Last loaded status per checkout so switching projects never drops git tabs while waiting to re-fetch. */
const MAX_CHECKOUT_GIT_CACHE = 60;
const checkoutGitCache = new Map<string, WorktreeStatus>();

function setCheckoutGitCache(key: string, status: WorktreeStatus): void {
  checkoutGitCache.delete(key);
  checkoutGitCache.set(key, status);

  if (checkoutGitCache.size > MAX_CHECKOUT_GIT_CACHE) {
    const oldest = checkoutGitCache.keys().next().value;
    if (oldest !== undefined) checkoutGitCache.delete(oldest);
  }
}

/**
 * Whether a project's main checkout on one machine (this computer's, or its cloud machine's) is a git repository, and
 * the branch it's on, for the title bar. Starts from what the sidebar last saw, then asks git again when `signature`
 * changes and when the window regains focus. Null while unknown, and for no project.
 */
export type CheckoutGit = Pick<
  WorktreeStatus,
  'git' | 'branch' | 'defaultBranch' | 'current'
> & {
  reload: () => void;
};

export function useCheckoutGit(
  projectId: string | null,
  placement: Placement,
  enabled: boolean,
  signature: string,
): CheckoutGit | null {
  const key = `${placement}:${projectId}`;

  const start = useMemo(
    () =>
      projectId
        ? (checkoutGitCache.get(key) ??
          cachedWorktreeStatus(projectId, placement))
        : null,
    [key, projectId, placement],
  );

  const [read, setRead] = useState<{
    key: string;
    status: WorktreeStatus;
  } | null>(null);

  const [reloads, setReloads] = useState(0);
  const reload = useCallback(() => setReloads(n => n + 1), []);
  const shownKey = useRef<string | null>(null);
  const lastReloads = useRef(0);

  useEffect(() => {
    if (!projectId || !enabled) return;
    let live = true;

    const load = () =>
      void host
        .getWorktreeStatus(projectId, placement)
        .then(status => {
          if (!status) return;
          setCheckoutGitCache(key, status);
          if (live) setRead({key, status});
        })
        .catch(() => undefined);

    // Switching projects or explicit reloads read right away; turns end in bursts so signature updates wait.
    const immediate =
      shownKey.current !== key || lastReloads.current !== reloads;

    shownKey.current = key;
    lastReloads.current = reloads;
    let timer = setTimeout(load, immediate ? 0 : REFRESH_DELAY_MS);

    const schedule = () => {
      clearTimeout(timer);
      timer = setTimeout(load, REFRESH_DELAY_MS);
    };

    // Another thread or terminal committing/pulling in the same checkout updates the watcher even without focus changes.
    const offWatch =
      placement === 'local' ? local()?.onCheckoutChanged(schedule) : undefined;

    window.addEventListener('focus', load);

    return () => {
      live = false;
      clearTimeout(timer);
      offWatch?.();
      window.removeEventListener('focus', load);
    };
  }, [key, projectId, placement, enabled, signature, reloads]);

  // Never another project's (or machine's) answer while this one's is on its way.
  const status = read?.key === key ? read.status : start;
  const git = status?.git;
  const branch = status?.branch;
  const defaultBranch = status?.defaultBranch;
  const current = status?.current;

  return useMemo(
    () =>
      git !== undefined && current
        ? {
            git,
            branch: branch ?? null,
            defaultBranch: defaultBranch ?? null,
            current,
            reload,
          }
        : null,
    [git, branch, defaultBranch, current, reload],
  );
}
