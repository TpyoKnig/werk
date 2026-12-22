import assert from 'node:assert/strict';
import {describe, it} from 'node:test';

import {visiblePanelTabs} from '../src/renderer/src/app/panel-state';

describe('visiblePanelTabs', () => {
  it('keeps git, schedule and issue tabs to where they apply', () => {
    assert.deepEqual(visiblePanelTabs(true), [
      'changes',
      'files',
      'agents',
      'ports',
      'scripts',
    ]);

    assert.deepEqual(visiblePanelTabs(false, true), [
      'files',
      'agents',
      'scripts',
      'schedules',
    ]);
  });

  it('shows Issue right after Source control, only for a linked thread', () => {
    assert.deepEqual(visiblePanelTabs(true, true, true), [
      'changes',
      'issue',
      'files',
      'agents',
      'ports',
      'scripts',
      'schedules',
    ]);

    assert.deepEqual(visiblePanelTabs(false, false, true), [
      'issue',
      'files',
      'agents',
      'scripts',
    ]);
  });

  it('shows project pull requests only when asked to', () => {
    assert.ok(!visiblePanelTabs(true, true, true).includes('pulls'));
    assert.ok(visiblePanelTabs(true, true, true, [], true).includes('pulls'));
  });

  it('gives the same list for the same tabs', () => {
    assert.equal(visiblePanelTabs(true, true), visiblePanelTabs(true, true));
  });
});
