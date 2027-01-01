import assert from 'node:assert/strict';
import {test} from 'node:test';

import {
  gitTokenUpdate,
  shownTokenHost,
} from '../src/renderer/src/features/settings/git-token-host.ts';

test('a new git token is saved with the host typed for it, never the one of the token it replaces', () => {
  const saved = 'git.example.test';

  // The saved token's host is shown, and what's typed over it.
  assert.equal(shownTokenHost(undefined, saved, false), saved);
  assert.equal(
    shownTokenHost('code.example.test', saved, false),
    'code.example.test',
  );

  // While a token is entered, in its place or as the first, the row is empty until a host is typed for it.
  assert.equal(shownTokenHost(undefined, saved, true), '');
  assert.equal(shownTokenHost(undefined, undefined, true), '');
  assert.equal(
    shownTokenHost('code.example.test', saved, true),
    'code.example.test',
  );

  // Saved as shown: with no host it's GitHub's, as the host has it.
  assert.deepEqual(gitTokenUpdate('new_token', undefined), {
    gitToken: 'new_token',
  });
  assert.deepEqual(gitTokenUpdate('new_token', 'code.example.test'), {
    gitToken: 'new_token',
    gitTokenHost: 'code.example.test',
  });

  // A removed token takes no host along.
  assert.deepEqual(gitTokenUpdate(null, 'code.example.test'), {gitToken: null});
});
