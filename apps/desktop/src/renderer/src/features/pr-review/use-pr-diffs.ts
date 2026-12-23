import type {DiffScope} from '@n8n-werk/protocol/host-api/types';
import {useCallback, useEffect, useRef, useState} from 'react';

import type {LoadedDiff} from '@/features/changes/use-file-diffs';
import {host} from '@/lib/host';
import {ipcErrorMessage} from '@/lib/ipc-error';
import {LruMap} from '@/lib/lru-map';

import {DIFF_TIMEOUT_MS, diffBatches} from './pr-review-logic';

/** Files per request: small enough that the first cards fill in at once, big enough not to queue many calls. */
const BATCH = 4;
/** Requests in flight at a time. */
const PARALLEL = 2;

/** Each session's diffs by head, so going back to a PR shows them at once. */
const cache = new LruMap<string, Map<string, LoadedDiff>>(8);

const EMPTY = new Map<string, LoadedDiff>();

export interface PrDiffs {
  diffs: Map<string, LoadedDiff>;
  /** When each file's diff was asked for, for the ones still loading. */
  asked: Map<string, number>;
  /** Asks for one file's diff again, e.g. after it took too long. */
  retry(path: string): void;
}

/**
 * The PR's diffs, loaded a few files at a time in `paths` order, each shown as soon as its request returns rather than
 * once all of them have. Unlike the thread's `useFileDiffs` nothing reloads while it shows: the head moving (`version`)
 * loads it all again.
 */
export function usePrDiffs(
  threadId: string | null,
  paths: readonly string[],
  version: number,
  scope: DiffScope,
): PrDiffs {
  const key = threadId ? `${threadId}\0${scope.base}\0${version}` : null;
  const [state, setState] = useState<{
    key: string | null;
    diffs: Map<string, LoadedDiff>;
    asked: Map<string, number>;
  }>(() => ({
    key,
    diffs: (key && cache.get(key)) || EMPTY,
    asked: new Map(),
  }));

  const shown =
    state.key === key
      ? state
      : {key, diffs: (key && cache.get(key)) || EMPTY, asked: new Map()};

  if (state.key !== key) setState(shown);

  // What's been asked for under the current key, so a render while requests run doesn't ask again.
  const requested = useRef<{key: string | null; paths: Set<string>}>({
    key: null,
    paths: new Set(),
  });

  const merge = useCallback(
    (forKey: string, got: [string, LoadedDiff][]) =>
      setState(prev => {
        if (prev.key !== forKey) return prev;
        const diffs = new Map(prev.diffs);
        const asked = new Map(prev.asked);

        for (const [p, d] of got) {
          diffs.set(p, d);
          asked.delete(p);
        }

        cache.set(forKey, diffs);

        return {...prev, diffs, asked};
      }),
    [],
  );

  const load = useCallback(
    async (forKey: string, batch: string[]) => {
      if (!threadId) return;
      const at = Date.now();
      setState(prev => {
        if (prev.key !== forKey) return prev;
        const asked = new Map(prev.asked);
        for (const p of batch) asked.set(p, at);

        return {...prev, asked};
      });

      const got = await host.getFileDiffs(threadId, batch, scope).then(
        (ds): LoadedDiff[] => ds,
        (err): LoadedDiff[] => batch.map(() => ({error: ipcErrorMessage(err)})),
      );

      merge(
        forKey,
        batch.map((p, i) => [p, got[i] ?? {error: 'No diff came back.'}]),
      );
    },
    [threadId, scope, merge],
  );

  const pathsKey = paths.join('\n');

  useEffect(() => {
    if (!key) return;
    if (requested.current.key !== key)
      requested.current = {key, paths: new Set()};
    const asked = requested.current.paths;
    const batches = diffBatches(
      pathsKey ? pathsKey.split('\n') : [],
      cache.get(key) ?? EMPTY,
      asked,
      BATCH,
    );

    if (batches.length === 0) return;
    for (const b of batches) for (const p of b) asked.add(p);
    let next = 0;

    // A few requests at a time, each taking the next batch as it finishes, or once it's taken too long: a request that
    // hangs then shows as late on its cards (Retry) without holding up the files queued behind it. Requests run on past
    // a re-render; one for another key, or one that answers late, lands only where it still fits (see `merge`).
    const worker = async () => {
      while (next < batches.length)
        await Promise.race([
          load(key, batches[next++]!),
          new Promise(done => setTimeout(done, DIFF_TIMEOUT_MS)),
        ]);
    };

    for (let i = 0; i < Math.min(PARALLEL, batches.length); i++) void worker();
  }, [key, pathsKey, load]);

  // A diff that failed is dropped first, so its card waits for the new answer rather than keep the old error.
  const retry = useCallback(
    (path: string) => {
      if (!key) return;
      setState(prev => {
        if (prev.key !== key || !prev.diffs.has(path)) return prev;
        const diffs = new Map(prev.diffs);
        diffs.delete(path);
        cache.set(key, diffs);

        return {...prev, diffs};
      });

      void load(key, [path]);
    },
    [key, load],
  );

  return {diffs: shown.diffs, asked: shown.asked, retry};
}
