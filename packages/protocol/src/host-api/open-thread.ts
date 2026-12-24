/**
 * What a client shows: a thread, or a new one in a project. The host has one open thread for all its clients, so a
 * phone that was asleep may still show the thread another device has since moved on from.
 */
export interface Viewing {
  projectId: string | null;
  threadId: string | null;
  /** Which new thread it shows, when `threadId` is null: the `draftRevision` of the session it got. */
  draftRevision?: string;
}

/**
 * Calls that act on the host's open thread or project without naming it. A client on another device says what it shows
 * with them, so a message, an approval or a file change never lands in a thread the user wasn't looking at.
 */
const OPEN_THREAD_CALLS: ReadonlySet<string> = new Set([
  'send',
  'sendMessage',
  'queueMessage',
  'selectModel',
  'saveFile',
  'saveFileAsset',
  'createEntry',
  'renamePath',
  'duplicatePath',
  'deletePath',
]);

export function actsOnOpenThread(
  name: string,
  args: readonly unknown[],
): boolean {
  if (!OPEN_THREAD_CALLS.has(name)) return false;

  // A queued message can name its thread, and then goes there whatever is open.
  return !(
    name === 'queueMessage' &&
    (args[0] as {threadId?: unknown} | undefined)?.threadId
  );
}

/** Reads what a client sent; undefined for one that sends nothing (an older client) or nonsense. */
export function parseViewing(raw: unknown): Viewing | undefined {
  if (!raw || typeof raw !== 'object') return undefined;
  const {projectId, threadId, draftRevision} = raw as Record<string, unknown>;
  const id = (value: unknown) => value === null || typeof value === 'string';

  return id(projectId) &&
    id(threadId) &&
    (draftRevision === undefined || typeof draftRevision === 'string')
    ? (raw as Viewing)
    : undefined;
}

/**
 * Follows what a client shows from the calls it makes and the sessions it gets. A thread it just asked for counts as
 * shown at once, as the app shows it, and a late push about the one before doesn't change that.
 */
export class ViewingTracker {
  private shown: Viewing | undefined;
  private opening: string | null = null;

  get current(): Viewing | undefined {
    return this.shown;
  }

  opened(threadId: string): void {
    this.opening = threadId;
    this.shown = {projectId: this.shown?.projectId ?? null, threadId};
  }

  /** The thread asked for couldn't be opened; the next session says what is shown instead. */
  openFailed(threadId: string): void {
    if (this.opening === threadId) this.opening = null;
  }

  /** A session pushed by the host. */
  pushed(session: Viewing): void {
    if (this.opening && session.threadId !== this.opening) return;
    this.fetched(session);
  }

  /** The session, or the new thread, the client asked for, which it shows whatever was open. */
  fetched({projectId, threadId, draftRevision}: Viewing): void {
    this.opening = null;
    this.shown = {
      projectId,
      threadId,
      ...(draftRevision !== undefined && {draftRevision}),
    };
  }
}
