/**
 * Which file cards on the Changes page have their Monaco diff built. Building one takes 50-100 ms on the main
 * thread, so building it as its card scrolled into reach froze the page mid-scroll. Instead:
 * - a card near the view builds at once, as before;
 * - while the page is idle and not scrolling, the nearest cards below and above the view build one at a time, so
 *   scrolling reaches editors that already exist;
 * - built editors stay until their total height or count passes a limit, and then the ones furthest from the view go
 *   first;
 * - while the page is hidden nothing happens, and once it has been hidden a while the editors away from the view go.
 */

export interface MountLimits {
  /**
   * The most diff height, in px (about 19 a line), kept built at once. Every built line costs memory (about 0.1 MB
   * of renderer memory per line on PR #166), so this holds the diffs around the view, not a whole large PR.
   */
  budget: number;
  /**
   * The most editors kept built at once, however small: each one's DOM, listeners and resize work cost something of
   * their own, so thirty tiny files would add up where the height budget doesn't see it.
   */
  maxEditors: number;
  /** How far from the view, in px, a card builds ahead; further ones build when they come near. */
  reach: number;
}

/** Unified diffs. */
export const UNIFIED_LIMITS: MountLimits = {
  budget: 25_000,
  maxEditors: 10,
  reach: 5000,
};
/** Side-by-side diffs build two editors for the same height, so they keep half as much. */
export const SPLIT_LIMITS: MountLimits = {
  budget: 12_500,
  maxEditors: 6,
  reach: 5000,
};
/** How long scrolling must have stopped before a card builds ahead: a build mid-scroll would be the hitch itself. */
export const QUIET_MS = 200;
/**
 * The least idle time left in the frame for a build to start; less means the page is busy. Small, since anything
 * animating (a spinner, a blinking avatar) caps idle periods at the frame time left, ~8 ms at 120 Hz.
 */
export const MIN_IDLE_MS = 5;
/** While scrolling goes on, editors over a limit wait for a pause to drop, unless the overshoot passes this. */
export const HARD_CAP = 1.5;
/** How long to wait for a build to finish (its diff folded and measured) before starting the next anyway. */
export const SETTLE_MS = 1000;
/** How long the page stays hidden (another tab, a background window) before the editors away from the view go. */
export const HIDDEN_DROP_MS = 45_000;

export interface Span {
  top: number;
  bottom: number;
}

export interface MountTarget {
  /** The card, whose box decides how far it is from the view. */
  el: {getBoundingClientRect(): Span};
  /** Its diff's height in px, measured once built, estimated before. */
  cost: number;
  /** Near the view: built now and never dropped. */
  near: boolean;
  /** Holds something unsaved (a draft): built and never dropped. */
  pinned: boolean;
  /**
   * Changes whenever the diff's text does. A kept editor built for other text is dropped and rebuilt while idle, so
   * a batch of edits doesn't rebuild every kept editor at once; near or pinned ones rebuild at once, as they show.
   */
  content: number;
}

/** What the page offers the scheduler; tests pass a fake. */
export interface MountEnv {
  now(): number;
  /** Runs `run` when the page is next idle; returns a cancel. */
  idle(run: (timeRemaining: () => number) => void): () => void;
  later(run: () => void, ms: number): () => void;
  /**
   * Starts watching the container `el` scrolls in: `scrolled` on every scroll, `toggled` when it was hidden or shown.
   * `view` is its visible span, or null while it's hidden.
   */
  watch(
    el: MountTarget['el'],
    on: {scrolled(): void; toggled(): void},
  ): {view(): Span | null; stop(): void};
}

interface Slot extends MountTarget {
  built: boolean;
}

interface Ranked {
  id: string;
  slot: Slot;
  /** Px between the card and the view, 0 when it shows. */
  distance: number;
  above: boolean;
}

/** Cards by distance from the view, nearest first; at the same distance, the one below (where reading goes) first. */
export function rankByDistance(
  slots: Iterable<[string, Slot]>,
  view: Span,
): Ranked[] {
  const ranked: Ranked[] = [];

  for (const [id, slot] of slots) {
    const box = slot.el.getBoundingClientRect();
    const above = box.bottom < view.top;
    const distance = above
      ? view.top - box.bottom
      : Math.max(0, box.top - view.bottom);

    ranked.push({id, slot, distance, above});
  }

  return ranked.sort(
    (a, b) => a.distance - b.distance || Number(a.above) - Number(b.above),
  );
}

