import assert from 'node:assert/strict';
import {test} from 'node:test';

import type {CoreEvent} from '@n8n-werk/protocol';

import {
  emptyTranscript,
  reduce,
} from '../src/renderer/src/features/transcript/transcript-reducer.ts';
import {
  applyFinishRestore,
  applyResizeEvent,
  applyScrollEnd,
  applyScrollEvent,
  applyUserUnfollow,
  AWAY_THRESHOLD,
  createScrollMachine,
  didPrepend,
  FOLLOW_SLACK,
  holdTranscriptScroll,
  isExpandControl,
  TRANSCRIPT_HOLD_EVENT,
  willCenterAwayFromBottom,
  type PrependSnapshot,
  resetScrollMachine,
  syncScrollMachine,
} from '../src/renderer/src/features/transcript/use-transcript-scroll.ts';

let seq = 0;
const ev = (e: object) => ({sessionId: 't1', seq: seq++, ...e}) as CoreEvent;

test('didPrepend returns false when pending is null or for another thread', () => {
  const snap: PrependSnapshot = {
    threadId: 't1',
    prevCount: 2,
    prevItemCount: 4,
    prevFirstItemId: 'item-1',
  };

  assert.equal(didPrepend(null, 't1', 6, 'item-0'), false);
  assert.equal(didPrepend(snap, 't2', 6, 'item-0'), false);
});

test('didPrepend detects earlier events prepended into the same leading turn', () => {
  const tail = reduce(emptyTranscript, {
    type: 'load',
    events: [
      ev({type: 'tool.started', callId: 'c2', tool: 'read_file', input: {}}),
      ev({type: 'tool.finished', callId: 'c2', output: 'ok'}),
      ev({type: 'assistant.message', text: 'done'}),
    ],
  });

  const snap: PrependSnapshot = {
    threadId: 't1',
    prevCount: 1,
    prevItemCount: tail.items.length,
    prevFirstItemId: tail.items[0]?.id,
  };

  const combined = reduce(tail, {
    type: 'prepend',
    events: [
      ev({type: 'turn.started', text: 'huge turn'}),
      ev({type: 'tool.started', callId: 'c1', tool: 'read_file', input: {}}),
      ev({type: 'tool.finished', callId: 'c1', output: 'ok'}),
    ],
  });

  assert.equal(
    didPrepend(snap, 't1', combined.items.length, combined.items[0]?.id),
    true,
  );
});

test('didPrepend ignores items appended at the end while an earlier-page fetch is in flight', () => {
  const tail = reduce(emptyTranscript, {
    type: 'load',
    events: [
      ev({type: 'turn.started', text: 'first'}),
      ev({type: 'assistant.message', text: 'reply 1'}),
    ],
  });

  const snap: PrependSnapshot = {
    threadId: 't1',
    prevCount: 1,
    prevItemCount: tail.items.length,
    prevFirstItemId: tail.items[0]?.id,
  };

  const appended = reduce(tail, {
    type: 'events',
    events: [
      ev({type: 'turn.started', text: 'second'}),
      ev({type: 'assistant.message', text: 'reply 2'}),
    ],
  });

  assert.equal(
    didPrepend(snap, 't1', appended.items.length, appended.items[0]?.id),
    false,
  );
});

test('didPrepend handles empty pages and initially empty transcripts', () => {
  const emptySnap: PrependSnapshot = {
    threadId: 't1',
    prevCount: 0,
    prevItemCount: 0,
    prevFirstItemId: undefined,
  };

  assert.equal(didPrepend(emptySnap, 't1', 0, undefined), false);
  assert.equal(didPrepend(emptySnap, 't1', 2, 'item-1'), true);
});

test('growing clientHeight clamps scrollTop down without unfollowing', () => {
  const m = createScrollMachine();
  syncScrollMachine(m, {
    scrollTop: 4200,
    scrollHeight: 5000,
    clientHeight: 800,
  });

  const t = applyScrollEvent(m, {
    scrollTop: 4060,
    scrollHeight: 5000,
    clientHeight: 940,
  });

  assert.equal(m.mode, 'following');
  assert.equal(t.unfollowed, false);
  assert.equal(t.away, false);
});

test('shrinking scrollHeight clamps scrollTop down without unfollowing', () => {
  const m = createScrollMachine();
  syncScrollMachine(m, {
    scrollTop: 4200,
    scrollHeight: 5000,
    clientHeight: 800,
  });

  const t = applyScrollEvent(m, {
    scrollTop: 3000,
    scrollHeight: 3800,
    clientHeight: 800,
  });

  assert.equal(m.mode, 'following');
  assert.equal(t.unfollowed, false);
  assert.equal(t.away, false);
});

