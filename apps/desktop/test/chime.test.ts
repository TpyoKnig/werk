import assert from 'node:assert/strict';
import {it} from 'node:test';

import {playChime} from '../src/renderer/src/lib/chime';

it('says whether it played, so a chime too soon after another names no thread', () => {
  assert.equal(playChime('error'), true);
  assert.equal(playChime('thread'), false);
});
