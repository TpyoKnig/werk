import type {ThreadSummary} from '@n8n-werk/protocol/host-api/types';
import {useCallback, useEffect, useMemo} from 'react';

import {useLatest} from '@/lib/hooks';

import {getsTab, shownThreads, withThread} from './open-threads';
import {useStoredState} from './use-stored-state';

const NONE: readonly string[] = [];

const isIdList = (v: unknown): v is readonly string[] =>
  Array.isArray(v) && v.every(id => typeof id === 'string');

/**
 * The threads open as tabs, across projects, kept across restarts. Opening a thread, from wherever, gives it a tab;
 * closing the tab leaves the thread itself as it is.
 */
export function useOpenThreads(
  threads: readonly ThreadSummary[] | undefined,
  current: string | null,
  botProjectIds: ReadonlySet<string>,
) {
  const [open, setOpen] = useStoredState(
    'n8n-werk:open-threads',
    NONE,
    isIdList,
  );

  const live = useMemo(
    () =>
      new Set(
        (threads ?? []).filter(t => getsTab(t, botProjectIds)).map(t => t.id),
      ),
    [threads, botProjectIds],
  );

  const latestLive = useLatest(live);
  const opened = current !== null && live.has(current) ? current : null;

  // Only when another thread opens: the one on screen can have its tab closed while a new thread is on its way.
  useEffect(() => {
    if (opened) setOpen(prev => withThread(prev, opened, latestLive.current));
  }, [opened, setOpen, latestLive]);

  const shown = useMemo(
    () => shownThreads(open, live, current),
    [open, live, current],
  );

  const close = useCallback(
    (ids: readonly string[]) =>
      setOpen(prev => prev.filter(id => !ids.includes(id))),
    [setOpen],
  );

  return {shown, close};
}
