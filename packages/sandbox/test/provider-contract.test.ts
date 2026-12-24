import assert from 'node:assert/strict';
import {mkdtempSync, rmSync} from 'node:fs';
import {createServer, type ServerResponse} from 'node:http';
import type {AddressInfo} from 'node:net';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {describe, it} from 'node:test';

import {
  type BoxExecOptions,
  CLOUD_PROVIDER_EXEC_STREAM_PATH,
  CLOUD_PROVIDER_PTY_KILL_PATH,
  CLOUD_PROVIDER_PTY_OPEN_PATH,
  CLOUD_PROVIDER_PTY_RESIZE_PATH,
  CLOUD_PROVIDER_PTY_WRITE_PATH,
  CLOUD_PROVIDER_RPC_PATH,
  type CloudProvider,
  CloudSandbox,
  dispatchCloudProviderRpc,
  localBoxes,
  remoteCloudProvider,
  RemotePtyRegistry,
  serializeCloudProviderError,
} from '../src/index.ts';

/**
 * Reusable contract test suite for any `CloudProvider` implementation.
 * Ensures file I/O, directory listing, stat, streaming exec, abort signals,
 * and interactive PTY (when advertised) behave identically across providers.
 */
export function runCloudProviderContract(
  label: string,
  factory: () => Promise<{
    provider: CloudProvider;
    cleanup: () => Promise<void>;
  }>,
): void {
  describe(`CloudProvider contract (${label})`, () => {
    it('runs a command given no options', async () => {
      const {provider, cleanup} = await factory();

      try {
        const id = await provider.create({labels: {suite: 'contract'}});
        const result = await provider.exec(id, 'echo bare');
        assert.equal(result.stdout.trim(), 'bare');
      } finally {
        await cleanup();
      }
    });

    it('supports lifecycle create, file I/O, stat, list, stop, start, and delete', async () => {
      const {provider, cleanup} = await factory();

      try {
        const id = await provider.create({labels: {suite: 'contract'}});
        assert.ok(id, 'create returns non-empty box id');

        const file = `${provider.workdir}/contract/hello.txt`;
        await provider.writeFile(id, file, 'hello contract\n');
        assert.equal(await provider.readFile(id, file), 'hello contract\n');

        const bytes = await provider.readBytes(id, file);
        assert.equal(Buffer.from(bytes).toString('utf8'), 'hello contract\n');

        const info = await provider.stat(id, file);
        assert.ok(info);
        assert.equal(info.size, Buffer.byteLength('hello contract\n'));
        assert.equal(typeof info.mtimeMs, 'number');

        const entries = await provider.list(id, `${provider.workdir}/contract`);
        assert.ok(entries.some(e => e.name === 'hello.txt'));

        assert.equal(
          await provider.stat(id, `${provider.workdir}/contract/missing.txt`),
          undefined,
        );

        await assert.rejects(
          provider.readFile(id, `${provider.workdir}/contract/missing.txt`),
          (err: {code?: string}) => err.code === 'ENOENT',
        );

        await provider.stop(id);
        await provider.start(id);
        assert.equal(await provider.readFile(id, file), 'hello contract\n');

        await provider.delete(id);
      } finally {
        await cleanup();
      }
    });

    it('supports streaming exec, non-zero exit codes, and AbortSignal cancellation', async () => {
      const {provider, cleanup} = await factory();

      try {
        const id = await provider.create({labels: {suite: 'contract-exec'}});
        const chunks: string[] = [];

        const ok = await provider.exec(
          id,
          'printf "alpha\\n"; printf "beta\\n"',
          {
            cwd: provider.workdir,
            onChunk: c => chunks.push(c),
          },
        );

        assert.equal(ok.exitCode, 0);
        assert.match(ok.stdout, /alpha/);
        assert.match(ok.stdout, /beta/);

        if (provider.longRunning) {
          assert.ok(chunks.join('').includes('alpha'));
          assert.ok(chunks.join('').includes('beta'));
        }

        const fail = await provider.exec(id, 'exit 7', {
          cwd: provider.workdir,
        });

        assert.equal(fail.exitCode, 7);

        if (provider.longRunning) {
          const ac = new AbortController();
          const started = Date.now();
          setTimeout(() => ac.abort(), 150);

          const aborted = await provider.exec(id, 'sleep 10', {
            cwd: provider.workdir,
            timeoutMs: 0,
            signal: ac.signal,
          });

          assert.ok(Date.now() - started < 5_000, 'aborted quickly');
          assert.notEqual(aborted.exitCode, 0);
        }

        await provider.delete(id);
      } finally {
        await cleanup();
      }
    });

    it('supports interactive PTY read, write, resize, and exit when openPty is present', async () => {
      const {provider, cleanup} = await factory();

      try {
        if (!provider.openPty) return;

        const id = await provider.create({labels: {suite: 'contract-pty'}});
        let output = '';

        const exitCode = await new Promise<number>((resolve, reject) => {
          void provider.openPty!(id, {
            cwd: provider.workdir,
            cols: 80,
            rows: 24,
            env: {CONTRACT_PING: 'pong'},
            onData: d => {
              output += d;
            },
            onExit: resolve,
          })
            .then(pty => {
              pty.resize(100, 30);
              pty.write('echo "PING=$CONTRACT_PING"; exit 0\n');
            })
            .catch(reject);
        });

        assert.equal(exitCode, 0);
        assert.match(output, /PING=pong/);

        await provider.delete(id);
      } finally {
        await cleanup();
      }
    });
  });
}

