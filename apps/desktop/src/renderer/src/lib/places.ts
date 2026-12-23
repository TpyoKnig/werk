import type {Placement, ThreadSummary} from '@n8n-werk/protocol/host-api/types';

import {isHiddenThread} from './hidden-thread';
import {host} from './host';
import {viewState} from './view-state';

/**
 * One checkout of a project: a worktree, or the main checkout (null). The main checkout is one per placement, so its
 * `placement` says which (Local when left out); a worktree is on one machine already.
 */
export interface Place {
  projectId: string;
  worktreeId: string | null;
  placement?: Placement;
}

/** Project chats have no checkout even when synced with local placement. */
export function usesLocalCheckout(thread: ThreadSummary | undefined): boolean {
  return (
    !!thread && !thread.orchestratorGroupId && thread.placement !== 'cloud'
  );
}

/** A checkout's key, e.g. for the conflicts page: its worktree, or the main checkout. */
export const placeKey = (projectId: string, worktreeId: string | null) =>
  `${projectId}:${worktreeId ?? ''}`;

/**
 * A new thread's page in a place: its unsent text, files and tabs belong to that place alone. A sub-thread being
 * drafted under `parentId` has a page of its own, so each thread can have one alongside its place's.
 */
export const newThreadKey = (
  projectId: string,
  worktreeId: string | null,
  placement: Placement,
  parentId: string | null = null,
  groupId?: string,
): string => {
  const key = `new:${projectId}:${worktreeId ?? placement}`;
  if (parentId) return `${key}/${parentId}`;

  // Plain projects share a checkout. Leave the parent slot empty for their separate drafts.
  return !worktreeId && groupId && groupId !== 'default'
    ? `${key}//${groupId}`
    : key;
};

/** A new thread page's key read back: its project, its place ('local', 'cloud' or a worktree's id) and its parent or group. */
export function parseNewThreadKey(key: string): {
  projectId: string;
  place: string;
  parentId: string | null;
  groupId?: string;
} | null {
  if (!key.startsWith('new:')) return null;
  const rest = key.slice('new:'.length);
  const at = rest.indexOf(':');
  if (at < 0) return null;
  const [place = '', parentId, groupId] = rest.slice(at + 1).split('/');

  return {
    projectId: rest.slice(0, at),
    place,
    parentId: parentId || null,
    groupId,
  };
}

/** Whether two places are the same checkout. */
export const samePlace = (a: Place, b: Place) =>
  a.projectId === b.projectId &&
  a.worktreeId === b.worktreeId &&
  (a.worktreeId !== null ||
    (a.placement ?? 'local') === (b.placement ?? 'local'));

/**
 * The place's latest thread among those the sidebar lists there: archived threads and runs of the old automations
 * (listed with the bot that took each over) are left out.
 */
export function latestThreadIn(
  threads: readonly ThreadSummary[],
  place: Place,
): ThreadSummary | null {
  let latest: ThreadSummary | null = null;

  for (const t of threads) {
    if (
      t.orchestratorGroupId ||
      t.archivedAt ||
      t.automationId ||
      isHiddenThread(t) ||
      t.privateTo
    )
      continue;
    if (
      !samePlace(
        {
          projectId: t.projectId,
          worktreeId: t.worktreeId ?? null,
          placement: t.placement,
        },
        place,
      )
    )
      continue;
    if (!latest || t.updatedAt > latest.updatedAt) latest = t;
  }

  return latest;
}

/** Goes to a place: its latest thread, or a new one there when it has none. */
export async function openPlace(
  threads: readonly ThreadSummary[],
  place: Place,
): Promise<void> {
  const latest = latestThreadIn(threads, place);

  if (latest) await host.openThread(latest.id);
  else
    await host.newThread(
      place.projectId,
      place.worktreeId ?? undefined,
      place.placement,
    );
}

/** A place's key for what it last showed: Local and Cloud's main checkouts are two places. */
const viewKey = (place: Place) =>
  `${place.projectId}:${place.worktreeId ?? place.placement ?? 'local'}`;

const VIEWS_KEY = 'placeViews';
const PROJECT_PLACES_KEY = 'projectPlaces';

export const MAX_PLACE_VIEWS = 200;
export const MAX_PROJECT_PLACES = 200;

const kept = <T>(key: string): Record<string, T> => {
  const value = viewState.get(key);

  return typeof value === 'object' && value !== null && !Array.isArray(value)
    ? {...(value as Record<string, T>)}
    : {};
};

/**
 * Sets `key` as the most recently used entry in `record` and drops the oldest keys when over `max`.
 * Deleting before re-inserting moves `key` to the end of insertion order.
 */
function putLru<T>(
  record: Record<string, T>,
  key: string,
  value: T,
  max: number,
): void {
  delete record[key];
  record[key] = value;

  const keys = Object.keys(record);

  if (keys.length > max) {
    const excess = keys.length - max;
    for (let i = 0; i < excess; i++) delete record[keys[i]!];
  }
}

/** What each place last showed: a thread's id, or null for its new thread view. Kept by the host across restarts. */
const lastViews = (): Record<string, string | null> => kept(VIEWS_KEY);

/** The place each project was last in, so going back to a project lands in its checkout as it was left. */
const lastPlaces = (): Record<string, Place> => kept(PROJECT_PLACES_KEY);

/** Project chat has no checkout. Preserve the last place as a fallback if the chat is removed. */
const orchestratorKey = (projectId: string) => 'lastOrchestrator.' + projectId;

