import assert from 'node:assert/strict';
import {test} from 'node:test';

import {modCommandProblem} from '../src/renderer/src/features/mods/mod-command-problem.ts';

test("a key for a mod's command that can't run says why", () => {
  const commands = [
    {id: 'refresh', modId: 'rig', modName: 'Rig', title: 'Refresh'},
    {id: 'stop', modId: 'rig', modName: 'Rig', title: 'Stop'},
  ];

  assert.equal(modCommandProblem(commands, 'rig', 'refresh', true), null);
  assert.match(
    modCommandProblem(commands, 'rig', 'refersh', true) ?? '',
    /no command "refersh"; it has refresh, stop$/,
  );

  assert.match(
    modCommandProblem(commands, 'other', 'x', true) ?? '',
    /"other" isn't running/,
  );

  assert.match(
    modCommandProblem([], 'rig', 'refresh', false) ?? '',
    /turned off/,
  );
});
