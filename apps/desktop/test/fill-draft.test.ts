import assert from 'node:assert/strict';
import {test} from 'node:test';

import {
  fillDraft,
  keptDrafts,
  onFillDraft,
} from '../src/renderer/src/features/composer/kept-drafts.ts';

// The kept text is written to the host's view state a moment later.
const bridge = new Proxy({}, {get: () => () => Promise.resolve()});

Object.assign(globalThis, {
  window: Object.assign(new EventTarget(), {n8nWerk: bridge, n8nLoop: bridge}),
  requestAnimationFrame: () => 0,
});

test('filling a draft keeps what was typed, adds the text once and tells the box', () => {
  const told: string[] = [];
  const off = onFillDraft(key => told.push(key));

  fillDraft('new:a:local', 'Review PR 1');
  assert.deepEqual(keptDrafts.get('new:a:local'), ['Review PR 1']);

  keptDrafts.set('new:b:local', ['my notes']);
  fillDraft('new:b:local', 'Review PR 2');
  fillDraft('new:b:local', 'Review PR 2');
  assert.deepEqual(keptDrafts.get('new:b:local'), [
    'my notes',
    '\n\n',
    'Review PR 2',
  ]);

  assert.deepEqual(told, ['new:a:local', 'new:b:local', 'new:b:local']);
  off();
});
