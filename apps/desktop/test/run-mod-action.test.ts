import assert from 'node:assert/strict';
import {mock, test} from 'node:test';

import type {ModUiActionInput} from '@n8n-werk/protocol/host-api/mods';

const paths: (string | undefined)[] = [];
mock.module('@/lib/host', {
  exports: {
    host: {
      async modsUiAction(input: ModUiActionInput) {
        paths.push(input.context?.workspacePath);
      },
    },
  },
});

mock.module('@/lib/notify', {
  exports: {dismissNotice: mock.fn(), notify: mock.fn(), showNotice: mock.fn()},
});

const actionsModule = '../src/renderer/src/features/mods/run-mod-action.ts';

test('a running worktree action only blocks repeat clicks on the same checkout', async () => {
  const {runModAction} = await import(actionsModule);
  const item = {modId: 'probe', modName: 'Probe', label: 'Open'};
  const open = (workspacePath: string) =>
    runModAction(item, {
      kind: 'worktree-menu',
      itemId: 'open',
      context: {workspaceId: 'demo', workspacePath},
    });

  await Promise.all([open('/one'), open('/one'), open('/two')]);
  assert.deepEqual(paths, ['/one', '/two']);

  await open('/one');
  assert.deepEqual(paths, ['/one', '/two', '/one']);
});
