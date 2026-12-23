import assert from 'node:assert/strict';
import {test} from 'node:test';

import {restartProgress} from '../src/renderer/src/lib/restart-copy.ts';

const agent = (title: string, waiting = false) => ({
  threadId: title,
  title,
  waiting,
});

test('says which thread holds the restart up', () => {
  const p = restartProgress({
    work: {agents: [agent('A'), agent('B', true)], commands: 0, queued: 0},
  });

  assert.equal(p.title, 'Restarting when 2 agents finish');
  assert.equal(p.detail, '“B” needs your answer first.');
  assert.equal(
    restartProgress({work: null, at: 1}).title,
    'Restarting in a few seconds',
  );
});

test('says that restarting now loses queued messages', () => {
  const p = restartProgress({
    work: {agents: [agent('A')], commands: 0, queued: 2},
  });

  assert.equal(p.title, 'Restarting when the agent finishes');
  assert.equal(p.detail, 'Restarting now loses 2 queued messages.');
});