export function rememberOrchestrator(
  projectId: string,
  threadId: string | undefined,
): void {
  const key = orchestratorKey(projectId);
  if (viewState.get(key) !== threadId) viewState.set(key, threadId);
}

async function findThread(
  threads: readonly ThreadSummary[],
  projectId: string,
  last: string,
): Promise<ThreadSummary | undefined> {
  let thread = threads.find(t => t.id === last);

  if (!thread && typeof host.listProjectThreads === 'function') {
    try {
      let offset = 0;

      for (;;) {
        const page = await host.listProjectThreads(projectId, {
          limit: 1000,
          offset,
        });

        thread = page.threads.find(t => t.id === last);
        if (thread || !page.hasMore || page.threads.length === 0) break;
        offset += page.threads.length;
      }
    } catch {
      // Fall back to local threads if the host query fails.
    }
  }

  return thread;
}

/** Notes what a place shows now (a thread, or null for its new thread view), so going back to it returns there. */
export function rememberPlaceView(place: Place, threadId: string | null): void {
  rememberOrchestrator(place.projectId, undefined);
  const key = viewKey(place);
  const views = lastViews();
  const places = lastPlaces();
  const prev = places[place.projectId];
  const samePlaceAsBefore = prev !== undefined && samePlace(prev, place);

  if (
    key in views &&
    views[key] === threadId &&
    samePlaceAsBefore &&
    Object.keys(views).length <= MAX_PLACE_VIEWS &&
    Object.keys(places).length <= MAX_PROJECT_PLACES
  )
    return;

  putLru(views, key, threadId, MAX_PLACE_VIEWS);
  putLru(places, place.projectId, place, MAX_PROJECT_PLACES);
  viewState.set(VIEWS_KEY, views);
  viewState.set(PROJECT_PLACES_KEY, places);
}

/**
 * Goes back to a project as it was left: the place it was last in, as that place was left. A project never visited
 * opens its latest thread anywhere, or a new thread on Local when it has none.
 */
export async function returnToProject(
  threads: readonly ThreadSummary[],
  projectId: string,
  projectsOn: boolean,
): Promise<void> {
  const id = projectsOn && viewState.get(orchestratorKey(projectId));

  if (typeof id === 'string') {
    const chat = await findThread(threads, projectId, id);

    if (
      chat?.projectId === projectId &&
      chat.orchestratorGroupId &&
      !chat.archivedAt &&
      !chat.privateTo &&
      !chat.automationId &&
      !chat.reviewOf
    ) {
      await host.openThread(chat.id);

      return;
    }
  }

  const last = lastPlaces()[projectId];

  if (last) {
    try {
      await returnToPlace(threads, last);

      return;
    } catch {
      // Stale saved place (e.g. a removed worktree): fall back to the project's latest thread or main checkout.
    }
  }

  let latest: ThreadSummary | null = null;

  for (const t of threads) {
    if (t.projectId !== projectId || (!projectsOn && t.orchestratorGroupId))
      continue;
    if (t.archivedAt || t.automationId || isHiddenThread(t) || t.privateTo)
      continue;
    if (!latest || t.updatedAt > latest.updatedAt) latest = t;
  }

  if (latest) await host.openThread(latest.id);
  else await host.newThread(projectId);
}

/**
 * Goes back to a place as it was left: the thread last open there, or its new thread view. A place never visited, or
 * whose thread is gone (archived, deleted, moved elsewhere), opens like `openPlace`.
 */
export async function returnToPlace(
  threads: readonly ThreadSummary[],
  place: Place,
): Promise<void> {
  const key = viewKey(place);
  const views = lastViews();
  const last = views[key];

  if (key in views && last === null) {
    try {
      await host.newThread(
        place.projectId,
        place.worktreeId ?? undefined,
        place.placement,
      );
    } catch (err) {
      if (!place.worktreeId || !/worktree not found/i.test(String(err)))
        throw err;
      await host.newThread(place.projectId, undefined, place.placement);
    }

    return;
  }

  const thread = last
    ? await findThread(threads, place.projectId, last)
    : undefined;

  if (
    thread &&
    !thread.orchestratorGroupId &&
    !thread.archivedAt &&
    samePlace(
      {
        projectId: thread.projectId,
        worktreeId: thread.worktreeId ?? null,
        placement: thread.placement,
      },
      place,
    )
  )
    await host.openThread(thread.id);
  else {
    try {
      await openPlace(threads, place);
    } catch (err) {
      if (!place.worktreeId || !/worktree not found/i.test(String(err)))
        throw err;
      await openPlace(threads, {
        projectId: place.projectId,
        worktreeId: null,
        placement: place.placement,
      });
    }
  }
}

/** What the agent is asked when a merge or rebase hit conflicts, from the sidebar's notice or the conflicts page. */
export const RESOLVE_CONFLICTS_PROMPT =
  "A merge or rebase here hit conflicts. Resolve them: look at `git status`, fix each conflicted file, stage them and finish the merge or rebase. Don't discard either side's changes without saying so.";

/**
 * The message asking the agent to resolve conflicts, paired with the intent that marks it as a conflict-resolution
 * card in the thread so a typed message is never mistaken for one.
 */
export function resolveConflictsRequest(
  paths: string[] = [],
  operation?: 'merge' | 'rebase',
): {text: string; intent: import('@n8n-werk/protocol').MessageIntent} {
  return {
    text: RESOLVE_CONFLICTS_PROMPT,
    intent: operation
      ? {kind: 'resolve', paths, operation}
      : {kind: 'resolve', paths},
  };
}
