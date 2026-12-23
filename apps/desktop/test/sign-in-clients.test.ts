import assert from 'node:assert/strict';
import test from 'node:test';

import {
  isN8nOnlyClient,
  signInNote,
} from '../src/renderer/src/features/mcp/sign-in-clients.ts';

test('GitHub sign-in is open to everyone, Google and Slack are still n8n only', () => {
  assert.equal(isN8nOnlyClient('github'), false);
  assert.equal(isN8nOnlyClient('google'), true);
  assert.equal(isN8nOnlyClient('slack'), true);
  assert.doesNotMatch(signInNote('github', 'GitHub'), /n8n/);
});
