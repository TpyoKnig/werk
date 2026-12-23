import assert from 'node:assert/strict';
import {test} from 'node:test';

import type {Middleware} from '@n8n-werk/core';

import {createGithubWriteGate} from '../src/github-write-gate.ts';

type GateFn = NonNullable<Middleware['gate']>;
type ToolCallInfo = Parameters<GateFn>[0];
type Gate = NonNullable<Parameters<GateFn>[1]>;

const call = (policy: ToolCallInfo['policy']): ToolCallInfo => ({
  sessionId: 's1',
  callId: 'c1',
  toolName: 'create_issue',
  input: {},
  signal: new AbortController().signal,
  policy,
});

const mcp = (server: string, extra: Partial<Gate> = {}): Gate => ({
  decision: 'allow',
  action: {kind: 'mcp', server, tool: 'create_issue', input: {}},
  ...extra,
});

test('GitHub writes are asked about under every policy that would allow them', async () => {
  const {gate} = createGithubWriteGate({
    isBot: () => false,
    isGithub: server => server === 'my-code',
  });

  for (const policy of ['auto', 'yolo'] as const)
    assert.equal((await gate!(call(policy), mcp('my-code')))?.decision, 'ask');

  for (const other of [
    mcp('my-code', {readOnly: true}),
    mcp('my-code', {decision: 'deny'}),
    mcp('linear'),
  ])
    assert.equal(await gate!(call('yolo'), other), other);

  const bot = createGithubWriteGate({isBot: () => true, isGithub: () => true});
  const write = mcp('my-code');
  assert.equal(await bot.gate!(call('yolo'), write), write);
});

test('GitHub write gate passes the live connection client identity so shadowed or edited configs cannot bypass it', async () => {
  const seen: Array<{server: string; client?: string}> = [];
  const {gate} = createGithubWriteGate({
    isBot: () => false,
    isGithub: (server, client) => {
      seen.push({server, client});

      return client === 'github';
    },
  });

  const action: Gate = {
    decision: 'allow',
    action: {
      kind: 'mcp',
      server: 'shadowed-name',
      tool: 'create_issue',
      input: {},
      client: 'github',
    },
  };

  assert.equal((await gate!(call('auto'), action))?.decision, 'ask');
  assert.deepEqual(seen, [{server: 'shadowed-name', client: 'github'}]);
});
