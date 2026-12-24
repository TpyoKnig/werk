import {useCallback, useSyncExternalStore} from 'react';

import {viewState} from '@/lib/view-state';

/**
 * Which places the user folded in each project's Threads list, and how many threads each open one shows. Every place
 * starts open; once the user folds or opens one, that choice stays, whatever page or tab they go to and after a
 * restart. Folds live in the host's view state, keyed by project and then place ('local', 'cloud' or a worktree's id).
 * How far a place's list was shown out is kept for the session only, so it survives moving around but not a restart.
 */

/** Each project's folded places, in the host's view state. */
const KEY = 'placeFolds';

/** Default keeps the keys saved before workspaces had multiple project folders. */
export function folderFoldScope(placement: string, groupId: string): string {
  return groupId === 'default' ? placement : `${placement}:group:${groupId}`;
}

/** A named project's own threads share the main checkout's place, and fold apart from it. */
export function projectThreadsKey(placement: string, groupId: string): string {
  return `${folderFoldScope(placement, groupId)}:threads`;
}

/** How many threads an open place shows, and how many more each "Show more" adds. */
export const PAGE = 5;

const listeners = new Set<() => void>();
const emit = () => listeners.forEach(l => l());

const subscribe = (l: () => void) => {
  listeners.add(l);

  return () => {
    listeners.delete(l);
  };
};

let cache: Record<string, readonly string[]> | null = null;

/** Every project's folded places; the same object until they change, as useSyncExternalStore needs. */
function folds(): Record<string, readonly string[]> {
  if (cache) return cache;
  const value = viewState.get(KEY);
  cache =
    typeof value === 'object' && value !== null
      ? (value as Record<string, readonly string[]>)
      : {};

  return cache;
}

const EMPTY: readonly string[] = [];

function setFolded(projectId: string, place: string, folded: boolean) {
  const all = folds();
  const own = all[projectId] ?? EMPTY;
  if (own.includes(place) === folded) return;
  const next = folded ? [...own, place] : own.filter(p => p !== place);
  const {[projectId]: _, ...rest} = all;
  cache = next.length ? {...rest, [projectId]: next} : rest;
  viewState.set(KEY, cache);
  emit();
}

// Another window or device folded a place: read them again.
viewState.subscribe(KEY, () => {
  cache = null;
  emit();
});

/** The project's folded places, and a way to fold or open one. */
export function usePlaceFolds(
  projectId: string,
): readonly [ReadonlySet<string>, (place: string, folded: boolean) => void] {
  const own = useSyncExternalStore(
    subscribe,
    () => folds()[projectId] ?? EMPTY,
  );

  const set = useCallback(
    (place: string, folded: boolean) => setFolded(projectId, place, folded),
    [projectId],
  );

  return [new Set(own), set] as const;
}

/** How many threads each open place shows, by `projectId:place`, for this session. */
const limits = new Map<string, number>();
let limitsVersion = 0;
const limitListeners = new Set<() => void>();

const subscribeLimits = (l: () => void) => {
  limitListeners.add(l);

  return () => {
    limitListeners.delete(l);
  };
};

/** How many threads a place shows, and a way to change it (null goes back to the first page). */
export function usePlaceLimit(
  projectId: string,
  place: string,
): readonly [number, (limit: number | null) => void] {
  const key = `${projectId}:${place}`;
  useSyncExternalStore(subscribeLimits, () => limitsVersion);

  const set = useCallback(
    (limit: number | null) => {
      if (limit === null || limit <= PAGE) limits.delete(key);
      else limits.set(key, limit);
      limitsVersion++;
      limitListeners.forEach(l => l());
    },
    [key],
  );

  return [limits.get(key) ?? PAGE, set] as const;
}
