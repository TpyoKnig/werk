import {useCallback, useEffect, useLayoutEffect, useRef, useState} from 'react';

import {scrollBehavior} from '../../lib/motion';

/** Extra turns kept above a saved scroll place so scrolling slightly up doesn't trigger an immediate load. */
export const KEEP_PLACE_BUFFER = 2;

/** How close to the bottom, in pixels, still counts as reading the latest. */
export const FOLLOW_SLACK = 32;

/** Distance from the bottom (px) before showing the jump-to-latest pill. */
export const AWAY_THRESHOLD = 280;

/** Subpixel tolerance (px) so HiDPI fractional scrollTop rounding never registers as an upward scroll. */
export const SCROLL_EPSILON = 1;

/** How long a user fold-expand click stays armed before expiring if no content growth consumes it. */
export const FOLD_EXPAND_TIMEOUT_MS = 250;

/** Dispatched on a transcript element (bubbling to its scroller) before programmatic navigation opens folds and scrolls to it. */
export const TRANSCRIPT_HOLD_EVENT = 'werk:transcript-hold';

/** Whether centering `target` inside `scroller` would land more than `FOLLOW_SLACK` above the bottom. */
export function willCenterAwayFromBottom(
  scroller: Element,
  target: Element,
): boolean {
  const box = target.getBoundingClientRect();
  const sBox = scroller.getBoundingClientRect();
  const desiredTop =
    scroller.scrollTop + (box.top - sBox.top) - (sBox.height - box.height) / 2;

  const maxTop = Math.max(0, scroller.scrollHeight - scroller.clientHeight);
  const clampedTop = Math.max(0, Math.min(maxTop, desiredTop));

  return maxTop - clampedTop > FOLLOW_SLACK;
}

/**
 * Pauses auto-following on the enclosing transcript if centering `target` will land away from the bottom.
 * Call after opening any enclosing `<details>` folds (synchronously, before ResizeObserver runs) and before
 * calling `scrollIntoView` / `flash`.
 */
export function holdTranscriptScroll(target: Element): void {
  target.dispatchEvent(
    new CustomEvent<Element>(TRANSCRIPT_HOLD_EVENT, {
      bubbles: true,
      detail: target,
    }),
  );
}

/** Where the reader was in a thread they scrolled up in: a turn by its index (and segment key), and how far its top was below the view's. */
export interface Place {
  turn: number;
  key?: string;
  offset: number;
  /** Visible item inside the turn (e.g. an activity row in an expanded Worked block) for sub-turn anchoring. */
  itemKey?: string;
  itemOffset?: number;
}

/** Snapshot taken before fetching an earlier page of events from the host, so layout can compensate scrollTop. */
export interface PrependSnapshot {
  threadId: string | null;
  prevCount: number;
  prevItemCount: number;
  prevFirstItemId: string | undefined;
}

/**
 * Whether earlier items were prepended at the front of the transcript since `pending` was captured.
 * Checks the leading item id rather than segment count alone, so prepending into a split leading turn
 * still compensates scrollTop, while new items appended at the end mid-fetch do not consume it early.
 */
export function didPrepend(
  pending: PrependSnapshot | null,
  threadId: string | null,
  itemCount: number,
  firstItemId: string | undefined,
): boolean {
  if (!pending || pending.threadId !== threadId) return false;

  return (
    itemCount > pending.prevItemCount && firstItemId !== pending.prevFirstItemId
  );
}

/** Where each thread was left, for this session; threads left at the end aren't here and open at the end. */
export const places = new Map<string, Place>();

/**
 * Explicit scroll state machine modes for the transcript:
 * - `following`: pinned to the bottom; layout growth and viewport resizes stay pinned.
 * - `jumping`: smooth-scrolling back to the bottom after clicking "Follow/Jump to latest".
 * - `reading`: user intentionally scrolled up, jumped to a topic, or opened an in-transcript fold.
 * - `restoring`: thread just opened with a saved `Place`; holding auto-follow until the target turn renders.
 */
export type ScrollMode = 'following' | 'jumping' | 'reading' | 'restoring';

export interface ScrollMetrics {
  scrollTop: number;
  scrollHeight: number;
  clientHeight: number;
}

