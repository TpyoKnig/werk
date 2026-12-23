import assert from 'node:assert/strict';
import {test} from 'node:test';

import type {ModThreadBadgeContribution} from '@n8n-werk/protocol/host-api/mods';

import {
  modErrorText,
  splitBadges,
} from '../src/renderer/src/features/mods/mod-display.ts';

const badge = (
  id: string,
  tone: ModThreadBadgeContribution['tone'],
): ModThreadBadgeContribution => ({
  id,
  modId: 'deploys',
  threadId: 't1',
  label: id,
  tone,
});

test('keeps the most urgent badges when there is no room for all', () => {
  const good = badge('good', 'good');
  const bad = badge('bad', 'bad');

  assert.deepEqual(splitBadges([good, bad], 1), {shown: [bad], hidden: [good]});
  assert.deepEqual(splitBadges([good, bad], 2), {
    shown: [good, bad],
    hidden: [],
  });
});

test('says which mod an error is from, once', () => {
  assert.equal(
    modErrorText('Deploys', 'Deploy', 'Offline'),
    'Deploys: Offline',
  );

  assert.equal(
    modErrorText('Deploys', 'Deploy', "Deploys didn't answer"),
    "Deploys didn't answer",
  );

  assert.equal(
    modErrorText('Deploys', 'Deploy', ''),
    'Deploys: "Deploy" didn\'t work',
  );
});
