import type {ThreadSummary} from '@n8n-werk/protocol/host-api/types';

/** How many threads keep a tab; past it, the one opened first drops out. */
const MAX_OPEN = 30;

/**
 * Whether a thread gets a tab once it's opened: the ones the sidebar lists under a project. Not an archived one, a
 * bot's or an Orchestrator's conversation, nor a thread that's kept out of the lists (an agent review, a bot's own).
 */
export const getsTab = (
  t: ThreadSummary,
  botProjectIds: ReadonlySet<string>,
): boolean =>
  t.archivedAt === null &&
  !t.orchestratorGroupId &&
  !t.privateTo &&
  !t.reviewOf &&
  !t.automationId &&
  !botProjectIds.has(t.projectId);

/** The open threads once `id` is opened: at the end when it's new, where it was otherwise. Ones that went are dropped. */
export function withThread(
  open: readonly string[],
  id: string,
  live: ReadonlySet<string>,
): readonly string[] {
  if (open.includes(id)) return open;

  return [...open.filter(o => live.has(o)), id].slice(-MAX_OPEN);
}

/**
 * The threads the strip lists, in the order they were opened. The one on screen is always among them (null for a new
 * thread that hasn't started), at the end when it has no tab of its own.
 */
export function shownThreads(
  open: readonly string[],
  live: ReadonlySet<string>,
  current: string | null,
): (string | null)[] {
  const shown = open.filter(id => live.has(id) || id === current);

  return current !== null && shown.includes(current)
    ? shown
    : [...shown, current];
}

/** The thread to show once the tab of `closing`, the one on screen, closes: the next one, else the one before. */
export function threadAfter(
  shown: readonly (string | null)[],
  closing: string | null,
): string | null {
  const at = shown.indexOf(closing);

  return shown[at + 1] ?? shown[at - 1] ?? null;
}

/** A thread's stop among the strip's tabs, when it isn't the one on screen (which goes by `CHAT`). */
const STOP = 'thread:';
export const threadStop = (id: string) => STOP + id;
export const threadOfStop = (stop: string) =>
  stop.startsWith(STOP) ? stop.slice(STOP.length) : null;
