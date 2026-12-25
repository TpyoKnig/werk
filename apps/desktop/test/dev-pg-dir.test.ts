import assert from 'node:assert/strict';
import {join, resolve} from 'node:path';
import {test} from 'node:test';

import {devPgDir} from '../scripts/dev-pg-dir.mjs';

test('the dev database follows --user-data-dir', () => {
  const argv = ['node', 'dev.mjs', '--', '--user-data-dir=some/data'];

  assert.equal(devPgDir(argv), join(resolve('some/data'), 'embedded-pg'));
  assert.match(devPgDir(['node', 'dev.mjs']), /n8n (Werk|Loop) Dev/);
});