export class DiffMounts {
  private readonly slots = new Map<string, Slot>();
  private readonly listeners = new Map<string, Set<() => void>>();
  private readonly env: MountEnv;
  private readonly limits: MountLimits;
  private watcher: ReturnType<MountEnv['watch']> | null = null;
  private lastScroll = -Infinity;
  private cancel: (() => void) | null = null;
  /** The card built ahead last, until its diff settles. */
  private settling: {id: string; since: number} | null = null;
  /** When a turn first found the page hidden; null while it shows. */
  private hiddenSince: number | null = null;

  constructor(env: MountEnv, limits: MountLimits = UNIFIED_LIMITS) {
    this.env = env;
    this.limits = limits;
  }

  /** Whether the card's editor is built, for `content` when given: built for older text, it's due a rebuild. */
  isBuilt(id: string, content?: number): boolean {
    const slot = this.slots.get(id);
    if (!slot?.built) return false;

    return content === undefined || slot.content === content;
  }

  subscribe(id: string, listener: () => void): () => void {
    let set = this.listeners.get(id);
    if (!set) this.listeners.set(id, (set = new Set()));
    set.add(listener);

    return () => {
      set.delete(listener);
      if (set.size === 0) this.listeners.delete(id);
    };
  }

  /** Adds or updates a card that can show a diff. */
  set(id: string, target: MountTarget): void {
    let slot = this.slots.get(id);

    if (!slot) {
      slot = {...target, built: false};
      this.slots.set(id, slot);
    } else {
      const stale = slot.content !== target.content;
      Object.assign(slot, target);
      if (stale && !slot.near && !slot.pinned) this.mark(id, false);
    }

    this.watcher ??= this.env.watch(target.el, {
      scrolled: () => {
        this.lastScroll = this.env.now();
        // Scrolling inside one tall diff changes no card, so nothing else would look again once it stops.
        this.wait(QUIET_MS);
      },
      toggled: () => this.toggled(),
    });

    // Near or holding a draft, the card shows its diff anyway; marking it built keeps it once it's away.
    if ((slot.near || slot.pinned) && !slot.built) this.mark(id, true);
    this.schedule();
  }

  /** The card can't show a diff any more (folded, gone). */
  remove(id: string): void {
    const slot = this.slots.get(id);
    if (!slot) return;
    this.slots.delete(id);
    if (this.settling?.id === id) this.settling = null;
    this.schedule();
  }

  /** A card's diff finished building: the next one can start. */
  settled(id: string): void {
    if (this.settling?.id !== id) return;
    this.settling = null;
    // It may be waiting out SETTLE_MS for this one: look again now instead.
    this.cancel?.();
    this.cancel = null;
    this.schedule();
  }

  /** Stops watching and building until the next `set`; the page calls it when it goes. */
  stop(): void {
    this.cancel?.();
    this.cancel = null;
    this.settling = null;
    this.hiddenSince = null;
    this.watcher?.stop();
    this.watcher = null;
  }

  /**
   * Shown again: stop waiting out the hidden time and look now. Hidden: a turn starts the hidden time, even when the
   * queue had gone quiet.
   */
  private toggled() {
    if (this.watcher?.view()) {
      if (this.hiddenSince === null) return;
      this.hiddenSince = null;
      this.cancel?.();
      this.cancel = null;
    }

    this.schedule();
  }

  /** Hidden, nothing builds; once hidden long enough, every editor that isn't near the view or holding a draft goes. */
  private whileHidden(now: number) {
    this.hiddenSince ??= now;
    const left = HIDDEN_DROP_MS - (now - this.hiddenSince);
    if (left > 0) return this.wait(left);

    for (const [id, slot] of this.slots)
      if (!slot.near && !slot.pinned) this.mark(id, false);
  }

  private mark(id: string, built: boolean) {
    const slot = this.slots.get(id);
    if (!slot || slot.built === built) return;
    slot.built = built;
    if (!built && this.settling?.id === id) this.settling = null;
    for (const listener of this.listeners.get(id) ?? []) listener();
  }

  private schedule() {
    if (this.cancel || !this.watcher) return;
    this.cancel = this.env.idle(timeRemaining => {
      this.cancel = null;
      this.tick(timeRemaining);
    });
  }

  private wait(ms: number) {
    if (this.cancel || !this.watcher) return;
    this.cancel = this.env.later(() => {
      this.cancel = null;
      this.schedule();
    }, ms);
  }

