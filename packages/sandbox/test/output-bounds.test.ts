import assert from 'node:assert/strict';
import {execFileSync} from 'node:child_process';
import {mkdtempSync, rmSync} from 'node:fs';
import {createServer} from 'node:http';
import type {AddressInfo} from 'node:net';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {test} from 'node:test';

import {CloudSandbox, localBoxes, remoteCloudProvider} from '../src/index.ts';

const print = `head -c 3000000 /dev/zero | tr '\\0' a; head -c 3000000 /dev/zero | tr '\\0' b >&2`;

test('a stand-in machine does not hold the whole of a streamed output', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'loop-output-'));
  const boxes = localBoxes(dir);

  try {
    const id = await boxes.create({labels: {}});
    let streamed = 0;
    const capped = await boxes.exec(id, print, {
      maxOutputBytes: 1000,
      onChunk: c => (streamed += c.length),
    });

    assert.equal(streamed, 6_000_000);
    assert.equal(capped.stdout, 'a'.repeat(1000));
    assert.equal(capped.stderr, 'b'.repeat(1000));

    // Streamed without a limit, the result keeps 256 KiB; asked for in one piece, as git does, it is all there.
    const unlimited = await boxes.exec(id, print, {onChunk: () => {}});
    assert.equal(unlimited.stdout.length, 256 * 1024);
    assert.equal((await boxes.exec(id, print)).stdout.length, 3_000_000);
  } finally {
    rmSync(dir, {recursive: true, force: true});
  }
});

test('a cloud sandbox says so when it cuts an output nothing was streaming', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'loop-output-'));
  const origin = mkdtempSync(join(tmpdir(), 'loop-output-origin-'));
  const git = (...args: string[]) =>
    execFileSync(
      'git',
      ['-c', 'user.email=t@t', '-c', 'user.name=t', ...args],
      {
        cwd: origin,
      },
    );

  git('init', '-q', '-b', 'main');
  git('commit', '-q', '--allow-empty', '-m', 'init');

  try {
    const sandbox = new CloudSandbox({
      provider: localBoxes(dir),
      repos: [{name: 'app', origin: async () => ({url: origin})}],
      branch: 'loop/t1',
    });

    const result = await sandbox.exec(`echo first; ${print}`);

    assert.equal(result.truncated, true);
    assert.match(result.output, /^first\n/);
  } finally {
    rmSync(dir, {recursive: true, force: true});
    rmSync(origin, {recursive: true, force: true});
  }
});

test('a stream stopped part way answers with no more than a result would', async () => {
  const server = createServer((req, res) => {
    req.resume();
    res.writeHead(200, {'content-type': 'application/x-ndjson'});
    // Never ends: the command is still running when the caller stops it.
    for (let i = 0; i < 3; i++)
      res.write(`${JSON.stringify({type: 'chunk', data: 'a'.repeat(1000)})}\n`);
  });

  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  const {port} = server.address() as AddressInfo;
  const provider = remoteCloudProvider({
    serverUrl: `http://127.0.0.1:${port}`,
    token: 'test-token',
  });

  try {
    const ac = new AbortController();
    let seen = 0;
    const stopped = await provider.exec('box', 'yes', {
      maxOutputBytes: 100,
      signal: ac.signal,
      onChunk: c => {
        seen += c.length;
        if (seen === 3000) ac.abort();
      },
    });

    assert.equal(stopped.exitCode, 137);
    assert.equal(stopped.stdout, 'a'.repeat(100));
  } finally {
    server.close();
    server.closeAllConnections();
  }
});
