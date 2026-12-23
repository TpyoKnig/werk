import {useEffect, useRef, useState} from 'react';

import {host} from '@/lib/host';
import {leaveBlocked} from '@/lib/unsaved-changes';

import {leavesProject} from './leaves-project';
import {arrive, type InView, type Steps} from './nav-history';
import {coverOf, frontCover, type View} from './use-view';

/**
 * Where the user is in the app, as one snapshot: the thread, the tab in front of it, and whichever page covers it
 * (settings and its tab, memory and its view, usage, a project page, code review, context). Back and forward step
 * between these like a browser, so every way of moving around the app is undoable the same way.
 */
export interface NavLocation {
  thread: string | null;
  /** The project whose Overview is open, with no thread. */
  overview: string | null;
  /** Details within Overview; null for the workspace overview itself. */
  groupId: string | null;
  /** The project whose Board is open, with no thread. */
  board: string | null;
  view: View;
  settingsTab: string;
  settingsProvider: string | null;
  memoryView: string;
  todosView?: string;
}

/**
 * Only the parts that are on screen count, so changing a hidden setting (e.g. the remembered settings tab while in a
 * thread) adds no entry. The Bots pages hide the thread entirely, so it isn't part of where they are:
 * opening one of their runs and going back lands on the page whatever thread was under it.
 */
function visible(l: NavLocation): string {
  const front = frontCover(l.view);
  if (front?.kind === 'hub') return JSON.stringify({hub: front.hub});
  // A project page stays where it is while settings is open over it.
  const editor = coverOf(l.view, 'project')?.editor;

  const page = editor
    ? {editor}
    : front?.kind === 'rail'
      ? front.page === 'todos'
        ? {todos: l.todosView ?? 'today'}
        : front.page === 'memory'
          ? {memory: l.memoryView}
          : front.page === 'scratchpad'
            ? {scratchpad: true}
            : front.page === 'bots'
              ? {bots: true}
              : {settings: l.settingsTab, provider: l.settingsProvider}
      : front?.kind === 'mod'
        ? {mod: `${front.modId}:${front.pageId}`}
        : front?.kind === 'usage'
          ? {usage: true}
          : {
              tab: l.view.tab,
              changes: l.view.page.kind === 'changes',
              context: l.view.page.kind === 'context',
            };

  return JSON.stringify({
    thread: l.thread,
    overview: l.overview,
    groupId: l.groupId,
    board: l.board,
    ...page,
  });
}

/** Whether a Bots page is what's on screen, rather than a page over it. */
export function isHubPage(l: NavLocation): boolean {
  return frontCover(l.view)?.kind === 'hub';
}

/**
 * Browser-style back and forward over `NavLocation`s. Every change of the visible location adds an entry; stepping
 * back or forward calls `restore` and adds nothing. Moving to another thread opens it first, then restores the rest
 * once it's shown, since opening a thread resets the page. Entries `exists` rejects (a deleted thread, a closed tab) are
 * skipped. `inView` is what each pane of the thread area has in front: the focus moving between them adds no entry.
 */
export function useNavHistory(
  location: NavLocation,
  exists: (l: NavLocation) => boolean,
  restore: (l: NavLocation) => void,
  inView: InView,
) {
  const [{stack, index}, setState] = useState<Steps<NavLocation>>({
    stack: [],
    index: -1,
  });

  const pending = useRef<NavLocation | null>(null);
  // What the panes had in front as of the last render, for what a change of tab did to them.
  const wasInView = useRef(inView);
  const key = visible(location);

  useEffect(() => {
    const want = pending.current;

    if (want) {
      // Still waiting for the thread, Overview, or Board to open.
      if (
        want.thread !== location.thread ||
        want.overview !== location.overview ||
        want.board !== location.board
      )
        return;
      pending.current = null;

      if (visible(want) !== key) {
        restore(want);

        return;
      }
    }

    const was = wasInView.current;
    setState(s => arrive(s, location, visible, was, inView));
    // `key` is the location as far as history cares; restore is a fresh closure each render.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [key]);

  useEffect(() => {
    wasInView.current = inView;
  });

  const onCurrent =
    stack[index] !== undefined && visible(stack[index]!) === key;

  const find = (from: number, step: 1 | -1) => {
    for (let i = from; i >= 0 && i < stack.length; i += step)
      if (visible(stack[i]!) !== key && exists(stack[i]!)) return i;

    return -1;
  };

  const backIndex = find(onCurrent ? index - 1 : index, -1);
  const forwardIndex = find(index + 1, 1);

  const go = (i: number) => {
    if (i < 0) return;
    const entry = stack[i]!;
    // Unsaved workspace settings ask first; the step only counts once the user lets the page go.
    if (leavesProject(location.view, entry.view) && leaveBlocked(() => go(i)))
      return;
    setState(s => ({...s, index: i}));

    // A hub page covers whatever thread is open, so it comes back over the current one.
    if (entry.thread && entry.thread !== location.thread && !isHubPage(entry)) {
      pending.current = entry;
      void host.openThread(entry.thread);

      return;
    }

    if (
      entry.overview &&
      entry.overview !== location.overview &&
      !isHubPage(entry)
    ) {
      pending.current = entry;
      void host.openOverview(entry.overview);

      return;
    }

    if (entry.board && entry.board !== location.board && !isHubPage(entry)) {
      pending.current = entry;
      void host.openBoard(entry.board);

      return;
    }

    restore(entry);
  };

  return {
    canGoBack: backIndex >= 0,
    canGoForward: forwardIndex >= 0,
    back: () => go(backIndex),
    forward: () => go(forwardIndex),
  };
}
