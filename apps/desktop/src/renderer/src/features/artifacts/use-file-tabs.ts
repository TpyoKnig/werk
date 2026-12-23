import {useCallback, useMemo, useState} from 'react';

import {isTabOf, useKeptByKey} from '@/lib/kept-tabs';

import {adoptDrafts} from './file-drafts';
import {
  type FileTab,
  fileTabId,
  isFileTabId,
  type OpenFileTabOptions,
  openFileTabInList,
  PICK_ID,
} from './file-tabs';

export {type FileTab, isFileTabId, type OpenFileTabOptions};

const isFileTab = (v: unknown): v is FileTab =>
  isTabOf('file')(v) && typeof (v as FileTab).path === 'string';

/** The file tabs open in each thread, kept across restarts, like artifact tabs. */
export function useFileTabs(threadId: string | null) {
  const [byThread, setByThread] = useKeptByKey('rokura.fileTabs', isFileTab);

  // A jump is consumed once, not saved with the tab or replayed when it remounts.
  const [jump, setJump] = useState<{
    threadId: string | null;
    id: string;
    line: number;
  } | null>(null);

  const clearJump = useCallback(() => setJump(null), []);
  const revealLine = useCallback(
    (id: string, line: number) => {
      setJump({threadId, id, line});
    },
    [threadId],
  );

  const update = useCallback(
    (fn: (tabs: FileTab[]) => FileTab[]) => {
      if (!threadId) return;
      setByThread(prev =>
        new Map(prev).set(threadId, fn(prev.get(threadId) ?? [])),
      );
    },
    [threadId, setByThread],
  );

  const tabs = useMemo(
    () => (threadId ? (byThread.get(threadId) ?? []) : []),
    [byThread, threadId],
  );

  /**
   * Opens a file's tab, or with `diff` a tab of its staged or unstaged change or, against `base`, of what the branch
   * committed to it; or finds the open one. Returns its id. A file picked in the right panel (`from: 'tree'`) replaces
   * the clean tab the panel opened last, in its place, so browsing doesn't pile up tabs; dirty tabs (`keep`) and tabs
   * opened from elsewhere (or via Cmd/Ctrl+click) are kept.
   */
  const open = useCallback(
    (path: string, options: OpenFileTabOptions = {}): string => {
      const id = fileTabId(path, options.diff, options.base);
      update(list => openFileTabInList(list, path, options).tabs);

      return id;
    },
    [update],
  );

  /** Opens the tab that waits for a file from the file tree, or finds the open one; returns its id. */
  const openPicker = useCallback((): string => {
    update(list =>
      list.some(t => t.id === PICK_ID)
        ? list
        : [
            ...list,
            {
              kind: 'file',
              id: PICK_ID,
              path: '',
              title: 'Pick a file',
              fromTree: true,
              pick: true,
            },
          ],
    );

    return PICK_ID;
  }, [update]);

  const close = useCallback(
    (id: string) => {
      // Closing during a read cancels its completion callback. Don't replay the jump on reopen.
      setJump(prev =>
        prev?.threadId === threadId && prev.id === id ? null : prev,
      );

      update(list => list.filter(t => t.id !== id));
    },
    [threadId, update],
  );

  /** Moves one key's tabs to another, ahead of any it has: a new thread's page to the thread it started. */
  const adopt = useCallback(
    (from: string, to: string) => {
      adoptDrafts(from, to);
      setByThread(prev => {
        const moving = prev.get(from);
        if (!moving?.length) return prev;
        const next = new Map(prev);
        next.delete(from);
        const kept = prev.get(to) ?? [];

        return next.set(to, [
          ...moving.filter(t => !kept.some(k => k.id === t.id)),
          ...kept,
        ]);
      });
    },
    [setByThread],
  );

  return {
    tabs,
    open,
    openPicker,
    close,
    adopt,
    revealLine,
    jump: jump?.threadId === threadId ? jump : null,
    clearJump,
  };
}