test('HiDPI subpixel scrollTop jitter does not unfollow', () => {
  const m = createScrollMachine();
  syncScrollMachine(m, {
    scrollTop: 1300.5,
    scrollHeight: 2100,
    clientHeight: 800,
  });

  const t = applyScrollEvent(m, {
    scrollTop: 1300,
    scrollHeight: 2100,
    clientHeight: 800,
  });

  assert.equal(m.mode, 'following');
  assert.equal(t.unfollowed, false);
  assert.equal(t.away, false);
});

test('explicit 1px upward trackpad wheel stays in reading until user scrolls down', () => {
  const m = createScrollMachine();
  syncScrollMachine(m, {
    scrollTop: 4200,
    scrollHeight: 5000,
    clientHeight: 800,
  });

  // Wheel up transitions to reading with explicit upward intent.
  const wheel = applyUserUnfollow(m, {
    scrollTop: 4200,
    scrollHeight: 5000,
    clientHeight: 800,
  });

  assert.equal(m.mode, 'reading');
  assert.equal(wheel.unfollowed, true);

  // Follow-up 1px scroll event (within SCROLL_EPSILON and FOLLOW_SLACK) must NOT snap back to following.
  const tinyUp = applyScrollEvent(m, {
    scrollTop: 4199,
    scrollHeight: 5000,
    clientHeight: 800,
  });

  assert.equal(m.mode, 'reading');
  assert.equal(tinyUp.reachedEnd, false);
  assert.equal(tinyUp.shouldPin, false);

  // Another 1px upward step while content streams below still stays in reading.
  const secondUp = applyScrollEvent(m, {
    scrollTop: 4198,
    scrollHeight: 5020,
    clientHeight: 800,
  });

  assert.equal(m.mode, 'reading');
  assert.equal(secondUp.reachedEnd, false);

  // Once the user actively scrolls downward into FOLLOW_SLACK, following resumes.
  const scrollDown = applyScrollEvent(m, {
    scrollTop: 4215,
    scrollHeight: 5020,
    clientHeight: 800,
  });

  assert.equal(m.mode, 'following');
  assert.equal(scrollDown.reachedEnd, true);
});

test('resizing the window taller to expose the actual bottom resumes following even after upward wheel', () => {
  const m = createScrollMachine();
  syncScrollMachine(m, {
    scrollTop: 4200,
    scrollHeight: 5000,
    clientHeight: 800,
  });

  // User scrolls up 20px via wheel.
  applyUserUnfollow(m, {
    scrollTop: 4200,
    scrollHeight: 5000,
    clientHeight: 800,
  });

  applyScrollEvent(m, {scrollTop: 4180, scrollHeight: 5000, clientHeight: 800});
  assert.equal(m.mode, 'reading');

  // Window grows 100px taller: browser clamps scrollTop down to 4100 (actual bottom, dist = 0).
  const t = applyScrollEvent(m, {
    scrollTop: 4100,
    scrollHeight: 5000,
    clientHeight: 900,
  });

  assert.equal(m.mode, 'following');
  assert.equal(t.reachedEnd, true);
  assert.equal(t.away, false);

  // Same via ResizeObserver when no scroll event fires first.
  const m2 = createScrollMachine();
  syncScrollMachine(m2, {
    scrollTop: 4200,
    scrollHeight: 5000,
    clientHeight: 800,
  });

  applyUserUnfollow(m2, {
    scrollTop: 4200,
    scrollHeight: 5000,
    clientHeight: 800,
  });

  applyScrollEvent(m2, {
    scrollTop: 4180,
    scrollHeight: 5000,
    clientHeight: 800,
  });

  const r = applyResizeEvent(m2, 'scroller', {
    scrollTop: 4100,
    scrollHeight: 5000,
    clientHeight: 900,
  });

  assert.equal(m2.mode, 'following');
  assert.equal(r.reachedEnd, true);
});

test('genuine upward scroll unfollows even for small movements near the bottom', () => {
  const m = createScrollMachine();
  syncScrollMachine(m, {
    scrollTop: 4200,
    scrollHeight: 5000,
    clientHeight: 800,
  });

  const t1 = applyScrollEvent(m, {
    scrollTop: 4190,
    scrollHeight: 5000,
    clientHeight: 800,
  });

  assert.equal(m.mode, 'reading');
  assert.equal(t1.unfollowed, true);
  assert.equal(t1.away, false);

  const t2 = applyScrollEvent(m, {
    scrollTop: 4200 - AWAY_THRESHOLD - 40,
    scrollHeight: 5000,
    clientHeight: 800,
  });

  assert.equal(m.mode, 'reading');
  assert.equal(t2.unfollowed, false);
  assert.equal(t2.away, true);

  const t3 = applyScrollEvent(m, {
    scrollTop: 5000 - 800 - FOLLOW_SLACK,
    scrollHeight: 5000,
    clientHeight: 800,
  });

  assert.equal(m.mode, 'following');
  assert.equal(t3.reachedEnd, true);
  assert.equal(t3.away, false);
});

