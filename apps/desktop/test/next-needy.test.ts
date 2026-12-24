import assert from 'node:assert/strict';
import {describe, it} from 'node:test';

import type {ThreadSummary} from '@n8n-werk/protocol/host-api/types';

import {
  needyThreads,
  nextNeedy,
} from '../src/renderer/src/features/sidebar/next-needy';

const thread = (id: string, over: Partial<ThreadSummary> = {}) =>
  ({
    id,
    projectId: 'p',
    title: id,
    updatedAt: 0,
    status: 'idle',
    archivedAt: null,
    unread: false,
    interrupted: false,
    failed: false,
    ...over,
  }) as ThreadSummary;

const NO_BOTS = new Map<string, string>();

const order = (
  threads: ThreadSummary[],
  chimed: string | null = null,
  bots = NO_BOTS,
) => needyThreads(threads, chimed, bots).map(n => n.target.id);

describe('needyThreads', () => {
  it('goes from waiting to failed to unread, the oldest first, and skips the rest', () => {
    const threads = [
      thread('new', {unread: true, updatedAt: 9}),
      thread('old', {unread: true, updatedAt: 1}),
      thread('failed', {unread: true, failed: true, updatedAt: 5}),
      thread('cut', {interrupted: true, updatedAt: 6}),
      thread('waiting', {status: 'waiting', updatedAt: 8}),
      thread('running', {status: 'running', unread: true}),
      thread('read'),
      thread('archived', {unread: true, archivedAt: 1}),
      thread('review', {unread: true, reviewOf: 'old'}),
      thread('automation', {unread: true, automationId: 'a'}),
    ];

    assert.deepEqual(order(threads), [
      'waiting',
      'failed',
      'cut',
      'old',
      'new',
    ]);
  });

  it('puts the thread that chimed first, until it has been read', () => {
    const waiting = thread('waiting', {status: 'waiting'});
    assert.deepEqual(order([waiting, thread('a', {unread: true})], 'a'), [
      'a',
      'waiting',
    ]);

    assert.deepEqual(order([waiting, thread('a')], 'a'), ['waiting']);
  });

  it("leads from a bot's own thread to the bot's conversation, only for the chime", () => {
    const own = thread('own', {unread: true, privateTo: 'bot'});
    const threads = [own, thread('talk')];
    const bots = new Map([['bot', 'talk']]);

    assert.deepEqual(needyThreads(threads, 'own', bots), [
      {target: threads[1], source: own},
    ]);

    assert.deepEqual(order(threads, null, bots), []);
    assert.deepEqual(order(threads, 'own'), []);
  });
});

describe('nextNeedy', () => {
  const needy = needyThreads(
    [
      thread('w1', {status: 'waiting', updatedAt: 1}),
      thread('w2', {status: 'waiting', updatedAt: 2}),
      thread('u', {unread: true}),
    ],
    null,
    NO_BOTS,
  );

  const next = (visited: string[], watching: string | null) =>
    nextNeedy(needy, new Set(visited), watching)?.target.id;

  it('reaches every thread before it starts over', () => {
    assert.equal(next([], null), 'w1');
    assert.equal(next(['w1'], 'w1'), 'w2');
    assert.equal(next(['w1', 'w2'], 'w2'), 'u');
    assert.equal(next(['w1', 'w2', 'u'], 'u'), 'w1');
  });

  it('has nowhere to go when only the thread in sight needs the user', () => {
    assert.equal(nextNeedy(needy.slice(0, 1), new Set(), 'w1'), null);
  });
});