export interface ScrollMachine {
  mode: ScrollMode;
  lastTop: number;
  lastHeight: number;
  lastClientHeight: number;
  /** Set when the user clicks an expandable control inside the transcript; consumed if content grows away from bottom. */
  pendingFoldExpand: boolean;
  /** Set on an explicit upward gesture (wheel/key/touch) so 1px trackpad steps near the bottom never snap back until the user scrolls downward. */
  userScrolledUp: boolean;
}

export interface ScrollTransition {
  /** Whether the transition just left `following`/`jumping` for `reading`. */
  unfollowed: boolean;
  /** Whether the transition just reached the bottom (`following`). */
  reachedEnd: boolean;
  /** Whether the caller should immediately snap `scrollTop = scrollHeight`. */
  shouldPin: boolean;
  /** Whether the "Follow/Jump to latest" pill should be shown. */
  away: boolean;
}

export function distanceFromEnd(m: ScrollMetrics): number {
  return Math.max(0, m.scrollHeight - m.scrollTop - m.clientHeight);
}

export function isAwayFromEnd(mode: ScrollMode, m: ScrollMetrics): boolean {
  return mode === 'reading' && distanceFromEnd(m) > AWAY_THRESHOLD;
}

export function createScrollMachine(): ScrollMachine {
  return {
    mode: 'following',
    lastTop: -Infinity,
    lastHeight: 0,
    lastClientHeight: Infinity,
    pendingFoldExpand: false,
    userScrolledUp: false,
  };
}

export function resetScrollMachine(state: ScrollMachine): void {
  state.mode = 'following';
  state.lastTop = -Infinity;
  state.lastHeight = 0;
  state.lastClientHeight = Infinity;
  state.pendingFoldExpand = false;
  state.userScrolledUp = false;
}

export function syncScrollMachine(
  state: ScrollMachine,
  m: ScrollMetrics,
): boolean {
  state.lastTop = m.scrollTop;
  state.lastHeight = m.scrollHeight;
  state.lastClientHeight = m.clientHeight;

  return isAwayFromEnd(state.mode, m);
}

/**
 * Computes whether a `scroll` event represents genuine upward movement rather than browser clamping.
 *
 * When `scrollHeight` shrinks by Δh or `clientHeight` grows by Δc, the browser clamps `scrollTop` down by at most
 * Δh + Δc (plus <1px subpixel rounding on HiDPI screens). Any drop within that bound is clamping, not user scrolling.
 */
export function isUpwardScroll(
  state: ScrollMachine,
  m: ScrollMetrics,
): boolean {
  const heightShrink = Math.max(0, state.lastHeight - m.scrollHeight);
  const clientGrow = Math.max(0, m.clientHeight - state.lastClientHeight);
  const clampDrop = heightShrink + clientGrow;

  return m.scrollTop < state.lastTop - clampDrop - SCROLL_EPSILON;
}

export function applyScrollEvent(
  state: ScrollMachine,
  m: ScrollMetrics,
): ScrollTransition {
  const up = isUpwardScroll(state, m);
  const down = m.scrollTop > state.lastTop;
  const dist = distanceFromEnd(m);
  const reachedBottomByResize =
    (m.clientHeight > state.lastClientHeight ||
      m.scrollHeight < state.lastHeight) &&
    dist <= SCROLL_EPSILON;

  state.lastTop = m.scrollTop;
  state.lastHeight = m.scrollHeight;
  state.lastClientHeight = m.clientHeight;

  let unfollowed = false;
  let reachedEnd = false;
  let shouldPin = false;

  if (state.mode === 'restoring') {
    return {unfollowed, reachedEnd, shouldPin, away: false};
  }

  if (up && state.mode !== 'jumping') {
    if (state.mode === 'following') {
      state.mode = 'reading';
      state.pendingFoldExpand = false;
      unfollowed = true;
    }
  } else if (state.mode === 'jumping') {
    if (dist <= SCROLL_EPSILON) {
      state.mode = 'following';
      state.pendingFoldExpand = false;
      state.userScrolledUp = false;
      reachedEnd = true;
    }
  } else if (state.userScrolledUp) {
    if (down || reachedBottomByResize) {
      state.userScrolledUp = false;

      if (dist <= FOLLOW_SLACK) {
        const wasFollowing = state.mode === 'following';
        state.mode = 'following';
        state.pendingFoldExpand = false;
        reachedEnd = !wasFollowing;
      }
    }
  } else if (dist <= FOLLOW_SLACK) {
    const wasFollowing = state.mode === 'following';
    state.mode = 'following';
    state.pendingFoldExpand = false;
    reachedEnd = !wasFollowing;
  } else if (state.mode === 'following') {
    if (state.pendingFoldExpand) {
      state.mode = 'reading';
      state.pendingFoldExpand = false;
      unfollowed = true;
    } else {
      shouldPin = true;
    }
  }

  return {
    unfollowed,
    reachedEnd,
    shouldPin,
    away: isAwayFromEnd(state.mode, m),
  };
}

