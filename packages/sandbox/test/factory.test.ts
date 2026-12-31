import assert from 'node:assert/strict';
import {mkdtempSync, realpathSync, writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import path from 'node:path';
import {test} from 'node:test';

import {localSandboxes} from '../src/index.ts';
import {isSandboxDenied} from '../src/local-sandbox.ts';

test('an unisolated factory gives sandboxes on the requested folders, on any OS', async () => {
  const root = realpathSync(mkdtempSync(path.join(tmpdir(), 'loop-fac-')));
  writeFileSync(path.join(root, 'a.txt'), 'hi');
  const sandbox = localSandboxes('none')({
    mounts: [{name: 'p', path: root}],
    allowNetwork: false,
  });

  assert.equal(sandbox.resolve('a.txt'), path.join(root, 'a.txt'));
  assert.throws(() => sandbox.resolve('../x'), /outside the workspace/);
  assert.match(
    (sandbox as {description?: string}).description ?? '',
    /no OS isolation/,
  );
});

test("a desktop sandbox's commands keep the user's environment, without model keys", async () => {
  const root = realpathSync(mkdtempSync(path.join(tmpdir(), 'loop-fac-')));
  const vars = {
    WERK_TEST_SHELL_VAR: 'from-the-shell',
    WERK_TEST_API_KEY: 'model-key',
  };

  const before = {...process.env};
  Object.assign(process.env, vars);

  try {
    const sandbox = localSandboxes('none')({
      mounts: [{name: 'p', path: root}],
      allowNetwork: false,
    });

    // Not `env`: Windows has none, and the rest of this file runs there.
    const {output} = await sandbox.exec('node -p process.env');
    assert.match(output, /from-the-shell/);
    assert.doesNotMatch(output, /model-key/);
    const {stdout} = await sandbox.run('node', ['-p', 'process.env'], {
      cwd: root,
    });

    // A program started directly, such as git, can be told by its folder to start others: no model keys either.
    assert.match(stdout, /from-the-shell/);
    assert.doesNotMatch(stdout, /model-key/);
  } finally {
    for (const name of Object.keys(vars))
      if (before[name] === undefined) delete process.env[name];
      else process.env[name] = before[name];
  }
});

test('per-request isolation: none disables OS isolation even on an auto factory', () => {
  const root = realpathSync(mkdtempSync(path.join(tmpdir(), 'loop-fac-')));
  const sandbox = localSandboxes('auto')({
    mounts: [{name: 'p', path: root}],
    allowNetwork: 'full',
    isolation: 'none',
  });

  assert.equal(sandbox.canEscalate, false);
  assert.match(sandbox.description ?? '', /no OS isolation/);
});

test('bubblewrap factory keeps bubblewrap on auto requests and allows none', () => {
  const root = realpathSync(mkdtempSync(path.join(tmpdir(), 'loop-fac-')));
  const factory = localSandboxes('bubblewrap');

  const isolated = factory({
    mounts: [{name: 'p', path: root}],
    allowNetwork: false,
    isolation: 'auto',
  });

  assert.equal(isolated.canEscalate, true);
  assert.match(isolated.description ?? '', /Bubblewrap/);

  const unisolated = factory({
    mounts: [{name: 'p', path: root}],
    allowNetwork: false,
    isolation: 'none',
  });

  assert.equal(unisolated.canEscalate, false);
  assert.match(unisolated.description ?? '', /no OS isolation/);
});

test('isSandboxDenied detects write denials and nested-sandbox crashes', () => {
  assert.equal(
    isSandboxDenied(1, null, 'EPERM: operation not permitted'),
    true,
  );

  assert.equal(isSandboxDenied(1, null, 'sandbox_init failed'), true);
  assert.equal(isSandboxDenied(1, null, 'Bootstrap look up failed'), true);
  assert.equal(isSandboxDenied(null, 'SIGTRAP', ''), true);
  assert.equal(isSandboxDenied(null, 'SIGABRT', ''), true);
  assert.equal(isSandboxDenied(133, null, ''), true);
  assert.equal(isSandboxDenied(134, null, ''), true);
  assert.equal(isSandboxDenied(0, null, 'operation not permitted'), false);
  assert.equal(isSandboxDenied(1, null, 'ordinary test failure'), false);
});
