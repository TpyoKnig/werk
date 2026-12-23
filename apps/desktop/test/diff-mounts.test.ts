import assert from 'node:assert/strict';
import {describe, it} from 'node:test';

import {
  DiffMounts,
  HARD_CAP,
  HIDDEN_DROP_MS,
  MIN_IDLE_MS,
  type MountEnv,
  type MountLimits,
  type MountTarget,
  QUIET_MS,
  rankByDistance,
  SETTLE_MS,
  type Span,
} from '../src/renderer/src/features/changes/diff-mounts.ts';

/** A page 1000 px tall with a clock, idle turns and timers the test runs by hand. */
function fakePage() {
  let time = 1000;
  let shown: Span | null = {top: 0, bottom: 1000};

  let on = {scrolled: () => {}, toggled: () => {}};

  const idles: Array<(timeRemaining: () => number) => void> = [];
  const timers: Array<{at: number; run: () => void}> = [];

  const env: MountEnv = {
    now: () => time,
    idle: run => {
      idles.push(run);

      return () => idles.splice(idles.indexOf(run), 1);
    },
    later: (run, ms) => {
      const timer = {at: time + ms, run};
      timers.push(timer);

      return () => timers.splice(timers.indexOf(timer), 1);
    },
    watch: (_el, handlers) => {
      on = handlers;

      return {view: () => shown, stop: () => {}};
    },
  };

  return {
    env,
    /** Runs the next idle turn; false when none is waiting. */
    idle(timeRemaining = 50): boolean {
      const run = idles.shift();
      run?.(() => timeRemaining);

      return Boolean(run);
    },
    /** Runs idle turns until there's nothing left to do. */
    settle(onBuilt?: () => void): void {
      for (let i = 0; i < 100 && this.idle(); i++) onBuilt?.();
    },
    advance(ms: number): void {
      time += ms;

      for (const timer of timers.filter(t => t.at <= time)) {
        timers.splice(timers.indexOf(timer), 1);
        timer.run();
      }
    },
    scroll(): void {
      on.scrolled();
    },
    hide(hidden: boolean): void {
      shown = hidden ? null : {top: 0, bottom: 1000};
      on.toggled();
    },
    /** How many timers are waiting. */
    timers(): number {
      return timers.length;
    },
  };
}

/** A card `top` px below the top of the view (negative: above it), `height` tall. */
function card(top: number, height = 500, more: Partial<MountTarget> = {}) {
  const box = {top, height};

  return {
    box,
    target: (): MountTarget => ({
      el: {
        getBoundingClientRect: () => ({
          top: box.top,
          bottom: box.top + box.height,
        }),
      },
      cost: box.height,
      near: false,
      pinned: false,
      content: 0,
      ...more,
    }),
  };
}

/** Only a height budget: no editor cap, and building ahead reaches any distance. */
function budget(px: number, more: Partial<MountLimits> = {}): MountLimits {
  return {budget: px, maxEditors: Infinity, reach: Infinity, ...more};
}

function built(mounts: DiffMounts, ids: string[]): string[] {
  return ids.filter(id => mounts.isBuilt(id));
}

describe('rankByDistance', () => {
  it('puts the nearest card first, and the one below first at the same distance', () => {
    const slot = (top: number) => ({...card(top).target(), built: false});
    const slots: Array<[string, ReturnType<typeof slot>]> = [
      ['above', slot(-700)],
      ['shown', slot(200)],
      ['below', slot(1200)],
      ['far', slot(5000)],
    ];

    const ranked = rankByDistance(slots, {top: 0, bottom: 1000});
    assert.deepEqual(
      ranked.map(r => [r.id, r.distance]),
      [
        ['shown', 0],
        ['below', 200],
        ['above', 200],
        ['far', 4000],
      ],
    );
  });
});