export function applyUserUnfollow(
  state: ScrollMachine,
  m: ScrollMetrics,
): ScrollTransition {
  const wasFollowing = state.mode === 'following' || state.mode === 'jumping';
  state.pendingFoldExpand = false;
  state.userScrolledUp = true;

  if (state.mode !== 'reading') {
    state.mode = 'reading';
  }

  return {
    unfollowed: wasFollowing,
    reachedEnd: false,
    shouldPin: false,
    away: isAwayFromEnd(state.mode, m),
  };
}

export function applyResizeEvent(
  state: ScrollMachine,
  source: 'scroller' | 'content',
  m: ScrollMetrics,
): ScrollTransition {
  let unfollowed = false;
  let reachedEnd = false;
  let shouldPin = false;

  if (state.mode === 'following') {
    if (source === 'content' && state.pendingFoldExpand) {
      state.pendingFoldExpand = false;

      if (distanceFromEnd(m) > FOLLOW_SLACK) {
        state.mode = 'reading';
        unfollowed = true;
      } else {
        shouldPin = true;
      }
    } else {
      shouldPin = true;
    }
  } else if (state.mode === 'reading') {
    const reachedBottomByResize =
      (m.clientHeight > state.lastClientHeight ||
        m.scrollHeight < state.lastHeight) &&
      distanceFromEnd(m) <= SCROLL_EPSILON;

    if (reachedBottomByResize) {
      state.mode = 'following';
      state.pendingFoldExpand = false;
      state.userScrolledUp = false;
      reachedEnd = true;
    }
  }

  if (!shouldPin) {
    state.lastTop = m.scrollTop;
    state.lastHeight = m.scrollHeight;
    state.lastClientHeight = m.clientHeight;
  }

  return {
    unfollowed,
    reachedEnd,
    shouldPin,
    away: isAwayFromEnd(state.mode, m),
  };
}

export function applyScrollEnd(
  state: ScrollMachine,
  m: ScrollMetrics,
): ScrollTransition {
  if (state.mode !== 'jumping') {
    return {
      unfollowed: false,
      reachedEnd: false,
      shouldPin: false,
      away: isAwayFromEnd(state.mode, m),
    };
  }

  state.mode = 'following';
  state.pendingFoldExpand = false;
  state.userScrolledUp = false;

  return {
    unfollowed: false,
    reachedEnd: true,
    shouldPin: true,
    away: false,
  };
}

export function applyFinishRestore(
  state: ScrollMachine,
  m: ScrollMetrics,
): {mode: 'following' | 'reading'; away: boolean} {
  state.pendingFoldExpand = false;
  state.userScrolledUp = false;
  const dist = distanceFromEnd(m);

  if (dist <= FOLLOW_SLACK) {
    state.mode = 'following';
    syncScrollMachine(state, m);

    return {mode: 'following', away: false};
  }

  state.mode = 'reading';
  const away = syncScrollMachine(state, m);

  return {mode: 'reading', away};
}

function readMetrics(scroller: Element, knownHeight?: number): ScrollMetrics {
  return {
    scrollTop: scroller.scrollTop,
    scrollHeight: knownHeight ?? scroller.scrollHeight,
    clientHeight: scroller.clientHeight,
  };
}

function isEditableTarget(target: EventTarget | null): boolean {
  if (!(target instanceof HTMLElement)) return false;

  return (
    target.isContentEditable ||
    target.tagName === 'INPUT' ||
    target.tagName === 'TEXTAREA' ||
    target.tagName === 'SELECT'
  );
}

function isUpwardScrollKey(e: KeyboardEvent): boolean {
  if (e.defaultPrevented || e.metaKey || e.ctrlKey || e.altKey) return false;
  if (isEditableTarget(e.target)) return false;

  return (
    e.key === 'ArrowUp' ||
    e.key === 'PageUp' ||
    e.key === 'Home' ||
    (e.key === ' ' && e.shiftKey)
  );
}

