import {useCallback, useMemo} from 'react';

import {useKeptByKey} from '@/lib/kept-tabs';

import {isTabMark, type TabColor, type TabMark, withMark} from './tab-marks';

/**
 * The pins and colours the user gave the tabs of a thread (or of a new thread's page), kept across restarts like
 * the tabs they're on.
 */
export function useTabMarks(key: string | null) {
  const [byKey, setByKey] = useKeptByKey('rokura.tabMarks', isTabMark);

  const marks = useMemo(
    () => new Map((key ? (byKey.get(key) ?? []) : []).map(m => [m.id, m])),
    [byKey, key],
  );

  /** Pins or unpins a tab, or sets its colour (null for none). */
  const set = useCallback(
    (id: string, change: {pinned?: boolean; color?: TabColor | null}) => {
      if (!key) return;
      setByKey(prev => {
        const next = new Map(prev);
        // Set again rather than in place, so the threads marked last are the ones kept.
        next.delete(key);

        return next.set(key, withMark(prev.get(key) ?? [], id, change));
      });
    },
    [key, setByKey],
  );

  /** Drops what was set on tabs that closed, so opening one again starts it plain. */
  const forget = useCallback(
    (ids: readonly string[]) => {
      if (!key) return;
      setByKey(prev => {
        const kept = prev.get(key);

        return kept?.some(m => ids.includes(m.id))
          ? new Map(prev).set(
              key,
              kept.filter(m => !ids.includes(m.id)),
            )
          : prev;
      });
    },
    [key, setByKey],
  );

  /** Hands what was set under one key (a new thread's page) to another (the thread it started). */
  const adopt = useCallback(
    (from: string, to: string) =>
      setByKey(prev => {
        const moving = prev.get(from);
        if (!moving?.length) return prev;
        const next = new Map(prev);
        next.delete(from);
        const kept = prev.get(to) ?? [];

        return next.set(to, [
          ...moving.filter(m => !kept.some(k => k.id === m.id)),
          ...kept,
        ]);
      }),
    [setByKey],
  );

  /** What was set on a tab of another thread, by that thread's key. */
  const ofKey = useCallback(
    (other: string, id: string): TabMark | undefined =>
      byKey.get(other)?.find(m => m.id === id),
    [byKey],
  );

  /** The tabs with something set on them. */
  const ids = useMemo(() => [...marks.keys()], [marks]);

  return {
    of: (id: string): TabMark | undefined => marks.get(id),
    ofKey,
    ids,
    set,
    forget,
    adopt,
  };
}
