import assert from 'node:assert/strict';
import {it} from 'node:test';

import {encodeHostError} from '@n8n-werk/protocol/host-api/errors';

import {claudeCliIssue} from '../src/renderer/src/features/onboarding/claude-cli-problem';
import {ipcError, ipcErrorMessage} from '../src/renderer/src/lib/ipc-error';

it('reads the Claude Code problem from an Electron-wrapped host error', () => {
  const wrapped = new Error(
    `Error invoking remote method 'credential:sign-in-subscription': Error: ${encodeHostError(
      'Claude sign-in failed. Try again.',
      {code: 'claude-cli.login-failed', detail: 'exit 1'},
    )}`,
  );

  assert.equal(ipcErrorMessage(wrapped), 'Claude sign-in failed. Try again.');
  const {message, info} = ipcError(wrapped);
  assert.equal(message, 'Claude sign-in failed. Try again.');
  assert.deepEqual(claudeCliIssue(info, true), {
    problem: 'login-failed',
    detail: 'exit 1',
  });
  // A web client's sign-in runs on its server, where the card's terminal steps don't apply.
  assert.equal(claudeCliIssue(info, false), null);
});

it('leaves plain errors and unknown codes to the plain alert', () => {
  assert.equal(
    claudeCliIssue(ipcError(new Error('No models.')).info, true),
    null,
  );
  assert.equal(claudeCliIssue({code: 'claude-cli.brand-new'}, true), null);
  assert.equal(claudeCliIssue({code: 'other'}, true), null);
});
