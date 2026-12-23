import type {ThreadSummary} from '@n8n-werk/protocol/host-api/types';

/** A place the jump to the next thread goes. */
export interface NeedyThread {
  /** The thread to open. */
  target: ThreadSummary;
  /** The thread with the news: `target` itself, unless that's a thread a bot runs for itself, which no list shows. */
  source: ThreadSummary;
}

/** Waiting first, then failed or interrupted, then finished and unread; null when it needs nothing (or is running). */
function urgency(t: ThreadSummary): number | null {
  if (t.status === 'waiting') return 0;
  if (t.status === 'running') return null;
  if (t.failed || t.interrupted) return 1;

  return t.unread ? 2 : null;
}

/** The thread to open for one that chimed: itself, or the bot's conversation for a thread a bot runs for itself. */
export function chimeTarget(
  source: ThreadSummary,
  botThreads: ReadonlyMap<string, string>,
): string | undefined {
  return source.privateTo ? botThreads.get(source.privateTo) : source.id;
}

/**
 * The threads that need the user, in the order to go through them: the one that last chimed, then the most urgent,
 * the longest waiting first. A bot's own threads count only for the chime, and lead to the bot's conversation.
 */
export function needyThreads(
  threads: readonly ThreadSummary[],
  chimedId: string | null,
  /** Each bot's conversation, by the bot's id. */
  botThreads: ReadonlyMap<string, string>,
): NeedyThread[] {
  const needy = threads
    .filter(
      t =>
        !t.archivedAt &&
        !t.reviewOf &&
        !t.privateTo &&
        !t.automationId &&
        urgency(t) !== null,
    )
    .sort((a, b) => urgency(a)! - urgency(b)! || a.updatedAt - b.updatedAt)
    .map((t): NeedyThread => ({target: t, source: t}));

  const source = chimedId ? threads.find(t => t.id === chimedId) : undefined;
  if (!source?.unread || source.archivedAt || urgency(source) === null)
    return needy;

  const targetId = chimeTarget(source, botThreads);
  const target = threads.find(t => t.id === targetId);
  if (!target) return needy;

  return [{target, source}, ...needy.filter(n => n.target.id !== target.id)];
}

/**
 * The one to go to next: the first not visited in this pass, or the first again once all were. A waiting thread still
 * waits after it's been opened, so without `visited` two of them would keep the rest out of reach.
 */
export function nextNeedy(
  needy: readonly NeedyThread[],
  visited: ReadonlySet<string>,
  /** The thread in sight, which there's no point going to. */
  watchingId: string | null,
): NeedyThread | null {
  const others = needy.filter(n => n.target.id !== watchingId);

  return others.find(n => !visited.has(n.target.id)) ?? others[0] ?? null;
}