describe('DiffMounts', () => {
  it('builds a card near the view at once, and others only when the page is idle', () => {
    const page = fakePage();
    const mounts = new DiffMounts(page.env, budget(10_000));
    mounts.set('near', {...card(0).target(), near: true});
    mounts.set('far', card(3000).target());

    assert.deepEqual(built(mounts, ['near', 'far']), ['near']);
    page.idle();
    assert.deepEqual(built(mounts, ['near', 'far']), ['near', 'far']);
  });

  it('builds ahead one card at a time, nearest first, each after the last one settles', () => {
    const page = fakePage();
    const mounts = new DiffMounts(page.env, budget(10_000));
    const ids = ['b3', 'b1', 'a1', 'b2'];
    mounts.set('b3', card(4000).target());
    mounts.set('b1', card(1500).target());
    mounts.set('a1', card(-1100).target());
    mounts.set('b2', card(2500).target());

    page.idle();
    assert.deepEqual(built(mounts, ids), ['b1']);
    // Still settling: the next turn waits instead of starting another build.
    page.idle();
    assert.deepEqual(built(mounts, ids), ['b1']);

    mounts.settled('b1');
    page.idle();
    assert.deepEqual(built(mounts, ids), ['b1', 'a1']);

    // A build that never reports settling holds the queue for SETTLE_MS at most.
    page.advance(SETTLE_MS);
    page.idle();
    assert.deepEqual(built(mounts, ids), ['b1', 'a1', 'b2']);
  });

  it('waits while the page scrolls, is hidden or is busy', () => {
    const page = fakePage();
    const mounts = new DiffMounts(page.env, budget(10_000));
    mounts.set('far', card(3000).target());

    page.scroll();
    page.idle();
    assert.equal(mounts.isBuilt('far'), false);
    page.advance(QUIET_MS);

    page.hide(true);
    page.idle();
    assert.equal(mounts.isBuilt('far'), false);
    page.hide(false);

    page.idle(MIN_IDLE_MS - 1);
    assert.equal(mounts.isBuilt('far'), false);

    page.idle();
    assert.equal(mounts.isBuilt('far'), true);
  });

  it('keeps built cards when they scroll away while under budget', () => {
    const page = fakePage();
    const mounts = new DiffMounts(page.env, budget(10_000));
    const a = card(0);
    mounts.set('a', {...a.target(), near: true});
    a.box.top = -8000;
    mounts.set('a', a.target());
    page.settle();

    assert.equal(mounts.isBuilt('a'), true);
  });

  it('drops the furthest cards once over budget, never near ones or ones holding a draft', () => {
    const page = fakePage();
    const mounts = new DiffMounts(page.env, budget(1500));
    const ids = ['draft', 'far', 'mid', 'near'];
    const draft = card(0);
    const far = card(0);
    const mid = card(0);
    mounts.set('draft', {...draft.target(), near: true});
    mounts.set('far', {...far.target(), near: true});
    mounts.set('mid', {...mid.target(), near: true});
    mounts.set('near', {...card(0).target(), near: true});

    // They scroll away: 2000 px built against a 1500 px budget.
    draft.box.top = -9000;
    far.box.top = -6000;
    mid.box.top = -3000;
    mounts.set('draft', {...draft.target(), pinned: true});
    mounts.set('far', far.target());
    mounts.set('mid', mid.target());
    page.settle();

    assert.deepEqual(built(mounts, ids), ['draft', 'mid', 'near']);
  });

  it('drops a far card to build a nearer one ahead, but never a nearer one for a far one', () => {
    const page = fakePage();
    const mounts = new DiffMounts(page.env, budget(800));
    const ids = ['old', 'next', 'later'];
    const old = card(0);
    mounts.set('old', {...old.target(), near: true});
    old.box.top = -5000;
    mounts.set('old', old.target());
    mounts.set('next', card(1500).target());

    page.settle(() => mounts.settled('next'));
    assert.deepEqual(built(mounts, ids), ['next']);

    mounts.set('later', card(6000).target());
    page.settle();
    assert.deepEqual(built(mounts, ids), ['next']);
  });

  it('waits for scrolling to pause before dropping, unless far past the budget', () => {
    const away = (mounts: DiffMounts, ids: string[]) => {
      ids.forEach((id, i) => {
        const c = card(0);
        mounts.set(id, {...c.target(), near: true});
        c.box.top = -2000 * (i + 1);
        mounts.set(id, c.target());
      });
    };

    // 1000 px built against 700: within HARD_CAP, so it waits for the pause.
    const page = fakePage();
    const mounts = new DiffMounts(page.env, budget(700));
    away(mounts, ['near', 'far']);
    page.scroll();
    page.idle();
    assert.deepEqual(built(mounts, ['near', 'far']), ['near', 'far']);
    page.advance(QUIET_MS);
    page.settle();
    assert.deepEqual(built(mounts, ['near', 'far']), ['near']);

    // 1500 px against 600 is past HARD_CAP: the furthest goes mid-scroll.
    const busy = fakePage();
    const crowded = new DiffMounts(busy.env, budget(600));
    assert.ok(1500 > 600 * HARD_CAP);
    away(crowded, ['a', 'b', 'c']);
    busy.scroll();
    busy.idle();
    assert.equal(crowded.isBuilt('c'), false);
  });

  it('skips a diff too big to fit even after dropping farther ones, and builds the next that fits', () => {
    const page = fakePage();
    const mounts = new DiffMounts(page.env, budget(1000));
    const ids = ['kept', 'tall', 'small'];
    const kept = card(0, 300);
    mounts.set('kept', {...kept.target(), near: true});
    kept.box.top = -2000;
    mounts.set('kept', kept.target());
    // Nearer than the kept one, but 2000 px against a 1000 px budget: dropping it wouldn't make room.
    mounts.set('tall', card(1500, 2000).target());
    mounts.set('small', card(4000, 300).target());

    page.settle(() => mounts.settled('small'));
    assert.deepEqual(built(mounts, ids), ['kept', 'small']);
  });

  it('looks again once scrolling stops, even when no card came near', () => {
    const page = fakePage();
    const mounts = new DiffMounts(page.env, budget(1000));
    const ids = ['below', 'above'];
    const below = card(0, 600);
    mounts.set('below', {...below.target(), near: true});
    below.box.top = 1500;
    mounts.set('below', below.target());
    // 1200 px wouldn't fit, and the kept card is nearer: nothing to do, so the queue goes quiet.
    const above = card(-2100, 600);
    mounts.set('above', above.target());
    page.settle();
    assert.deepEqual(built(mounts, ids), ['below']);
    assert.equal(page.idle(), false);

    // Scrolling inside a tall diff above: no card changes, but now the kept one is the farther.
    below.box.top = 2500;
    above.box.top = -1100;
    page.scroll();
    assert.equal(page.idle(), false);
    page.advance(QUIET_MS);
    page.settle();
    assert.deepEqual(built(mounts, ids), ['above']);
  });

  it('drops a kept editor whose text changed and rebuilds it while idle, one at a time', () => {
    const page = fakePage();
    const mounts = new DiffMounts(page.env, budget(10_000));
    const ids = ['a', 'b', 'shown', 'draft'];
    const a = card(0);
    const b = card(0);
    const draft = card(0);
    for (const [id, c] of [
      ['a', a],
      ['b', b],
      ['draft', draft],
    ] as const)
      mounts.set(id, {...c.target(), near: true});
    mounts.set('shown', {...card(0).target(), near: true});
    a.box.top = -3000;
    b.box.top = 3000;
    draft.box.top = 6000;
    mounts.set('a', a.target());
    mounts.set('b', b.target());
    mounts.set('draft', {...draft.target(), pinned: true});
    page.settle();

    let calls = 0;
    mounts.subscribe('a', () => calls++);
    // A batch of edits: every card's text changes.
    mounts.set('a', {...a.target(), content: 1});
    mounts.set('b', {...b.target(), content: 1});
    mounts.set('shown', {...card(0).target(), near: true, content: 1});
    mounts.set('draft', {...draft.target(), pinned: true, content: 1});
    const current = (id: string) => mounts.isBuilt(id, 1);

    // Near and draft-holding ones rebuild at once; the kept ones wait.
    assert.deepEqual(ids.filter(current), ['shown', 'draft']);
    assert.equal(calls, 1);

    page.idle();
    assert.deepEqual(ids.filter(current), ['b', 'shown', 'draft']);
    page.idle();
    assert.deepEqual(ids.filter(current), ['b', 'shown', 'draft']);
    mounts.settled('b');
    page.idle();
    assert.deepEqual(ids.filter(current), ids);
  });

  it('tells a card when it is built or dropped', () => {
    const page = fakePage();
    const mounts = new DiffMounts(page.env, budget(10_000));
    let calls = 0;
    const unsubscribe = mounts.subscribe('far', () => calls++);
    mounts.set('far', card(3000).target());
    page.idle();
    assert.equal(calls, 1);

    unsubscribe();
    mounts.remove('far');
    assert.equal(mounts.isBuilt('far'), false);
  });

  it('keeps no more editors than its cap, however small, dropping the furthest first', () => {
    const page = fakePage();
    const mounts = new DiffMounts(page.env, budget(10_000, {maxEditors: 2}));
    const ids = ['a', 'b', 'c'];
    const entries = ids.map(id => [id, card(0, 100)] as const);
    for (const [id, c] of entries) mounts.set(id, {...c.target(), near: true});

    entries.forEach(([, c], i) => (c.box.top = -2000 * (i + 1)));
    for (const [id, c] of entries) mounts.set(id, c.target());
    page.settle();
    assert.deepEqual(built(mounts, ids), ['a', 'b']);

    // At the cap, a nearer card builds ahead by dropping the furthest kept one.
    mounts.set('next', card(1500, 100).target());
    page.settle(() => mounts.settled('next'));
    assert.deepEqual(built(mounts, [...ids, 'next']), ['a', 'next']);
  });

  it('builds ahead only within its reach of the view', () => {
    const page = fakePage();
    const mounts = new DiffMounts(page.env, budget(10_000, {reach: 2000}));
    mounts.set('close', card(2500).target());
    mounts.set('far', card(4000).target());

    page.settle(() => mounts.settled('close'));
    assert.deepEqual(built(mounts, ['close', 'far']), ['close']);
  });

  it('starts the hidden time when hidden after the queue went quiet', () => {
    const page = fakePage();
    const mounts = new DiffMounts(page.env, budget(10_000));
    const away = card(0);
    mounts.set('away', {...away.target(), near: true});
    away.box.top = -3000;
    mounts.set('away', away.target());
    page.settle();
    assert.equal(page.idle(), false);
    assert.equal(page.timers(), 0);

    page.hide(true);
    page.idle();
    page.advance(HIDDEN_DROP_MS);
    page.idle();
    assert.equal(mounts.isBuilt('away'), false);
  });

  it('does nothing while hidden, and drops editors away from the view once hidden long enough', () => {
    const page = fakePage();
    const mounts = new DiffMounts(page.env, budget(10_000));
    const ids = ['away', 'near', 'draft'];
    const away = card(0);
    mounts.set('away', {...away.target(), near: true});
    away.box.top = -3000;
    mounts.set('away', away.target());
    mounts.set('near', {...card(0).target(), near: true});
    mounts.set('draft', {...card(4000).target(), pinned: true});
    page.settle();

    page.hide(true);
    mounts.set('later', card(2000).target());
    page.idle();
    // One timer for the hidden time, not a poll.
    assert.equal(page.timers(), 1);
    page.advance(HIDDEN_DROP_MS - 1);
    assert.equal(page.idle(), false);
    assert.deepEqual(built(mounts, ids), ids);

    page.advance(1);
    page.idle();
    assert.deepEqual(built(mounts, ids), ['near', 'draft']);
    assert.equal(page.idle(), false);
    assert.equal(page.timers(), 0);

    // Showing again builds ahead as before.
    page.hide(false);
    page.settle(() => mounts.settled('later'));
    assert.equal(mounts.isBuilt('later'), true);
  });

  it('clears settling when the building card is dropped by a content update', () => {
    const page = fakePage();
    const mounts = new DiffMounts(page.env, budget(10_000));
    const a = card(1500);
    const b = card(2500);
    mounts.set('a', a.target());
    mounts.set('b', b.target());

    // Start building `a`; it has not settled yet.
    page.idle();
    assert.deepEqual(built(mounts, ['a', 'b']), ['a']);

    // `a`'s content changes before it settles: it drops and clears `settling`, so the next idle turn rebuilds
    // immediately without waiting SETTLE_MS.
    mounts.set('a', {...a.target(), content: 1});
    assert.equal(mounts.isBuilt('a', 1), false);

    page.idle();
    assert.equal(mounts.isBuilt('a', 1), true);
  });

  it('resets settling and hidden state on stop()', () => {
    const page = fakePage();
    const mounts = new DiffMounts(page.env, budget(10_000));
    const a = card(1500);
    const b = card(2500);
    mounts.set('a', a.target());
    mounts.set('b', b.target());
    page.idle();
    assert.deepEqual(built(mounts, ['a', 'b']), ['a']);

    // Stop while `a` is still settling, then resume on a new `set`: `b` builds without waiting SETTLE_MS.
    mounts.stop();
    mounts.set('b', b.target());
    page.idle();
    assert.deepEqual(built(mounts, ['a', 'b']), ['a', 'b']);
  });
});