test('scroller resize from async bottom bars stays pinned in following mode', () => {
  const m = createScrollMachine();
  syncScrollMachine(m, {
    scrollTop: 4200,
    scrollHeight: 5000,
    clientHeight: 800,
  });

  const t = applyResizeEvent(m, 'scroller', {
    scrollTop: 4200,
    scrollHeight: 5000,
    clientHeight: 680,
  });

  assert.equal(m.mode, 'following');
  assert.equal(t.shouldPin, true);
  assert.equal(t.unfollowed, false);
  assert.equal(t.away, false);
});

test('expanding a fold transitions cleanly to reading instead of snapping to bottom', () => {
  const m = createScrollMachine();
  syncScrollMachine(m, {
    scrollTop: 4200,
    scrollHeight: 5000,
    clientHeight: 800,
  });

  m.pendingFoldExpand = true;
  const t = applyResizeEvent(m, 'content', {
    scrollTop: 4200,
    scrollHeight: 5600,
    clientHeight: 800,
  });

  assert.equal(m.mode, 'reading');
  assert.equal(m.pendingFoldExpand, false);
  assert.equal(t.shouldPin, false);
  assert.equal(t.unfollowed, true);
  assert.equal(t.away, true);

  const t2 = applyResizeEvent(m, 'content', {
    scrollTop: 4200,
    scrollHeight: 5800,
    clientHeight: 800,
  });

  assert.equal(m.mode, 'reading');
  assert.equal(t2.shouldPin, false);
});

test('jumping mode settles cleanly on scrollend and cancels on user unfollow', () => {
  const m = createScrollMachine();
  m.mode = 'jumping';
  syncScrollMachine(m, {
    scrollTop: 1000,
    scrollHeight: 5000,
    clientHeight: 800,
  });

  const mid = applyScrollEvent(m, {
    scrollTop: 2500,
    scrollHeight: 5200,
    clientHeight: 800,
  });

  assert.equal(m.mode, 'jumping');
  assert.equal(mid.shouldPin, false);
  assert.equal(mid.away, false);

  const end = applyScrollEnd(m, {
    scrollTop: 4200,
    scrollHeight: 5400,
    clientHeight: 800,
  });

  assert.equal(m.mode, 'following');
  assert.equal(end.reachedEnd, true);
  assert.equal(end.shouldPin, true);
  assert.equal(end.away, false);

  m.mode = 'jumping';
  const interrupted = applyUserUnfollow(m, {
    scrollTop: 2000,
    scrollHeight: 5400,
    clientHeight: 800,
  });

  assert.equal(m.mode, 'reading');
  assert.equal(interrupted.unfollowed, true);
  assert.equal(interrupted.away, true);
});

test('restoring mode ignores interim scroll/resize and resumes following when restored near bottom', () => {
  const m = createScrollMachine();
  m.mode = 'restoring';

  const during = applyScrollEvent(m, {
    scrollTop: 500,
    scrollHeight: 5000,
    clientHeight: 800,
  });

  assert.equal(m.mode, 'restoring');
  assert.equal(during.unfollowed, false);
  assert.equal(during.shouldPin, false);

  const nearEnd = applyFinishRestore(m, {
    scrollTop: 4190,
    scrollHeight: 5000,
    clientHeight: 800,
  });

  assert.equal(nearEnd.mode, 'following');
  assert.equal(m.mode, 'following');
  assert.equal(nearEnd.away, false);

  m.mode = 'restoring';
  const farUp = applyFinishRestore(m, {
    scrollTop: 1200,
    scrollHeight: 5000,
    clientHeight: 800,
  });

  assert.equal(farUp.mode, 'reading');
  assert.equal(m.mode, 'reading');
  assert.equal(farUp.away, true);
});

test('resetScrollMachine prevents the first scroll event after a thread switch from looking upward', () => {
  const m = createScrollMachine();
  syncScrollMachine(m, {
    scrollTop: 9000,
    scrollHeight: 9800,
    clientHeight: 800,
  });

  resetScrollMachine(m);

  const t = applyScrollEvent(m, {
    scrollTop: 400,
    scrollHeight: 1200,
    clientHeight: 800,
  });

  assert.equal(m.mode, 'following');
  assert.equal(t.unfollowed, false);
  assert.equal(t.away, false);
});