  private tick(timeRemaining: () => number) {
    if (this.slots.size === 0) return;
    const now = this.env.now();
    const view = this.watcher?.view();
    if (!view) return this.whileHidden(now);
    this.hiddenSince = null;

    // What's built, from the slots alone: ranking measures every card, so it waits until there's work and time.
    const {kept, count, unbuilt} = this.usage();
    const {budget, maxEditors} = this.limits;
    const over = kept > budget || count > maxEditors;
    const farOver =
      kept > budget * HARD_CAP || count > Math.floor(maxEditors * HARD_CAP);

    if (!over && !unbuilt) return;

    const sinceScroll = now - this.lastScroll;
    const quiet = sinceScroll >= QUIET_MS;
    // Over a limit, the furthest editor goes, one a turn, once scrolling pauses (sooner when far over).
    if (!quiet && !farOver) return this.wait(QUIET_MS - sinceScroll);
    const settle = this.settling ? SETTLE_MS - (now - this.settling.since) : 0;
    if (!over && settle > 0) return this.wait(settle);
    if (timeRemaining() < MIN_IDLE_MS) return this.schedule();

    const ranked = rankByDistance(this.slots, view);
    const droppable = ranked.filter(
      r => r.slot.built && !r.slot.near && !r.slot.pinned,
    );

    const furthest = droppable.at(-1);

    if (over && furthest) {
      this.mark(furthest.id, false);

      return this.schedule();
    }

    if (!quiet) return this.wait(QUIET_MS - sinceScroll);
    if (settle > 0) return this.wait(settle);

    this.buildNext(ranked, droppable, kept, count, now);
  }

  private usage() {
    let kept = 0;
    let count = 0;
    let unbuilt = false;

    for (const slot of this.slots.values()) {
      if (!slot.built) unbuilt = true;
      else {
        kept += slot.cost;
        count++;
      }
    }

    return {kept, count, unbuilt};
  }

  private buildNext(
    ranked: Ranked[],
    droppable: Ranked[],
    kept: number,
    count: number,
    now: number,
  ) {
    const {budget, maxEditors, reach} = this.limits;

    for (const next of ranked) {
      if (next.distance > reach) return;
      if (next.slot.built) continue;

      if (kept + next.slot.cost <= budget && count < maxEditors) {
        this.settling = {id: next.id, since: now};
        this.mark(next.id, true);

        return this.schedule();
      }

      // Make room only by dropping editors further away than this one, and only when dropping all of them would:
      // otherwise it would drop them for nothing. One too big to fit builds when it comes near; try the next.
      const farther = droppable.filter(r => r.distance > next.distance);
      const freeable = farther.reduce((sum, r) => sum + r.slot.cost, 0);

      const victim = farther.at(-1);

      if (
        victim &&
        kept - freeable + next.slot.cost <= budget &&
        count - farther.length < maxEditors
      ) {
        this.mark(victim.id, false);

        return this.schedule();
      }
    }
  }
}

/** The browser's idle callbacks and the scroll container the cards are in. */
export function browserMountEnv(
  scrollParent: (el: HTMLElement) => HTMLElement,
): MountEnv {
  return {
    now: () => performance.now(),
    idle: run => {
      const handle = requestIdleCallback(deadline =>
        run(() => deadline.timeRemaining()),
      );

      return () => cancelIdleCallback(handle);
    },
    later: (run, ms) => {
      const handle = setTimeout(run, ms);

      return () => clearTimeout(handle);
    },
    watch: (el, on) => {
      const scroller = scrollParent(el as HTMLElement);
      const page =
        scroller === document.documentElement ||
        scroller === document.scrollingElement;

      const target: EventTarget = page ? window : scroller;
      // Hidden: a background window, or an inactive tab with display:none.
      const hidden = () =>
        document.visibilityState === 'hidden' || scroller.clientHeight === 0;

      let wasHidden = hidden();

      const onToggle = () => {
        if (hidden() === wasHidden) return;
        wasHidden = !wasHidden;
        on.toggled();
      };

      // An inactive tab hides by losing its size (display:none) and shows by getting it back; a window, by turning
      // hidden or visible.
      const resized = new ResizeObserver(onToggle);
      resized.observe(scroller);
      document.addEventListener('visibilitychange', onToggle);
      target.addEventListener('scroll', on.scrolled, {passive: true});

      return {
        view: () => {
          if (hidden()) return null;
          if (page) return {top: 0, bottom: window.innerHeight};
          const box = scroller.getBoundingClientRect();

          return {top: box.top, bottom: box.bottom};
        },
        stop: () => {
          target.removeEventListener('scroll', on.scrolled);
          document.removeEventListener('visibilitychange', onToggle);
          resized.disconnect();
        },
      };
    },
  };
}
