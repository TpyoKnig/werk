import type {Item} from './transcript-reducer';

export type MemoryItem = Extract<Item, {kind: 'memory'}>;

/** "12.3K" for a token count. */
export function kilo(n: number): string {
  return n < 1000 ? String(n) : `${Math.round(n / 100) / 10}K`;
}

/** Why the agent continued from a summary, in a word or two for a table. */
export function resumeReason(item: MemoryItem): string {
  if (item.refused) return 'provider refused it';

  return item.limit ? 'context full' : 'cache expired';
}

/** What a memory row says: the agent's context is being, or was, replaced by observations. */
export function memoryLabel(item: MemoryItem): {
  text: string;
  hint: string;
} {
  switch (item.phase) {
    case 'observing':
      return item.forced
        ? {
            text: 'Saving memory before continuing…',
            hint: 'Context window is nearly full; the agent goes on once the summary is saved.',
          }
        : {text: 'Saving memory…', hint: 'Summarising in the background.'};

    case 'failed': {
      const retryNote = item.retrying
        ? 'Will try again shortly.'
        : 'Will try again on the next turn, or retry now.';

      return {
        text: 'Memory save failed',
        hint: item.error ? `${item.error}. ${retryNote}` : retryNote,
      };
    }

    case 'resumed':
      if (item.refused)
        return {
          text: 'Context refreshed (provider refused it)',
          hint: "The model's provider refused something in the conversation, so the agent continued from a summary. Full history is kept.",
        };

      return item.limit
        ? {
            text: 'Context refreshed (context full)',
            hint: 'Context window filled up, so the agent continued from a summary. Full history is kept.',
          }
        : {
            text: 'Context refreshed',
            hint: 'Cache expired, so the agent continued from a summary. Full history is kept.',
          };
    default:
      return item.reflected
        ? {
            text: 'Memory condensed',
            hint: 'Memory grew too long, so it was rewritten shorter.',
          }
        : {
            text: 'Memory saved',
            hint: 'Used if you return after the cache expires.',
          };
  }
}

/**
 * What a turn's memory events add up to, for its footer: the times the agent continued from memory, the memory's size
 * after the last save, and whether a save is under way. Null when there's nothing worth a chip: saves alone only change
 * what the agent would resume from, which the context page already shows.
 */
export function memorySummary(memory: MemoryItem[]): {
  resumes: MemoryItem[];
  /** The memory's size after the save before each resume, by the resume's index. */
  memoryAt: (number | undefined)[];
  memoryNow?: number;
  memoryFirst?: number;
  saves: number;
  observing: boolean;
  /** The latest memory change, when it's a save under way or one that failed: shown even without resumes. */
  pending?: MemoryItem;
} | null {
  const resumes: MemoryItem[] = [];
  const memoryAt: (number | undefined)[] = [];
  let memoryNow: number | undefined;
  let memoryFirst: number | undefined;
  let saves = 0;

  for (const m of memory) {
    if (m.phase === 'observed') {
      saves++;
      memoryFirst ??= m.tokensBefore ?? m.tokensAfter;
      if (m.tokensAfter !== undefined) memoryNow = m.tokensAfter;
    } else if (m.phase === 'resumed') {
      resumes.push(m);
      memoryAt.push(memoryNow);
    }
  }

  const last = memory.at(-1);
  const observing = last?.phase === 'observing';
  const pending =
    last?.phase === 'observing' || last?.phase === 'failed' ? last : undefined;

  if (resumes.length === 0 && !pending) return null;

  return {
    resumes,
    memoryAt,
    memoryNow,
    memoryFirst,
    saves,
    observing,
    ...(pending && {pending}),
  };
}
