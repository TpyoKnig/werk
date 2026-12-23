import assert from 'node:assert/strict';
import test from 'node:test';

import type {MemoryEntry, MemoryScope, MemoryStore} from '@n8n-werk/protocol';
import type {ModelMessage} from 'ai';

import {memoryTools} from '../../src/control/capabilities/app/memory-tool.ts';
import {historyTool} from '../../src/control/capabilities/history-tool.ts';

const repo: MemoryScope = {kind: 'repo', remote: 'github.com/acme/api'};

function fakeStore(entries: MemoryEntry[]): MemoryStore {
  return {
    async find({scopes, text}) {
      const keys = new Set(scopes.map(s => JSON.stringify(s)));
      const q = (text ?? '').toLowerCase();

      return entries.filter(
        e =>
          keys.has(JSON.stringify(e.scope)) &&
          (!q || e.text.toLowerCase().includes(q)),
      );
    },
    async get(id) {
      return entries.find(e => e.id === id);
    },
    async scopes() {
      return [];
    },
    async reads() {
      return {};
    },
    async noteReads() {},
    async propose() {
      throw new Error('unused');
    },
    async proposals() {
      return [];
    },
    async proposal() {
      return undefined;
    },
    async approve() {
      return null;
    },
    async reject() {},
    async apply() {
      return null;
    },
    async history() {
      return [];
    },
    async changes() {
      return [];
    },
    async revert() {
      return null;
    },
    async undo() {
      return null;
    },
    watch() {
      return () => {};
    },
  };
}

test('memory(action: "search") queries both explicit memories and past thread transcripts in one call', async () => {
  const entry: MemoryEntry = {
    id: 'm_1',
    scope: repo,
    topic: 'deploy',
    text: 'Production webhook-ingestor runs in europe-west4',
    source: 'thread:t0',
    origin: 'agent',
    confidence: 'observed',
    status: 'active',
    createdAt: Date.UTC(2026, 10, 1),
    updatedAt: Date.UTC(2026, 10, 1),
    version: 1,
  };

  let receivedQuery: unknown;
  const provider = await memoryTools({
    store: fakeStore([entry]),
    threadId: 't_current',
    project: repo,
    searchThreads: async q => {
      receivedQuery = q;

      return [
        {
          threadId: 't_past_42',
          title: 'Fix webhook-ingestor egress',
          project: 'acme/api',
          updatedAt: '2026-11-18',
          snippet: 'Configured <<webhook-ingestor>> VPC connector 10.8.0.0/28',
        },
      ];
    },
  });

  const memTool = provider.tools.memory!;
  const res = await memTool.run(
    {
      action: 'search',
      query: 'webhook-ingestor',
      project: 'acme/api',
      since: '2026-11-01',
      until: '2026-11-30',
    },
    {} as never,
  );

  assert.equal(res.ok, true);
  assert.match(res.output, /Production webhook-ingestor runs in europe-west4/);
  assert.match(res.output, /Past threads/);
  assert.match(res.output, /thread_id: t_past_42/);
  assert.match(res.output, /10\.8\.0\.0\/28/);
  assert.deepEqual(receivedQuery, {
    query: 'webhook-ingestor',
    project: 'acme/api',
    since: '2026-11-01',
    until: '2026-11-30',
    limit: 12,
  });
});

test('read_history supports thread_id to list turns, read a turn, or regex-search another thread', async () => {
  const current: ModelMessage[] = [
    {role: 'user', content: 'Current thread turn 1'},
    {role: 'assistant', content: 'Current reply'},
  ];

  const archived: ModelMessage[] = [
    {role: 'user', content: 'Set up VPC connector for webhook-ingestor'},
    {
      role: 'assistant',
      content: 'Created connector vpc-eu-w4-ingestor on 10.8.0.0/28.',
    },
    {role: 'user', content: 'Verify firewall rules'},
    {role: 'assistant', content: 'Firewall rules verified.'},
  ];

  const tool = historyTool(
    () => current,
    async id => (id === 't_past_42' ? archived : null),
  );

  // Listing turns of another thread when no selector is passed
  const listed = await tool.run({thread_id: 't_past_42'}, {} as never);
  assert.equal(listed.ok, true);
  assert.match(listed.output, /Thread t_past_42 \(2 turns/);
  assert.match(listed.output, /turn 1: Set up VPC connector/);
  assert.match(listed.output, /turn 2: Verify firewall rules/);

  // Reading a specific turn of another thread
  const turn1 = await tool.run({thread_id: 't_past_42', turn: 1}, {} as never);
  assert.equal(turn1.ok, true);
  assert.match(turn1.output, /vpc-eu-w4-ingestor/);

  // Regex search within another thread
  const searched = await tool.run(
    {thread_id: 't_past_42', search: '10\\.8\\.0\\.0/28'},
    {} as never,
  );

  assert.equal(searched.ok, true);
  assert.match(searched.output, /turn 1:.*10\.8\.0\.0\/28/);

  // Unknown thread returns a clean failure
  const missing = await tool.run(
    {thread_id: 't_missing', turn: 1},
    {} as never,
  );

  assert.equal(missing.ok, false);
  assert.match(missing.output, /not found/i);

  // Current thread behavior remains unchanged
  const curTurn = await tool.run({turn: 1}, {} as never);
  assert.equal(curTurn.ok, true);
  assert.match(curTurn.output, /Current thread turn 1/);
});