runCloudProviderContract('local-boxes', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'loop-provider-contract-'));

  return {
    provider: localBoxes(dir),
    cleanup: async () => {
      rmSync(dir, {recursive: true, force: true});
    },
  };
});

runCloudProviderContract('remoteCloudProvider -> local-boxes', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'loop-remote-contract-'));
  const backend = localBoxes(dir);
  const ptys = new RemotePtyRegistry();
  const accountId = '0123456789abcdef';

  const readBody = (req: import('node:http').IncomingMessage) =>
    new Promise<string>((resolve, reject) => {
      let data = '';
      req.setEncoding('utf8');
      req.on('data', chunk => {
        data += chunk;
      });

      req.on('end', () => resolve(data));
      req.on('error', reject);
    });

  const server = createServer(async (req, res) => {
    const url = req.url ?? '/';
    const raw = await readBody(req);
    const body = raw ? JSON.parse(raw) : {};

    if (url === CLOUD_PROVIDER_RPC_PATH) {
      try {
        const value = await dispatchCloudProviderRpc(
          backend,
          body.op,
          body.args,
        );

        res.writeHead(200, {'content-type': 'application/json'});
        res.end(JSON.stringify({ok: true, value: value ?? null}));
      } catch (err) {
        res.writeHead(200, {'content-type': 'application/json'});
        res.end(JSON.stringify(serializeCloudProviderError(err)));
      }

      return;
    }

    if (url === CLOUD_PROVIDER_EXEC_STREAM_PATH) {
      res.writeHead(200, {'content-type': 'application/x-ndjson'});
      const ac = new AbortController();
      res.on('close', () => {
        if (!res.writableEnded) ac.abort();
      });

      const writeFrame = (frame: unknown) => {
        if (!res.writableEnded) res.write(`${JSON.stringify(frame)}\n`);
      };

      try {
        const value = await backend.exec(body.id, body.command, {
          ...(body.opts as BoxExecOptions | undefined),
          signal: ac.signal,
          onChunk: data => writeFrame({type: 'chunk', data}),
        });

        writeFrame({type: 'result', value});
      } catch (err) {
        if (!ac.signal.aborted) {
          writeFrame({type: 'error', ...serializeCloudProviderError(err)});
        }
      } finally {
        if (!res.writableEnded) res.end();
      }

      return;
    }

    if (url === CLOUD_PROVIDER_PTY_OPEN_PATH) {
      res.writeHead(200, {'content-type': 'application/x-ndjson'});

      const writeFrame = (frame: unknown) => {
        if (!res.writableEnded) res.write(`${JSON.stringify(frame)}\n`);
      };

      let ptyId: string | undefined;
      let closed = false;
      res.on('close', () => {
        closed = true;
        if (ptyId) ptys.kill(accountId, ptyId);
      });

      try {
        const opened = await ptys.open(accountId, backend, body.id, {
          cwd: body.cwd,
          cols: body.cols,
          rows: body.rows,
          ...(body.env && {env: body.env}),
          onData: data => writeFrame({type: 'data', data}),
          onExit: exitCode => {
            writeFrame({type: 'exit', exitCode});
            if (!res.writableEnded) res.end();
          },
        });

        ptyId = opened.ptyId;

        if (closed) {
          ptys.kill(accountId, ptyId);
          if (!res.writableEnded) res.end();
        } else {
          writeFrame({type: 'opened', ptyId});
        }
      } catch (err) {
        writeFrame({type: 'error', ...serializeCloudProviderError(err)});
        if (!res.writableEnded) res.end();
      }

      return;
    }

    if (url === CLOUD_PROVIDER_PTY_WRITE_PATH) {
      ptys.write(accountId, body.ptyId, body.data);
      res.writeHead(200, {'content-type': 'application/json'});
      res.end(JSON.stringify({ok: true}));

      return;
    }

    if (url === CLOUD_PROVIDER_PTY_RESIZE_PATH) {
      ptys.resize(accountId, body.ptyId, body.cols, body.rows);
      res.writeHead(200, {'content-type': 'application/json'});
      res.end(JSON.stringify({ok: true}));

      return;
    }

    if (url === CLOUD_PROVIDER_PTY_KILL_PATH) {
      ptys.kill(accountId, body.ptyId);
      res.writeHead(200, {'content-type': 'application/json'});
      res.end(JSON.stringify({ok: true}));

      return;
    }

    res.writeHead(404);
    res.end();
  });

  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  const {port} = server.address() as AddressInfo;

  return {
    provider: remoteCloudProvider({
      serverUrl: `http://127.0.0.1:${port}`,
      token: 'test-token',
      workdir: backend.workdir,
    }),
    cleanup: async () => {
      ptys.closeAll();
      await new Promise<void>(resolve => server.close(() => resolve()));
      rmSync(dir, {recursive: true, force: true});
    },
  };
});

