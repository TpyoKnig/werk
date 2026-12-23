import type {ThreadSummary} from '@n8n-werk/protocol/host-api/types';
import {useEffect, useMemo, useState} from 'react';

import {
  chimeTarget,
  type NeedyThread,
  needyThreads,
  nextNeedy,
} from '@/features/sidebar/next-needy';

/** A chime that played, a new object each time. */
export interface Chimed {
  threadId: string;
}

export interface NextNeedy extends NeedyThread {
  /** How many threads need the user, besides the one in sight. */
  count: number;
  /** Whether it chimed just now, so its title shows. */
  announced: boolean;
}

/** How long the title of the thread that chimed shows, counted while the window has the focus. */
const ANNOUNCE_MS = 6000;

const NO_THREADS: ThreadSummary[] = [];
const NONE_VISITED: ReadonlySet<string> = new Set();

/** The next thread that needs the user, and `take` to go to it. */
export function useNextNeedy({
  threads = NO_THREADS,
  chimed,
  botThreads,
  watchingId,
}: {
  threads?: ThreadSummary[];
  chimed: Chimed | null;
  botThreads: ReadonlyMap<string, string>;
  /** The open thread, or null while a page covers it. */
  watchingId: string | null;
}): {next: NextNeedy | null; take(): NeedyThread | null} {
  const [visited, setVisited] = useState(NONE_VISITED);
  // The last chime whose thread was opened, and the last whose title was shown long enough.
  const [followed, setFollowed] = useState<Chimed | null>(null);
  const [shown, setShown] = useState<Chimed | null>(null);
  const live = chimed === followed ? null : chimed;
  const chimedId = live?.threadId ?? null;

  const needy = useMemo(
    () => needyThreads(threads, chimedId, botThreads),
    [threads, chimedId, botThreads],
  );

  const next = nextNeedy(needy, visited, watchingId);

  // Opened, by the jump or any other way. Read from the thread rather than from `needy`, which it leaves once read.
  const source = live && threads.find(t => t.id === live.threadId);

  const chimeSeen =
    watchingId !== null &&
    source != null &&
    chimeTarget(source, botThreads) === watchingId;

  if (chimeSeen) setFollowed(chimed);

  // A thread that stopped needing the user counts as new when it needs them again.
  const kept = [...visited].filter(id => needy.some(n => n.target.id === id));
  if (kept.length !== visited.size) setVisited(new Set(kept));

  // A chime heard from another app still gets its title shown once the user comes back.
  useEffect(() => {
    if (!chimed) return;
    let timer: ReturnType<typeof setTimeout> | undefined;

    const start = () => {
      timer ??= setTimeout(() => setShown(chimed), ANNOUNCE_MS);
    };

    if (document.hasFocus()) start();
    else window.addEventListener('focus', start, {once: true});

    return () => {
      clearTimeout(timer);
      window.removeEventListener('focus', start);
    };
  }, [chimed]);

  return {
    next: next && {
      ...next,
      count: needy.filter(n => n.target.id !== watchingId).length,
      announced:
        live !== null && live !== shown && next.source.id === live.threadId,
    },
    take: () => {
      if (!next) return null;
      const {id} = next.target;
      // Every one was visited: this starts another pass.
      setVisited(before => new Set(before.has(id) ? [id] : [...before, id]));

      return next;
    },
  };
}
