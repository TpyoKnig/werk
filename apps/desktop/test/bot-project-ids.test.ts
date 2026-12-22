import assert from 'node:assert/strict';
import test from 'node:test';

import type {BotsView} from '@n8n-werk/protocol/host-api/bots';

import {collectBotProjectIds} from '../src/renderer/src/features/bots/bot-project-ids';

test('collectBotProjectIds identifies bot projects from project.botId even when botsView is null', () => {
  const ids = collectBotProjectIds(null, [
    {id: 'proj-user'},
    {id: 'proj-bot-1', botId: 'bot-1'},
    {id: 'proj-bot-2', botId: 'bot-2'},
  ]);

  assert.deepEqual([...ids].sort(), ['proj-bot-1', 'proj-bot-2']);
});

test('collectBotProjectIds unions botsView and project.botId markers', () => {
  const view: BotsView = {
    bots: [
      {id: 'bot-1', projectId: 'proj-bot-1'} as never,
      {id: 'bot-legacy', projectId: 'proj-legacy'} as never,
    ],
  };

  const ids = collectBotProjectIds(view, [
    {id: 'proj-user'},
    {id: 'proj-bot-1', botId: 'bot-1'},
    {id: 'proj-orphan', botId: 'bot-deleted'},
  ]);

  assert.deepEqual([...ids].sort(), [
    'proj-bot-1',
    'proj-legacy',
    'proj-orphan',
  ]);
});

test('collectBotProjectIds returns empty set for normal user workspaces when botsView is null', () => {
  const ids = collectBotProjectIds(null, [{id: 'proj-1'}, {id: 'proj-2'}]);
  assert.equal(ids.size, 0);
});
