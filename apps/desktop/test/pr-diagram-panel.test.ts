import assert from 'node:assert/strict';
import test from 'node:test';

import {
  NO_PANEL,
  type PanelEvent,
  panelReducer,
  panelSide,
  type PanelState,
  shownPanel,
} from '../src/renderer/src/features/pr-review/diagram/panel-state';

const run = (events: PanelEvent[], from: PanelState = NO_PANEL) =>
  events.reduce(panelReducer, from);

test('hovering a component previews its notes, and leaving hides them', () => {
  const hovered = run([{type: 'preview', id: 'a'}]);
  assert.equal(shownPanel(hovered), 'a');
  assert.equal(hovered.pinned, null);

  assert.equal(shownPanel(run([{type: 'preview', id: null}], hovered)), null);
});

test('moving from one component to another previews the second', () => {
  const s = run([
    {type: 'preview', id: 'a'},
    {type: 'preview', id: 'b'},
  ]);

  assert.equal(shownPanel(s), 'b');
});

test('a click pins the panel, which stays when the pointer leaves', () => {
  const s = run([
    {type: 'preview', id: 'a'},
    {type: 'pin', id: 'a'},
    {type: 'preview', id: null},
  ]);

  assert.deepEqual(s, {pinned: 'a', preview: null});
  assert.equal(shownPanel(s), 'a');
});

test('Enter pins without a hover first', () => {
  assert.equal(shownPanel(run([{type: 'pin', id: 'a'}])), 'a');
});

test('while one is pinned, hovering another does not replace it', () => {
  const s = run([
    {type: 'pin', id: 'a'},
    {type: 'preview', id: 'b'},
  ]);

  assert.equal(shownPanel(s), 'a');
  // Nothing hovered meanwhile shows once it's unpinned.
  assert.equal(shownPanel(run([{type: 'unpin'}], s)), null);
});

test('clicking another component pins that one instead', () => {
  const s = run([
    {type: 'pin', id: 'a'},
    {type: 'pin', id: 'b'},
  ]);

  assert.equal(shownPanel(s), 'b');
});

test('unpin (canvas click, Esc or close) hides a pinned panel and a preview alike', () => {
  assert.deepEqual(run([{type: 'pin', id: 'a'}, {type: 'unpin'}]), NO_PANEL);
  assert.deepEqual(
    run([{type: 'preview', id: 'a'}, {type: 'unpin'}]),
    NO_PANEL,
  );
});

test('an event that changes nothing keeps the same state', () => {
  const pinned = run([{type: 'pin', id: 'a'}]);
  assert.equal(panelReducer(pinned, {type: 'pin', id: 'a'}), pinned);
  assert.equal(panelReducer(pinned, {type: 'preview', id: 'b'}), pinned);
  assert.equal(panelReducer(NO_PANEL, {type: 'unpin'}), NO_PANEL);
  assert.equal(panelReducer(NO_PANEL, {type: 'preview', id: null}), NO_PANEL);
});

test('the panel opens on the right unless that covers its component more than the left would', () => {
  // Clear of the right-hand panel.
  assert.equal(panelSide({x: 100, w: 150}, 1000, 300), 'right');
  // Under the right-hand panel.
  assert.equal(panelSide({x: 800, w: 150}, 1000, 300), 'left');
  // Partly under it, and clear of the left: the left.
  assert.equal(panelSide({x: 650, w: 100}, 1000, 300), 'left');
  // In a narrow canvas covered either way, whichever covers less.
  assert.equal(panelSide({x: 100, w: 300}, 500, 300), 'right');
  assert.equal(panelSide({x: 150, w: 300}, 500, 300), 'left');
});
