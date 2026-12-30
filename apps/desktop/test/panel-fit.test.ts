import assert from 'node:assert/strict';
import {describe, it} from 'node:test';

import {
  fitMinPanelWidth,
  fitPanelDock,
  fitPanelWidth,
} from '../src/renderer/src/app/panel-state.ts';
import {
  PAGE_MIN_WIDTH,
  SIDEBAR_MIN_WIDTH,
} from '../src/renderer/src/features/sidebar/use-sidebar-width.ts';

// The rail and the sidebar at its narrowest.
const LEFT = 56 + SIDEBAR_MIN_WIDTH;

describe('fitPanelDock', () => {
  it('keeps the panel on the right when the window has room', () => {
    assert.equal(fitPanelDock('right', 1180, LEFT), 'right');
  });

  it('draws it across the bottom on a tablet or an unfolded phone', () => {
    assert.equal(fitPanelDock('right', 820, LEFT), 'bottom');
    assert.equal(fitPanelDock('right', 784, LEFT), 'bottom');
  });

  it('goes back to the right when hiding the sidebar makes room', () => {
    assert.equal(fitPanelDock('right', 820, 56), 'right');
  });

  it('keeps a left panel on the left when there is room, and moves it down when there is not', () => {
    assert.equal(fitPanelDock('left', 1180, LEFT), 'left');
    assert.equal(fitPanelDock('left', 820, LEFT), 'bottom');
  });

  it('leaves a panel the user put at the bottom there', () => {
    assert.equal(fitPanelDock('bottom', 1600, LEFT), 'bottom');
  });
});

describe('fitPanelWidth', () => {
  it('keeps the stored width when there is room', () => {
    assert.equal(fitPanelWidth(400, 1600, LEFT), 400);
  });

  it('narrows the panel so the page keeps its minimum width', () => {
    assert.equal(fitPanelWidth(640, 1000, LEFT), 1000 - LEFT - PAGE_MIN_WIDTH);
  });

  it('never goes below the panel minimum', () => {
    assert.equal(fitPanelWidth(640, 600, LEFT), SIDEBAR_MIN_WIDTH);
  });
});

describe('fitMinPanelWidth', () => {
  it('raises a narrow panel to its inspector minimum when there is room', () => {
    assert.equal(fitMinPanelWidth(250, 340, 1440, LEFT), 340);
  });

  it('caps the floor so the page keeps its minimum width', () => {
    const narrow = LEFT + PAGE_MIN_WIDTH + 280;
    assert.equal(fitMinPanelWidth(250, 340, narrow, LEFT), 280);
  });

  it('keeps a wider user-chosen panel width', () => {
    assert.equal(fitMinPanelWidth(420, 340, 1440, LEFT), 420);
  });
});