describe('remoteCloudProvider hardening: keepalive pings, unexpected EOF, and PTY caps', () => {
  const part = `${JSON.stringify({type: 'chunk', data: 'part'})}\n`;

  const lost = /connection to the sandbox was lost/;

  for (const [how, cut, said, onChunk = () => {}] of [
    ['its stream ends without a result', res => res.end(part), lost],
    ['its last line is cut off', res => res.end(`${part}{"type":"res`), lost],
    [
      'the connection is reset mid-stream',
      res => res.write(part, () => res.socket?.resetAndDestroy()),
      lost,
    ],
    [
      'reading its output fails, which is not a lost connection',
      res => res.end(part),
      /no room for output/,
      () => {
        throw new Error('no room for output');
      },
    ],
  ] as [string, (res: ServerResponse) => void, RegExp, (() => void)?][]) {
    it(`does not run a command again when ${how}`, async () => {
      let runs = 0;
      // Enough of a server to get to the command, then a reply cut short, as a proxy's could be.
      const server = createServer(async (req, res) => {
        let body = '';
        for await (const chunk of req) body += chunk;

        if (req.url === CLOUD_PROVIDER_EXEC_STREAM_PATH) {
          runs++;

          return cut(res);
        }

        const {op} = JSON.parse(body) as {op: string};
        const value = op === 'stat' ? {size: 0, mtimeMs: 0} : null;
        res.end(JSON.stringify({ok: true, value}));
      });

      await new Promise<void>(resolve =>
        server.listen(0, '127.0.0.1', resolve),
      );
      const {port} = server.address() as AddressInfo;

      try {
        const sandbox = new CloudSandbox({
          provider: remoteCloudProvider({
            serverUrl: `http://127.0.0.1:${port}`,
            token: 'test-token',
          }),
          repos: [{name: 'app', origin: async () => null}],
          boxId: 'known',
          wakeRetryDelayMs: 10,
        });

        await assert.rejects(sandbox.exec('touch x', {onChunk}), said);
        assert.equal(runs, 1);
      } finally {
        server.close();
        server.closeAllConnections();
      }
    });
  }

  it('ignores ping frames and reports exit code 1 (not 0) on unexpected PTY stream EOF', async () => {
    const server = createServer((req, res) => {
      if (req.url === CLOUD_PROVIDER_PTY_OPEN_PATH) {
        res.writeHead(200, {'content-type': 'application/x-ndjson'});
        res.write(`${JSON.stringify({type: 'opened', ptyId: 'pty-eof'})}\n`);
        res.write(`${JSON.stringify({type: 'ping'})}\n`);
        res.write(`${JSON.stringify({type: 'data', data: 'hello'})}\n`);
        // Drop the HTTP stream without sending an explicit `exit` frame (simulates Cloud Run/LB idle drop).
        setTimeout(() => res.end(), 30);

        return;
      }

      res.writeHead(200, {'content-type': 'application/json'});
      res.end(JSON.stringify({ok: true}));
    });

    await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
    const {port} = server.address() as AddressInfo;

    try {
      const provider = remoteCloudProvider({
        serverUrl: `http://127.0.0.1:${port}`,
        token: 'test-token',
      });

      const chunks: string[] = [];
      let exitCode: number | null = null;
      const exited = new Promise<void>(resolve => {
        void provider.openPty!('box-1', {
          cwd: '/work',
          cols: 80,
          rows: 24,
          onData: d => chunks.push(d),
          onExit: code => {
            exitCode = code;
            resolve();
          },
        });
      });

      await exited;
      assert.equal(chunks.join(''), 'hello');
      assert.equal(
        exitCode,
        1,
        'unexpected stream EOF must report exitCode 1, not 0',
      );
    } finally {
      await new Promise<void>(resolve => server.close(() => resolve()));
    }
  });

  it('enforces per-account PTY cap in RemotePtyRegistry and frees slots on kill', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'loop-pty-cap-'));
    const backend = localBoxes(dir);
    const ptys = new RemotePtyRegistry(2);

    try {
      const boxId = await backend.create({labels: {test: 'pty-cap'}});
      const opened1 = await ptys.open('acct-a', backend, boxId, {
        cwd: backend.workdir,
        cols: 80,
        rows: 24,
        onData: () => {},
        onExit: () => {},
      });

      const opened2 = await ptys.open('acct-a', backend, boxId, {
        cwd: backend.workdir,
        cols: 80,
        rows: 24,
        onData: () => {},
        onExit: () => {},
      });

      assert.equal(ptys.countForAccount('acct-a'), 2);

      await assert.rejects(
        () =>
          ptys.open('acct-a', backend, boxId, {
            cwd: backend.workdir,
            cols: 80,
            rows: 24,
            onData: () => {},
            onExit: () => {},
          }),
        /Too many open cloud terminals/,
      );

      // Killing one frees a slot immediately.
      assert.equal(ptys.kill('acct-a', opened1.ptyId), true);
      assert.equal(ptys.countForAccount('acct-a'), 1);

      const opened3 = await ptys.open('acct-a', backend, boxId, {
        cwd: backend.workdir,
        cols: 80,
        rows: 24,
        onData: () => {},
        onExit: () => {},
      });

      assert.equal(ptys.countForAccount('acct-a'), 2);
      ptys.kill('acct-a', opened2.ptyId);
      ptys.kill('acct-a', opened3.ptyId);
      await backend.delete(boxId);
    } finally {
      ptys.closeAll();
      rmSync(dir, {recursive: true, force: true});
    }
  });
});