export function isExpandControl(target: EventTarget | null): boolean {
  let el: Element | null = null;

  if (target instanceof Element) {
    el = target;
  } else if (target instanceof Node) {
    el = target.parentElement;
  }

  if (!el) return false;

  const summary = el.closest('summary');

  if (summary) {
    const details = summary.parentElement;

    return details instanceof HTMLDetailsElement && !details.open;
  }

  const expandable = el.closest('[aria-expanded]');

  return (
    expandable?.getAttribute('aria-expanded') === 'false' &&
    !expandable.hasAttribute('aria-haspopup')
  );
}

export function turnElByKey(
  endEl: HTMLElement | null,
  key: string | undefined,
): HTMLElement | null {
  const parent = endEl?.parentElement;
  if (!parent || !key) return null;

  return (
    parent.querySelector<HTMLElement>(
      `:scope > [data-turn-key="${CSS.escape(key)}"]`,
    ) ?? null
  );
}

export function scrollItemEl(
  endEl: HTMLElement | null,
  itemKey: string | undefined,
): HTMLElement | null {
  const parent = endEl?.parentElement;
  if (!parent || !itemKey) return null;

  return (
    parent.querySelector<HTMLElement>(
      `[data-scroll-item="${CSS.escape(itemKey)}"]`,
    ) ?? null
  );
}

export function turnEl(
  endEl: HTMLElement | null,
  turn: number,
  key?: string,
): HTMLElement | null {
  const byKey = turnElByKey(endEl, key);
  if (byKey) return byKey;

  const parent = endEl?.parentElement;
  if (!parent) return null;

  return (
    parent.querySelector<HTMLElement>(`:scope > [data-turn="${turn}"]`) ?? null
  );
}

export function viewTop(scroller: Element): number {
  return scroller === document.scrollingElement
    ? 0
    : scroller.getBoundingClientRect().top;
}

function firstVisibleScrollItem(
  row: HTMLElement,
  top: number,
): {itemKey: string; itemOffset: number} | null {
  const items = Array.from(
    row.querySelectorAll<HTMLElement>('[data-scroll-item]'),
  );

  let match: {el: HTMLElement; top: number} | null = null;

  for (const item of items) {
    const box = item.getBoundingClientRect();
    if (box.height <= 0 || box.bottom <= top) continue;

    // Prefer an innermost visible item (e.g. a tool row inside an activity group) over its wrapper,
    // since an outer activity group's id comes from its first tool and changes when earlier tools prepend.
    if (match && !match.el.contains(item)) break;
    match = {el: item, top: box.top};
  }

  return match?.el.dataset.scrollItem
    ? {itemKey: match.el.dataset.scrollItem, itemOffset: match.top - top}
    : null;
}

export function firstVisibleTurn(
  endEl: HTMLElement | null,
  scroller: Element,
): Place | null {
  const top = viewTop(scroller);
  const rows = Array.from(
    endEl?.parentElement?.querySelectorAll<HTMLElement>(
      ':scope > [data-turn]',
    ) ?? [],
  );

  for (const row of rows) {
    const box = row.getBoundingClientRect();
    if (box.bottom <= top) continue;

    const item = firstVisibleScrollItem(row, top);

    return {
      turn: Number(row.dataset.turn),
      key: row.dataset.turnKey,
      offset: box.top - top,
      ...item,
    };
  }

  return null;
}

/**
 * Puts the reader back where they were reading when they come back to a thread they had scrolled up in, instead of at
 * its end. Turns are found by index, which stays the same as later turns are added.
 */
