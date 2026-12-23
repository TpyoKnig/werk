import assert from 'node:assert/strict';
import {test} from 'node:test';

import {
  restartProgress,
  restartWarning,
} from '../src/renderer/src/lib/restart-copy.ts';

const agent = (title: string, waiting = false) => ({
  threadId: title,
  title,
  waiting,
});

test('warns about agents, and offers to wait for them', () => {
  const one = restartWarning({agents: [agent('A')], commands: 0, queued: 0});
  assert.equal(one.title, '1 agent is still working');
  assert.equal(one.canWait, true);
  const two = restartWarning({
    agents: [agent('A'), agent('B')],
    commands: 1,
    queued: 1,
  });

  assert.equal(two.title, '2 agents are still working');
  assert.match(two.lines.join(' '), /1 queued message will be lost/);
  assert.match(
    two.lines.join(' '),
    /1 background command will stop either way/,
  );
});

test('never offers to wait for commands, which may not end, or for what it can’t see', () => {
  const commands = restartWarning({agents: [], commands: 2, queued: 0});
  assert.equal(commands.title, '2 commands are still running');
  assert.equal(commands.canWait, false);
  assert.equal(restartWarning(null).canWait, false);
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
