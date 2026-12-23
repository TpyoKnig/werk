import assert from 'node:assert/strict';
import {mkdirSync, mkdtempSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {test} from 'node:test';

import {HostError} from '@n8n-werk/protocol/host-api/errors';

import {isExpectedRpcError} from '../src/create-host.ts';
import {createHost} from '../src/index.ts';
import {testEnv} from './host-env.ts';

test('stale project focus-burst RPCs reject without reporting telemetry errors', async () => {
  const dataDir = mkdtempSync(join(tmpdir(), 'loop-stale-project-rpc-'));
  const projectDir = join(dataDir, 'project');
  mkdirSync(projectDir);

  const host = await createHost({env: testEnv(dataDir), loadCatalog: false});
  const captured: Array<{err: unknown; method?: unknown}> = [];
  const origCapture = host.context.telemetry.captureError.bind(
    host.context.telemetry,
  );

  host.context.telemetry.captureError = (err, context, opts) => {
    captured.push({err, method: context?.method});
    origCapture(err, context, opts);
  };

  try {
    const dispatcher = host.dispatcher(() => ({}) as never);

    // Create and then delete a project so the id is stale (as happens across windows or sync).
    await dispatcher.call('createProject', [
      {name: 'demo', sources: [{kind: 'folder', path: projectDir}]},
    ]);

    const workspace = (await dispatcher.call('getWorkspace', [])) as {
      projects: Array<{id: string; name: string}>;
    };

    const created = workspace.projects.find(p => p.name === 'demo');
    assert.ok(created);

    await dispatcher.call('deleteProject', [created.id]);

    const stalePlace = {projectId: created.id, worktreeId: null};
    const burst: Array<[string, unknown[]]> = [
      ['getWorktreeStatus', [created.id, 'local']],
      ['getConflicts', [stalePlace]],
      ['skills', [{projectId: created.id}]],
      ['getBranchLog', [stalePlace]],
      ['getStagedChanges', [stalePlace, []]],
      ['getUnstagedChanges', [stalePlace, []]],
    ];

    const results = await Promise.allSettled(
      burst.map(([method, args]) => dispatcher.call(method, args)),
    );

    for (const [i, res] of results.entries()) {
      assert.equal(
        res.status,
        'rejected',
        `expected ${burst[i]?.[0]} to reject for deleted project`,
      );

      assert.match(String(res.reason), /Project not found/);
    }

    assert.deepEqual(
      captured.map(c => c.method),
      [],
      `expected no telemetry reports for stale-project RPCs, got: ${captured.map(c => String(c.method)).join(', ')}`,
    );

    // Unexpected errors from RPC handlers must still be reported to telemetry.
    const unexpectedDispatcher = host.dispatcher(
      () =>
        ({
          pickFolders: () => {
            throw new Error('unexpected boom');
          },
        }) as never,
    );

    await assert.rejects(
      unexpectedDispatcher.call('pickFolders', []),
      /unexpected boom/,
    );

    assert.deepEqual(
      captured.map(c => c.method),
      ['pickFolders'],
    );

    // Expected HostErrors, canceled auth, and user-facing guardrails must not be reported.
    const expectedErrors: Error[] = [
      new HostError('Claude Code is not installed.', {
        code: 'claude-cli.not-installed',
      }),
      new HostError('Claude Code is outdated.', {
        code: 'claude-cli.outdated',
      }),
      new Error('Claude sign-in was canceled.'),
      new Error('ChatGPT sign-in was canceled.'),
      new Error('ChatGPT sign-in timed out.'),
      new Error("Enter the key again when changing a credential's endpoint."),
      new Error('The agent is still working.'),
      new Error("Folders can't be attached. Add them to the project instead."),
      new Error(
        'No OpenAI API key found. Add an OpenAI key in Settings → Models or set OPENAI_API_KEY.',
      ),
      new Error(
        'No Google API key found. Add a Google API key in Settings → Models or set GEMINI_API_KEY.',
      ),
      new Error(
        'No xAI API key found. Add an xAI key in Settings → Models or set XAI_API_KEY.',
      ),
      new Error('Another worktree operation on this project is still running.'),
    ];

    captured.length = 0;

    for (const err of expectedErrors) {
      assert.equal(isExpectedRpcError(err), true, err.message);
      const filteredDispatcher = host.dispatcher(
        () =>
          ({
            pickFolders: () => {
              throw err;
            },
          }) as never,
      );

      await assert.rejects(filteredDispatcher.call('pickFolders', []));
    }

    assert.deepEqual(captured, []);
  } finally {
    await host.dispose(100);
  }
});