export function useKeepPlace(
  end: React.RefObject<HTMLElement | null>,
  follow: FollowEnd,
  threadId: string | null,
  turns: number,
  omittedTurns: number,
  setShown: React.Dispatch<React.SetStateAction<number>>,
  getAnchor: () => Place | null,
  setAnchor: (place: Place | null) => void,
  onRestored: (place: Place | null) => void,
): void {
  const pending = useRef<Place | null>(null);
  const shownId = useRef(threadId);
  useLayoutEffect(() => {
    shownId.current = threadId;
  });

  const restoredFor = useRef<string | null>(null);

  // Opening a thread (or receiving turns for an uncached one): render down from the saved turn plus a small buffer,
  // and hold off following its end until it's restored.
  useLayoutEffect(() => {
    const switched = restoredFor.current !== threadId;

    if (switched) {
      restoredFor.current = threadId;
      pending.current = null;
      const saved = threadId ? places.get(threadId) : undefined;
      if (!saved) return;

      if (turns === 0) {
        // Uncached thread still loading: hold following until turns arrive.
        follow.beginRestore();
        pending.current = saved;

        return;
      }

      const localSaved = saved.turn - omittedTurns;

      if (localSaved < 0 || localSaved >= turns) {
        if (localSaved >= turns && threadId) places.delete(threadId);

        return;
      }

      follow.beginRestore();
      pending.current = saved;
      setShown(n => Math.max(n, turns - localSaved + KEEP_PLACE_BUFFER));

      return;
    }

    // Turns just arrived for an uncached thread that had a saved place waiting.
    const want = pending.current;
    if (!want || turns === 0) return;

    const localWant = want.turn - omittedTurns;

    if (localWant < 0 || localWant >= turns) {
      pending.current = null;
      if (localWant >= turns && threadId) places.delete(threadId);
      follow.resume();

      return;
    }

    setShown(n => Math.max(n, turns - localWant + KEEP_PLACE_BUFFER));
  }, [threadId, turns, omittedTurns, follow, setShown]);

  // Once that turn is on screen, scroll it to where it was. Checked after each render until then.
  useLayoutEffect(() => {
    const want = pending.current;
    const scroller = follow.scroller();
    if (!want || !scroller || turns === 0) return;

    // User jumped to end or sent a message before the saved turn rendered: cancel pending restore.
    if (follow.mode() !== 'restoring') {
      pending.current = null;

      return;
    }

    const localWant = want.turn - omittedTurns;

    if (localWant < 0 || localWant >= turns) {
      pending.current = null;
      if (localWant >= turns && threadId) places.delete(threadId);
      follow.resume();

      return;
    }

    const el = turnEl(end.current, want.turn, want.key);
    if (!el) return;
    pending.current = null;

    const delta =
      el.getBoundingClientRect().top - viewTop(scroller) - want.offset;

    follow.scrollBy(delta);
    const settled = follow.finishRestore();

    if (settled === 'following') {
      if (threadId) places.delete(threadId);
      onRestored(null);
    } else {
      onRestored(firstVisibleTurn(end.current, scroller) ?? want);
    }
  });

  // Track the live anchor on every scroll so an in-flight prepend transition never snaps back to a stale position,
  // and persist the place per thread at most once a frame; at the end, forget it.
  useEffect(() => {
    const scroller = follow.scroller();
    if (!scroller) return;
    const target: Element | Window =
      scroller === document.scrollingElement ? window : scroller;

    let frame = 0;
    let frameThread: string | null = null;

    const MAX_PLACES = 200;

    const save = () => {
      frame = 0;
      const id = shownId.current;

      // Ignore a rAF queued before a thread switch, or while restoring a saved place.
      if (
        !id ||
        id !== frameThread ||
        pending.current ||
        follow.mode() === 'restoring'
      ) {
        return;
      }

      if (follow.following()) {
        setAnchor(null);
        places.delete(id);

        return;
      }

      if (distanceFromEnd(readMetrics(scroller)) <= FOLLOW_SLACK) {
        setAnchor(null);
        places.delete(id);

        return;
      }

      const visible = firstVisibleTurn(end.current, scroller);
      setAnchor(visible);

      if (!visible) return;
      places.delete(id);
      places.set(id, visible);

      if (places.size > MAX_PLACES) {
        const oldest = places.keys().next().value;
        if (oldest !== undefined) places.delete(oldest);
      }
    };

    const onScroll = () => {
      if (!frame) {
        frameThread = shownId.current;
        frame = requestAnimationFrame(save);
      }
    };

    target.addEventListener('scroll', onScroll, {passive: true});

    return () => {
      cancelAnimationFrame(frame);
      target.removeEventListener('scroll', onScroll);
    };
  }, [end, follow, getAnchor, setAnchor]);
}

