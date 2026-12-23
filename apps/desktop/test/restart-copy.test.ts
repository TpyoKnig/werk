import assert from 'node:assert/strict';
import {test} from 'node:test';

import {
  restartOffer,
  restartProgress,
} from '../src/renderer/src/lib/restart-copy.ts';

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

test('offers to wait only while there is something to wait for', () => {
  const one = restartOffer({agents: [agent('A')], commands: 0, queued: 0});
  assert.equal(one.canWait, true);
  assert.equal(one.summary, '1 agent is still working.');
  assert.equal(one.nowDetail, 'The agent continues after the update.');
  const two = restartOffer({
    agents: [agent('A'), agent('B')],
    commands: 0,
    queued: 1,
  });

  assert.equal(two.summary, '2 agents are still working.');
  assert.match(two.nowDetail, /Loses 1 queued message\./);

  // Background commands may never end, so there's no waiting for them.
  for (const work of [null, {agents: [], commands: 2, queued: 0}])
    assert.deepEqual(restartOffer(work), {
      summary: 'Restart to install the update.',
      nowDetail: '',
      canWait: false,
    });
});
