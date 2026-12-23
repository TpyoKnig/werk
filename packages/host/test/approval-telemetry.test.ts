import assert from 'node:assert/strict';
import {mkdtempSync, rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {test} from 'node:test';

import type {CoreEvent} from '@n8n-werk/protocol';
import {
  createTelemetryClient,
  type TelemetryAdapter,
} from '@n8n-werk/telemetry';

import {createHost} from '../src/index.ts';
import {testEnv} from './host-env.ts';

test('a stopped turn or a timed-out script with an open card is no tool failure, but a script that threw after its card was withdrawn is', async () => {
  const failed: Record<string, unknown>[] = [];
  const adapter: TelemetryAdapter = {
    name: 'recorder',
    capture(event, properties) {
      if (event === 'tool_failed') failed.push(properties);
    },
    identify() {},
    reset() {},
    captureException() {},
    setSuperProperties() {},
    setEnabled() {},
    async flush() {},
    async shutdown() {},
  };

  const base = mkdtempSync(join(tmpdir(), 'loop-approval-telemetry-'));
  const host = await createHost({
    env: {
      ...testEnv(join(base, 'data')),
      telemetry: createTelemetryClient({adapter, enabled: true}),
    },
    loadCatalog: false,
  });

  const deps = (
    host.context.threads as unknown as {
      deps: {onThreadEvent(threadId: string, event: CoreEvent): void};
    }
  ).deps;

  // Core's events for a run_script whose sh() asked for approval: a stopped turn, or a script that ended first.
  const replay = (
    callId: string,
    cancelled: boolean,
    ok: boolean,
    summary: string,
  ) => {
    const events = [
      {type: 'turn.started', text: 'Push it'},
      {type: 'tool.started', callId, tool: 'run_script', input: {}},
      {
        type: 'approval.request',
        requestId: `r-${callId}`,
        callId,
        action: {kind: 'shell', command: 'git push'},
      },
      {
        type: 'approval.resolved',
        requestId: `r-${callId}`,
        approved: false,
        ...(cancelled && {cancelled: true}),
      },
      {type: 'tool.finished', callId, ok, summary},
    ];

    for (const event of events) deps.onThreadEvent('t1', event as CoreEvent);
  };

  try {
    replay('c1', false, false, 'run_script failed (push): run_script aborted');
    assert.equal(failed.length, 0, 'stopping the turn is no tool failure');

    // A timed-out run_script finishes ok, with what it printed so far.
    replay('c2', true, true, 'push (timed out after 1000ms)');
    assert.equal(failed.length, 0, 'a timed-out script is no tool failure');

    replay('c3', true, false, 'run_script failed (push): boom');
    assert.equal(
      failed.length,
      1,
      'a script that threw after its card was withdrawn is a tool failure',
    );
    assert.equal(failed[0]?.tool_name, 'run_script');
  } finally {
    await host.dispose(100);
    rmSync(base, {recursive: true, force: true});
  }
});