/** Explicit scroll controller for the transcript. */
export interface FollowEnd {
  mode: () => ScrollMode;
  following: () => boolean;
  jumping: () => boolean;
  scroller: () => Element | null;
  /** The last recorded scrollHeight of the scroller. */
  lastHeight: () => number;
  /** Transitions to `reading` mode (e.g. before jumping to an earlier topic turn). */
  hold: () => void;
  /** Enters `restoring` mode while waiting for a saved turn to mount. */
  beginRestore: () => void;
  /** Completes a saved-place restore, returning `following` if it landed at the bottom or `reading` otherwise. */
  finishRestore: () => 'following' | 'reading';
  /** Resumes `following` when a pending restore turns out to be invalid, and pins to the bottom. */
  resume: () => void;
  /** Programmatically pins the scroller to its bottom and syncs baselines. */
  pinToBottom: () => void;
  /** Programmatically shifts `scrollTop` by `delta` and syncs baselines. */
  scrollBy: (delta: number) => void;
  /** Re-aims an active smooth jump-to-end when earlier turns prepend/unmount. */
  retargetJump: () => void;
  /** Records the scroller's current position after an external scroll, and refreshes `away`. */
  sync: (knownHeight?: number) => void;
  /** Smoothly scrolls back to the bottom and resumes following. */
  jumpToEnd: () => void;
}

/**
 * Keeps the transcript scrolled to its end as items arrive while the reader is at the bottom. It lets go once they
 * scroll up to read something (or expand a fold), and follows again when they come back down or when `restart` changes.
 */