test('isExpandControl matches closed inline folds and ignores open folds and popup triggers', () => {
  const prevElement = globalThis.Element;
  const prevDetails = globalThis.HTMLDetailsElement;

  class FakeElement {
    attrs = new Map<string, string>();
    parentElement: FakeElement | null = null;
    summary: FakeElement | null = null;
    expandable: FakeElement | null = null;

    getAttribute(name: string) {
      return this.attrs.get(name) ?? null;
    }

    hasAttribute(name: string) {
      return this.attrs.has(name);
    }

    closest(selector: string) {
      if (selector === 'summary') return this.summary;
      if (selector === '[aria-expanded]') return this.expandable;

      return null;
    }
  }

  class FakeDetails extends FakeElement {
    open = false;
  }

  globalThis.Element = FakeElement as unknown as typeof Element;
  globalThis.HTMLDetailsElement =
    FakeDetails as unknown as typeof HTMLDetailsElement;

  try {
    const closedDetails = new FakeDetails();
    closedDetails.open = false;
    const closedSummary = new FakeElement();
    closedSummary.parentElement = closedDetails;
    closedSummary.summary = closedSummary;
    assert.equal(
      isExpandControl(closedSummary as unknown as EventTarget),
      true,
    );

    const openDetails = new FakeDetails();
    openDetails.open = true;
    const openSummary = new FakeElement();
    openSummary.parentElement = openDetails;
    openSummary.summary = openSummary;
    assert.equal(isExpandControl(openSummary as unknown as EventTarget), false);

    const foldBtn = new FakeElement();
    foldBtn.attrs.set('aria-expanded', 'false');
    foldBtn.expandable = foldBtn;
    assert.equal(isExpandControl(foldBtn as unknown as EventTarget), true);

    const menuBtn = new FakeElement();
    menuBtn.attrs.set('aria-expanded', 'false');
    menuBtn.attrs.set('aria-haspopup', 'menu');
    menuBtn.expandable = menuBtn;
    assert.equal(isExpandControl(menuBtn as unknown as EventTarget), false);
  } finally {
    globalThis.Element = prevElement;
    globalThis.HTMLDetailsElement = prevDetails;
  }
});

test('async content growth after a thread switch stays pinned when no fold click occurred', () => {
  const m = createScrollMachine();
  resetScrollMachine(m);
  syncScrollMachine(m, {
    scrollTop: 3255,
    scrollHeight: 3835,
    clientHeight: 580,
  });

  // Simulates an inline show_page iframe reporting its full height (+988px) after fill().
  const t = applyResizeEvent(m, 'content', {
    scrollTop: 3255,
    scrollHeight: 4823,
    clientHeight: 580,
  });

  assert.equal(m.mode, 'following');
  assert.equal(t.shouldPin, true);
  assert.equal(t.unfollowed, false);
  assert.equal(t.away, false);
});

test('holdTranscriptScroll dispatches a bubbling transcript-hold event', () => {
  let received: CustomEvent | null = null;
  const fakeTarget = {
    dispatchEvent(e: Event) {
      received = e as CustomEvent;

      return true;
    },
  };

  holdTranscriptScroll(fakeTarget as unknown as Element);

  assert.ok(received);
  assert.equal((received as CustomEvent).type, TRANSCRIPT_HOLD_EVENT);
  assert.equal((received as CustomEvent).bubbles, true);
  assert.equal((received as CustomEvent).detail, fakeTarget);
});

test('willCenterAwayFromBottom distinguishes rows near the bottom from rows further up', () => {
  const scroller = {
    scrollTop: 4200,
    scrollHeight: 5000,
    clientHeight: 800,
    getBoundingClientRect: () => ({top: 0, height: 800}),
  } as unknown as Element;

  // Row in the lower half of the viewport: centering clamps to maxTop (4200), so stays at bottom.
  const nearBottom = {
    getBoundingClientRect: () => ({top: 600, height: 40}),
  } as unknown as Element;

  assert.equal(willCenterAwayFromBottom(scroller, nearBottom), false);

  // Row near the top of the viewport (or above): centering lands well above maxTop - FOLLOW_SLACK.
  const furtherUp = {
    getBoundingClientRect: () => ({top: 50, height: 40}),
  } as unknown as Element;

  assert.equal(willCenterAwayFromBottom(scroller, furtherUp), true);
});
