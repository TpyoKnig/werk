import type {StartThreadsIn} from '@n8n-werk/protocol';
import type {Placement} from '@n8n-werk/protocol/host-api/types';
import {useSyncExternalStore} from 'react';

/**
 * Whether a blank thread in a project's main checkout starts in a new worktree of its own instead, made from the
 * default branch when its first message is sent. Settings › Agent › "Start new threads in" gives the default; picking a
 * place under the composer overrides it for that project and machine until the thread starts.
 */
let startIn: StartThreadsIn = 'checkout';
const picked = new Map<string, boolean>();
const listeners = new Set<() => void>();
let version = 0;

/** A named project has a blank page of its own, so it has a pick of its own too. */
const keyOf = (projectId: string, placement: Placement, groupId?: string) =>
  `${projectId}:${placement}:${groupId ?? ''}`;

function changed() {
  version++;
  for (const l of listeners) l();
}

function subscribe(l: () => void) {
  listeners.add(l);

  return () => listeners.delete(l);
}

/** The setting's value, as the app last read it. */
export function setStartThreadsIn(value: StartThreadsIn): void {
  if (value === startIn) return;
  startIn = value;
  changed();
}

/** Whether Settings has new threads start in a new worktree. */
export const startsInNewWorktree = (): boolean => startIn === 'worktree';

/** Whether the blank thread in this project's main checkout on `placement` will get a new worktree. */
export function freshWorktree(
  projectId: string,
  placement: Placement,
  groupId?: string,
): boolean {
  return (
    picked.get(keyOf(projectId, placement, groupId)) ?? startsInNewWorktree()
  );
}

/** Picks a new worktree (true) or the main checkout (false) for the blank thread there. */
export function pickFreshWorktree(
  projectId: string,
  placement: Placement,
  on: boolean,
  groupId?: string,
): void {
  picked.set(keyOf(projectId, placement, groupId), on);
  changed();
}

/** Forgets the pick once the thread has started, so the next blank thread there follows the setting again. */
export function clearFreshWorktree(
  projectId: string,
  placement: Placement,
  groupId?: string,
): void {
  if (picked.delete(keyOf(projectId, placement, groupId))) changed();
}

/** Whether the blank thread there gets a new worktree, and whether that's the default from Settings. */
export function useFreshWorktree(
  projectId: string,
  placement: Placement,
  groupId?: string,
): {on: boolean; byDefault: boolean} {
  useSyncExternalStore(subscribe, () => version);

  return {
    on: freshWorktree(projectId, placement, groupId),
    byDefault: startsInNewWorktree(),
  };
}