export function useFollowEnd(
  end: React.RefObject<HTMLElement | null>,
  restart: string,
  onAtEnd?: () => void,
  onJump?: () => void,
  onUnfollow?: (scroller: Element) => void,
): {follow: FollowEnd; away: boolean} {
  const machine = useRef<ScrollMachine>(createScrollMachine());
  const foldExpandTimer = useRef<ReturnType<typeof setTimeout> | undefined>(
    undefined,
  );

  const clearFoldExpandTimer = useCallback(() => {
    if (foldExpandTimer.current !== undefined) {
      clearTimeout(foldExpandTimer.current);
      foldExpandTimer.current = undefined;
    }
  }, []);

  const scrollerRef = useRef<Element | null>(null);
  const [away, setAway] = useState(false);
  const awayRef = useRef(false);
  const atEnd = useRef(onAtEnd);
  const jumpCb = useRef(onJump);
  const unfollowCb = useRef(onUnfollow);

  useLayoutEffect(() => {
    atEnd.current = onAtEnd;
    jumpCb.current = onJump;
    unfollowCb.current = onUnfollow;
  });

  const setAwayIfChanged = useCallback((next: boolean) => {
    if (next !== awayRef.current) {
      awayRef.current = next;
      setAway(next);
    }
  }, []);

  const pin = useCallback(
    (scroller: Element) => {
      const h = scroller.scrollHeight;
      scroller.scrollTop = h;

      const nextAway = syncScrollMachine(
        machine.current,
        readMetrics(scroller, h),
      );

      setAwayIfChanged(nextAway);
    },
    [setAwayIfChanged],
  );

  // Read from effects only; one stable object, so effects that take it don't re-run.
  const [follow] = useState<FollowEnd>(() => ({
    mode: () => machine.current.mode,
    following: () =>
      machine.current.mode === 'following' ||
      machine.current.mode === 'jumping',
    jumping: () => machine.current.mode === 'jumping',
    scroller: () => scrollerRef.current,
    lastHeight: () => machine.current.lastHeight,
    hold: () => {
      clearFoldExpandTimer();
      machine.current.mode = 'reading';
      machine.current.pendingFoldExpand = false;
      machine.current.userScrolledUp = false;
      const scroller = scrollerRef.current;

      if (scroller) {
        setAwayIfChanged(
          syncScrollMachine(machine.current, readMetrics(scroller)),
        );
      }
    },
    beginRestore: () => {
      clearFoldExpandTimer();
      machine.current.mode = 'restoring';
      machine.current.pendingFoldExpand = false;
      machine.current.userScrolledUp = false;
      setAwayIfChanged(false);
    },
    finishRestore: () => {
      clearFoldExpandTimer();
      const scroller = scrollerRef.current;

      if (!scroller) {
        machine.current.mode = 'reading';

        return 'reading';
      }

      const settled = applyFinishRestore(
        machine.current,
        readMetrics(scroller),
      );

      setAwayIfChanged(settled.away);

      return settled.mode;
    },
    resume: () => {
      clearFoldExpandTimer();
      machine.current.mode = 'following';
      machine.current.pendingFoldExpand = false;
      machine.current.userScrolledUp = false;
      const scroller = scrollerRef.current;

      if (scroller) {
        pin(scroller);
      } else {
        setAwayIfChanged(false);
      }
    },
    pinToBottom: () => {
      const scroller = scrollerRef.current;
      if (scroller) pin(scroller);
    },
    scrollBy: (delta: number) => {
      const scroller = scrollerRef.current;
      if (!scroller) return;
      if (delta !== 0) scroller.scrollTop += delta;

      setAwayIfChanged(
        syncScrollMachine(machine.current, readMetrics(scroller)),
      );
    },
    retargetJump: () => {
      const scroller = scrollerRef.current;
      if (!scroller || machine.current.mode !== 'jumping') return;

      scroller.scrollTo({
        top: scroller.scrollHeight,
        behavior: scrollBehavior(),
      });
    },
    sync: (knownHeight?: number) => {
      const scroller = scrollerRef.current;
      if (!scroller) return;

      const nextAway = syncScrollMachine(
        machine.current,
        readMetrics(scroller, knownHeight),
      );

      setAwayIfChanged(nextAway);
    },
    jumpToEnd: () => {
      clearFoldExpandTimer();
      machine.current.pendingFoldExpand = false;
      machine.current.userScrolledUp = false;
      setAwayIfChanged(false);
      jumpCb.current?.();
      const scroller = scrollerRef.current;

      if (!scroller) {
        machine.current.mode = 'following';
        end.current?.scrollIntoView({block: 'end', behavior: scrollBehavior()});
        atEnd.current?.();

        return;
      }

      const behavior = scrollBehavior();
      const dist = distanceFromEnd(readMetrics(scroller));

      if (dist <= FOLLOW_SLACK || behavior === 'instant') {
        machine.current.mode = 'following';
        pin(scroller);
        atEnd.current?.();
      } else {
        machine.current.mode = 'jumping';
        scroller.scrollTo({
          top: scroller.scrollHeight,
          behavior,
        });
      }
    },
  }));

  // Before paint and before later layout effects, so one that puts the reader back somewhere can hold it after.
  useLayoutEffect(() => {
    clearFoldExpandTimer();
    resetScrollMachine(machine.current);
    setAwayIfChanged(false);
  }, [restart, setAwayIfChanged, clearFoldExpandTimer]);

  // Found once, before the follow effect first scrolls, and before paint, so a reader put back somewhere has it.
  useLayoutEffect(() => {
    let el = end.current?.parentElement ?? null;
    while (el && !/auto|scroll|overlay/.test(getComputedStyle(el).overflowY))
      el = el.parentElement;
    const scroller = el ?? document.scrollingElement;
    scrollerRef.current = scroller;
    if (!scroller) return;
    const target: HTMLElement | Window = el ?? window;

    const armFoldExpand = () => {
      machine.current.pendingFoldExpand = true;
      clearFoldExpandTimer();
      foldExpandTimer.current = setTimeout(() => {
        foldExpandTimer.current = undefined;
        machine.current.pendingFoldExpand = false;
      }, FOLD_EXPAND_TIMEOUT_MS);
    };

    const commit = (t: ScrollTransition) => {
      if (!machine.current.pendingFoldExpand) clearFoldExpandTimer();

      if (t.shouldPin) {
        pin(scroller);
      } else {
        setAwayIfChanged(t.away);
      }

      if (t.unfollowed) unfollowCb.current?.(scroller);
      if (t.reachedEnd) atEnd.current?.();
    };

    const onScroll = () => {
      commit(applyScrollEvent(machine.current, readMetrics(scroller)));
    };

    const onScrollEnd = () => {
      commit(applyScrollEnd(machine.current, readMetrics(scroller)));
    };

    // A wheel up lets go at once, before an item arriving in the same frame can pull the reader back down.
    const onWheel = (e: WheelEvent) => {
      if (e.deltaY < 0) {
        commit(applyUserUnfollow(machine.current, readMetrics(scroller)));
      }
    };

    let touchY: number | null = null;

    const onTouchStart = (e: TouchEvent) => {
      touchY = e.touches[0]?.clientY ?? null;

      if (machine.current.mode === 'jumping') {
        commit(applyUserUnfollow(machine.current, readMetrics(scroller)));
      }
    };

    const onTouchMove = (e: TouchEvent) => {
      const y = e.touches[0]?.clientY;
      if (touchY === null || y === undefined) return;

      // Finger moving down scrolls the viewport upward.
      if (y > touchY + 2) {
        commit(applyUserUnfollow(machine.current, readMetrics(scroller)));
      }

      touchY = y;
    };

    const onTouchEnd = () => {
      touchY = null;
    };

    const onPointerDown = () => {
      if (machine.current.mode === 'jumping') {
        commit(applyUserUnfollow(machine.current, readMetrics(scroller)));
      }
    };

    // Capture-phase click runs before <details> toggles `open` and before React's bubble-phase onClick updates
    // `aria-expanded`, while ignoring cancelled drags, right-clicks, and mount-time <details open> `toggle` events.
    const onClickCapture = (e: MouseEvent) => {
      if (
        e.button === 0 &&
        machine.current.mode === 'following' &&
        isExpandControl(e.target)
      ) {
        armFoldExpand();
      }
    };

    // Listen on `window` in bubble phase so React's delegated `onKeyDown` handlers (e.g. QuestionCard ArrowUp)
    // run first and can call `e.preventDefault()` before we interpret the key as an upward transcript scroll.
    const onWindowKeyDown = (e: KeyboardEvent) => {
      const withinScroller =
        target === window ||
        (e.target instanceof Node && scroller.contains(e.target));

      if (!withinScroller) return;

      if (isUpwardScrollKey(e)) {
        commit(applyUserUnfollow(machine.current, readMetrics(scroller)));

        return;
      }

      if (
        !e.defaultPrevented &&
        machine.current.mode === 'following' &&
        (e.key === 'Enter' || e.key === ' ') &&
        isExpandControl(e.target)
      ) {
        armFoldExpand();
      }
    };

    const onHold = (e: Event) => {
      if (
        machine.current.mode !== 'following' &&
        machine.current.mode !== 'jumping'
      ) {
        return;
      }

      const detail = (e as CustomEvent<Element | undefined>).detail;

      if (
        detail instanceof Element &&
        !willCenterAwayFromBottom(scroller, detail)
      ) {
        return;
      }

      clearFoldExpandTimer();
      machine.current.mode = 'reading';
      machine.current.pendingFoldExpand = false;
      machine.current.userScrolledUp = false;
      setAwayIfChanged(
        syncScrollMachine(machine.current, readMetrics(scroller)),
      );

      unfollowCb.current?.(scroller);
    };

    const content = end.current?.parentElement ?? null;

    const scrollerResized = new ResizeObserver(() => {
      commit(
        applyResizeEvent(machine.current, 'scroller', readMetrics(scroller)),
      );
    });

    const contentResized = new ResizeObserver(() => {
      commit(
        applyResizeEvent(machine.current, 'content', readMetrics(scroller)),
      );
    });

    const passive = {passive: true} as const;
    target.addEventListener('scroll', onScroll, passive);
    target.addEventListener('scrollend', onScrollEnd, passive);
    target.addEventListener('wheel', onWheel as EventListener, passive);
    target.addEventListener(
      'touchstart',
      onTouchStart as EventListener,
      passive,
    );

    target.addEventListener('touchmove', onTouchMove as EventListener, passive);
    target.addEventListener('touchend', onTouchEnd, passive);
    target.addEventListener(
      'pointerdown',
      onPointerDown as EventListener,
      passive,
    );

    target.addEventListener('click', onClickCapture as EventListener, {
      capture: true,
      passive: true,
    });

    target.addEventListener(TRANSCRIPT_HOLD_EVENT, onHold, passive);

    window.addEventListener('keydown', onWindowKeyDown, passive);

    scrollerResized.observe(scroller);
    if (content) contentResized.observe(content);

    return () => {
      clearFoldExpandTimer();
      target.removeEventListener('scroll', onScroll);
      target.removeEventListener('scrollend', onScrollEnd);
      target.removeEventListener('wheel', onWheel as EventListener);
      target.removeEventListener('touchstart', onTouchStart as EventListener);
      target.removeEventListener('touchmove', onTouchMove as EventListener);
      target.removeEventListener('touchend', onTouchEnd);
      target.removeEventListener('pointerdown', onPointerDown as EventListener);
      target.removeEventListener('click', onClickCapture as EventListener, {
        capture: true,
      });

      target.removeEventListener(TRANSCRIPT_HOLD_EVENT, onHold);

      window.removeEventListener('keydown', onWindowKeyDown);
      scrollerResized.disconnect();
      contentResized.disconnect();
    };
  }, [end, pin, setAwayIfChanged, clearFoldExpandTimer]);

  return {follow, away};
}
