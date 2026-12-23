import assert from 'node:assert/strict';
import {test} from 'node:test';

import type {ThreadSummary} from '@n8n-werk/protocol/host-api/types';

import {
  cycleStops,
  getsTab,
  shownThreads,
  threadAfter,
  threadOfStop,
  threadStop,
  withThread,
} from '../src/renderer/src/app/open-threads.ts';

const live = new Set(['a', 'b', 'c']);

test('a thread opened for the first time goes at the end, and one already open stays put', () => {
  assert.deepEqual(withThread(['a'], 'b', live), ['a', 'b']);
  const open = ['a', 'b'];
  assert.equal(withThread(open, 'a', live), open);
});

test('threads that went are dropped when another opens', () => {
  assert.deepEqual(withThread(['gone', 'a'], 'b', live), ['a', 'b']);
});

test('past the limit the thread opened first drops out', () => {
  const many = Array.from({length: 30}, (_, i) => `t${i}`);
  const next = withThread(many, 'new', new Set(many));
  assert.equal(next.length, 30);
  assert.equal(next[0], 't1');
  assert.equal(next.at(-1), 'new');
});

test('the strip lists live threads in order, and always the one on screen', () => {
  assert.deepEqual(shownThreads(['a', 'gone', 'b'], live, 'a'), ['a', 'b']);
  // A new thread's page, and an archived thread being read.
  assert.deepEqual(shownThreads(['a', 'b'], live, null), ['a', 'b', null]);
  assert.deepEqual(shownThreads(['a'], live, 'archived'), ['a', 'archived']);
});

test('closing the thread on screen shows the next one, else the one before, else none', () => {
  assert.equal(threadAfter(['a', 'b', 'c'], 'b'), 'c');
  assert.equal(threadAfter(['a', 'b', 'c'], 'c'), 'b');
  assert.equal(threadAfter(['a', null], null), 'a');
  assert.equal(threadAfter(['a'], 'a'), null);
});

test('a stop tells a thread from any other tab', () => {
  assert.equal(threadOfStop(threadStop('a')), 'a');
  assert.equal(threadOfStop('chat'), null);
  assert.equal(threadOfStop('page:changes'), null);
});

/** Steps along the strip from thread `a`'s chat as the app does: the list is made again for each thread shown. */
function walk(
  tabs: Record<string, string[]>,
  step: 1 | -1,
  times: number,
): string[] {
  let thread = 'a';
  let front = 'chat';

  return Array.from({length: times}, () => {
    const stops = cycleStops(Object.keys(tabs), thread, tabs[thread]!, 'chat');

    const at = stops.indexOf(front);
    const next = stops[(at + step + stops.length) % stops.length]!;
    thread = threadOfStop(next) ?? thread;
    front = threadOfStop(next) ? 'chat' : next;

    return `${thread}:${front}`;
  });
}

test('stepping along the tabs goes through what each thread has open, and never gets stuck between two', () => {
  const tabs = {
    a: ['chat', 'file:a'],
    b: ['chat', 'file:b'],
    c: ['chat'],
  };

  assert.deepEqual(walk(tabs, 1, 5), [
    'a:file:a',
    'b:chat',
    'b:file:b',
    'c:chat',
    'a:chat',
  ]);

  // Backwards too: each thread is entered at its chat.
  assert.deepEqual(walk(tabs, -1, 3), ['c:chat', 'b:chat', 'a:chat']);
});

test('a pane laid out before the chat is stepped to after it, before the next thread', () => {
  assert.deepEqual(cycleStops(['a', 'b'], 'a', ['term', 'chat', 'f'], 'chat'), [
    'chat',
    'f',
    'term',
    threadStop('b'),
  ]);

  // A new thread's page among the others.
  assert.deepEqual(cycleStops(['a', null], null, ['chat'], 'chat'), [
    threadStop('a'),
    'chat',
  ]);
});

test("archived threads, bots' and Orchestrators' conversations and hidden threads get no tab", () => {
  const t = {id: 'a', projectId: 'p', archivedAt: null} as ThreadSummary;
  const bots = new Set(['bots']);
  assert.ok(getsTab(t, bots));
  assert.ok(!getsTab({...t, archivedAt: 1}, bots));
  assert.ok(!getsTab({...t, projectId: 'bots'}, bots));
  assert.ok(!getsTab({...t, orchestratorGroupId: 'g'}, bots));
  assert.ok(!getsTab({...t, privateTo: 'bot'}, bots));
  assert.ok(!getsTab({...t, reviewOf: 'b'}, bots));
});
