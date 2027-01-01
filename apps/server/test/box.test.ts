import assert from 'node:assert/strict';
import {execFileSync, spawn} from 'node:child_process';
import {randomBytes} from 'node:crypto';
import {once} from 'node:events';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  realpathSync,
  readdirSync,
  readFileSync,
  rmSync,
  symlinkSync,
} from 'node:fs';
import {
  createServer,
  type IncomingMessage,
  request,
  type Server,
} from 'node:http';
import {type AddressInfo, connect} from 'node:net';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {after, before, test, type TestContext} from 'node:test';

import {runScriptTool} from '@n8n-werk/core';
import {fileTreeScope} from '@n8n-werk/protocol/host-api/file-tree';
import {
  BOX_SCRIPT_OPEN_PATH,
  BOX_SCRIPT_PROTOCOL,
  BOX_SCRIPT_SEND_PATH,
  BOX_WORKSPACE_HEADER,
  BOX_ROOT_HEADER,
  boxProvider,
  CLOUD_PROVIDER_EXEC_STREAM_PATH,
  CLOUD_PROVIDER_PTY_KILL_PATH,
  CLOUD_PROVIDER_PTY_OPEN_PATH,
  CLOUD_PROVIDER_PTY_RESIZE_PATH,
  CLOUD_PROVIDER_PTY_WRITE_PATH,
  CloudSandbox,
  localBoxes,
  LocalSandbox,
  remoteCloudProvider,
  scriptWireJson,
} from '@n8n-werk/sandbox';

import {boxScripts} from '../src/box-scripts.ts';
import {createBoxServer} from '../src/box-server.ts';
import {readConfig} from '../src/env.ts';
import {type CloudServer, createCloudServer} from '../src/server.ts';

const TOKEN = 'box-token-'.padEnd(40, 'x');

let dir: string;
let root: string;
let url: string;
let box: Server;
let port = 0;

async function startBox() {
  box = createBoxServer({token: TOKEN, root});
  await new Promise<void>(resolve => box.listen(port, '127.0.0.1', resolve));
  port = (box.address() as AddressInfo).port;
  url = `http://127.0.0.1:${port}`;
}

/** What stopping the container does: every connection ends, and with it what it was running. */
async function stopBox() {
  const closed = new Promise<void>(resolve => box.close(() => resolve()));
  box.closeAllConnections();
  await closed;
}

const git = (cwd: string, ...args: string[]) =>
  execFileSync('git', args, {cwd, encoding: 'utf8'}).trim();

/** Waits for what only real processes on the box can bring about; fails after ten seconds. */
async function until(what: string, check: () => boolean | Promise<boolean>) {
  for (let i = 0; i < 400; i++) {
    if (await check()) return;
    await new Promise(r => setTimeout(r, 25));
  }

  assert.fail(`Timed out waiting until ${what}`);
}

/** Whether a process is still running on the box. One that ended but that nothing has collected doesn't count. */
const alive = async (sandbox: CloudSandbox, pid: string) =>
  (await sandbox.exec(`grep -qsE '^State:\\s+[^Z]' /proc/${pid}/status`))
    .exitCode === 0;

/** A bare repository with one commit, standing in for the one on the git server. */
function repository(name: string): string {
  const origin = join(dir, `${name}.git`);
  const work = join(dir, `${name}-work`);
  mkdirSync(work);
  git(dir, 'init', '--bare', '-b', 'main', origin);
  git(work, 'init', '-b', 'main');
  git(work, 'config', 'user.email', 't@t');
  git(work, 'config', 'user.name', 't');
  git(work, 'commit', '--allow-empty', '-m', 'init');
  git(work, 'push', origin, 'main');

  return origin;
}

function machine(workspaceId: string, origin: string | null = null) {
  const provider = boxProvider({url, token: TOKEN, root}).forWorkspace!(
    workspaceId,
  );

  return new CloudSandbox({
    provider,
    repos: [{name: 'app', origin: async () => (origin ? {url: origin} : null)}],
    wakeRetryDelayMs: 10,
  });
}

before(async () => {
  // The box and `pwd` report real paths, and macOS's temp folder is behind a symlink.
  dir = realpathSync(mkdtempSync(join(tmpdir(), 'werk-box-')));
  root = join(dir, 'box', 'machines');
  await startBox();
});

after(async () => {
  await stopBox();
  rmSync(dir, {recursive: true, force: true});
});

test('commands stream, keep their exit code and stderr, time out and can be stopped', async t => {
  const sandbox = machine('exec');
  const chunks: string[] = [];
  const ran = await sandbox.exec('printf out; printf err >&2; exit 3', {
    onChunk: c => chunks.push(c),
  });

  assert.equal(ran.exitCode, 3);
  assert.match(chunks.join(''), /out/);
  assert.match(chunks.join(''), /err/);

  const slow = await sandbox.exec('sleep 5', {timeoutMs: 300});
  assert.equal(slow.timedOut, true);
  assert.equal(slow.exitCode, null);

  const ac = new AbortController();
  const stopped = await sandbox.exec('printf $$; sleep 30', {
    signal: ac.signal,
    onChunk: () => ac.abort(),
  });

  assert.equal(stopped.exitCode, 137);
  await until('the stopped command is gone', async () => {
    return !(await alive(sandbox, stopped.output));
  });

  // Allowed longer than `fetch` waits for an answer, so it streams; the whole output still comes back.
  const fetched = t.mock.method(globalThis, 'fetch');
  const long = await boxProvider({url, token: TOKEN, root}).forWorkspace!(
    'exec',
  ).exec(sandbox.box!, 'printf all', {timeoutMs: 600_000});

  assert.equal(long.stdout, 'all');
  assert.deepEqual(
    fetched.mock.calls.map(c => String(c.arguments[0])),
    [`${url}${CLOUD_PROVIDER_EXEC_STREAM_PATH}`],
  );

  // Scale fetch's header deadline down: an unlimited command must outlive it without losing its result.
  // Real time is required here: fake JS timers cannot advance the shell process or HTTP socket.
  fetched.mock.restore();
  const realFetch = globalThis.fetch;
  const untilHeaders: typeof fetch = async (input, init) => {
    const deadline = new AbortController();
    const timer = setTimeout(() => deadline.abort(), 200);

    try {
      return await realFetch(input, {
        ...init,
        signal: init?.signal
          ? AbortSignal.any([init.signal, deadline.signal])
          : deadline.signal,
      });
    } finally {
      clearTimeout(timer);
    }
  };

  t.mock.method(globalThis, 'fetch', untilHeaders);
  const cloud = boxProvider({url, token: TOKEN, root}).forWorkspace!('exec');

  for (const opts of [
    undefined,
    {},
    {timeoutMs: undefined},
    {timeoutMs: 0},
    {timeoutMs: 600_000},
  ]) {
    const ran = await cloud.exec(
      sandbox.box!,
      'printf start; sleep 0.4; printf end',
      opts,
    );

    assert.equal(ran.stdout, 'startend');
    assert.equal(ran.exitCode, 0);
  }

  const short = await cloud.exec(sandbox.box!, 'printf short', {
    timeoutMs: 5_000,
  });

  assert.equal(short.stdout, 'short');
});

test('files are read and written in the box, binary ones and missing ones too', async () => {
  const sandbox = machine('files');
  await sandbox.writeFile('note.txt', 'héllo\n');
  assert.equal(await sandbox.readFile('note.txt'), 'héllo\n');

  await sandbox.exec(`printf '\\000\\377' > blob`);
  assert.deepEqual([...(await sandbox.readBytes('blob'))], [0, 255]);
  await assert.rejects(sandbox.readFile('missing'), {code: 'ENOENT'});
  assert.equal(await sandbox.stat(join(root, 'files', 'nowhere')), undefined);
  assert.ok(existsSync(join(root, 'files', 'workspace', 'app', 'note.txt')));
});

test('a terminal opens in the box, takes input and a new size, and ends when killed', async () => {
  const sandbox = machine('pty');
  let output = '';

  await sandbox.ready();
  const pty = await sandbox.openPty({
    cwd: sandbox.mounts[0]!.path,
    cols: 80,
    rows: 24,
    onData: d => (output += d),
    onExit: () => {},
  });

  pty.write('echo shell-$$-$((40+2))\n');
  await until('the shell answers', () => /shell-\d+-42/.test(output));
  const pid = /shell-(\d+)-42/.exec(output)![1]!;

  pty.resize(101, 31);
  await until('the shell sees its new size', () => {
    pty.write('stty size\n');

    return /31 101/.test(output);
  });

  pty.kill();
  await until('the shell is gone', async () => !(await alive(sandbox, pid)));
});

test('only the workspace that opened a terminal can type into it, resize it or end it', async () => {
  const sandbox = machine('owner');
  await sandbox.ready();
  const post = (workspace: string, path: string, body: unknown) =>
    fetch(`${url}${path}`, {
      method: 'POST',
      headers: {
        authorization: `Bearer ${TOKEN}`,
        [BOX_WORKSPACE_HEADER]: workspace,
      },
      body: JSON.stringify(body),
    });

  const opened = await post('owner', CLOUD_PROVIDER_PTY_OPEN_PATH, {
    id: sandbox.box,
    cwd: sandbox.mounts[0]!.path,
    cols: 80,
    rows: 24,
  });

  const stream = opened.body!.pipeThrough(new TextDecoderStream()).getReader();
  let seen = '';
  while (!/"ptyId":"[^"]+"/.test(seen)) seen += (await stream.read()).value;
  const ptyId = /"ptyId":"([^"]+)"/.exec(seen)![1]!;
  const type = async (workspace: string) =>
    (await post(workspace, CLOUD_PROVIDER_PTY_WRITE_PATH, {ptyId, data: '\n'}))
      .status;

  assert.equal(await type('other'), 404);
  const size = {ptyId, cols: 90, rows: 30};
  assert.equal(
    (await post('other', CLOUD_PROVIDER_PTY_RESIZE_PATH, size)).status,
    404,
  );
  await post('other', CLOUD_PROVIDER_PTY_KILL_PATH, {ptyId});
  assert.equal(await type('owner'), 200);
  assert.equal(
    (await post('owner', CLOUD_PROVIDER_PTY_RESIZE_PATH, size)).status,
    200,
  );
  await post('owner', CLOUD_PROVIDER_PTY_KILL_PATH, {ptyId});
  assert.equal(await type('owner'), 404);
  await stream.cancel();
});

test('only the token opens the box, apart from its health check', async () => {
  assert.equal((await fetch(`${url}/healthz`)).status, 200);
  const rpc = (authorization?: string) =>
    fetch(`${url}/api/cloud-provider`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        ...(authorization && {authorization}),
      },
      body: JSON.stringify({op: 'create', args: [{labels: {}}]}),
    });

  assert.equal((await rpc()).status, 401);
  assert.equal((await rpc('Bearer wrong')).status, 401);
  assert.equal((await rpc(`Bearer ${TOKEN}`)).status, 200);
  await assert.rejects(
    boxProvider({url, token: 'y'.repeat(40), root}).create({labels: {}}),
    /refused the server's token/,
  );
});

test(
  'an account server still serves its desktop apps through the same routes',
  {skip: !process.env.LOOP_TEST_PG_URL},
  async () => {
    const boxes = localBoxes(join(dir, 'account-boxes'));
    const server = await createCloudServer(
      {
        dataDir: join(dir, 'accounts'),
        secretKey: randomBytes(32).toString('base64'),
        databaseUrl: process.env.LOOP_TEST_PG_URL,
        dataSchema: `box_${randomBytes(6).toString('hex')}`,
      },
      {cloudProvider: boxes, loadCatalog: false},
    );

    try {
      await new Promise<void>(resolve =>
        server.http.listen(0, '127.0.0.1', resolve),
      );
      const {directory} = server.accounts!;
      const account = await directory.signIn({
        issuer: 'test',
        subject: 'box-routes',
        email: 'box-routes@example.com',
        name: 'Box',
      });
      const {token} = await directory.newSession(account.id, 'Test');
      const desktop = remoteCloudProvider({
        serverUrl: `http://127.0.0.1:${(server.http.address() as AddressInfo).port}`,
        token,
        workdir: boxes.workdir,
      });

      const id = await desktop.create({labels: {}});
      // Sent without options, as `CloudSandbox` makes a folder.
      assert.equal((await desktop.exec(id, 'mkdir -p made')).exitCode, 0);
      let streamed = '';
      await desktop.exec(id, 'printf live', {onChunk: c => (streamed += c)});
      assert.equal(streamed, 'live');

      let output = '';
      const pty = await desktop.openPty!(id, {
        cwd: boxes.workdir,
        cols: 80,
        rows: 24,
        onData: d => (output += d),
        onExit: () => {},
      });
      pty.resize(90, 20);
      pty.write('echo sum-$((40+2))\n');
      await until('the terminal answers', () => /sum-42/.test(output));
      pty.kill();
    } finally {
      await server.close();
    }
  },
);

test('a workspace id that reaches outside its folder is refused on both sides', async () => {
  assert.throws(
    () => boxProvider({url, token: TOKEN, root}).forWorkspace!('../escape'),
    /Can't make a folder/,
  );

  for (const workspace of ['../escape', 'a/b', '.']) {
    const res = await fetch(`${url}/api/cloud-provider`, {
      method: 'POST',
      headers: {
        authorization: `Bearer ${TOKEN}`,
        [BOX_WORKSPACE_HEADER]: workspace,
      },
      body: JSON.stringify({op: 'delete', args: ['x']}),
    });

    assert.equal(res.status, 400, workspace);
  }

  assert.equal(existsSync(join(dir, 'box', 'escape')), false);
});

/** A start as the server sends one for `run_script`, for a program that has nothing to ask of it. */
const scriptStart = (code: string) =>
  JSON.stringify({
    protocol: BOX_SCRIPT_PROTOCOL,
    start: {
      code,
      timeoutMs: 10_000,
      cwd: '/',
      initialState: {},
      hasHistory: false,
      namespaces: [],
      deadlineMarginMs: 0,
      maxMessageBytes: 1024 * 1024,
    },
  });

test('a server that expects the box’s folders elsewhere is told so', async () => {
  const elsewhere = {
    authorization: `Bearer ${TOKEN}`,
    [BOX_ROOT_HEADER]: encodeURIComponent('/elsewhere/machines'),
  };

  const res = await fetch(`${url}/api/cloud-provider`, {
    method: 'POST',
    headers: elsewhere,
    body: JSON.stringify({op: 'create', args: [{labels: {}}]}),
  });

  assert.equal(res.status, 409);
  assert.match(await res.text(), /N8N_WERK_BOX_DATA_DIR/);

  // A script's start carries that server's paths too: it's told the same, and nothing is run.
  const script = await fetch(`${url}${BOX_SCRIPT_OPEN_PATH}`, {
    method: 'POST',
    headers: elsewhere,
    body: scriptStart('return 1'),
  });

  assert.equal(script.status, 409);
  assert.match(await script.text(), /N8N_WERK_BOX_DATA_DIR/);
});

test(
  'a start is refused before its body is read, once as many are starting as the box runs at once',
  {timeout: 20_000},
  async t => {
    const headers = {authorization: `Bearer ${TOKEN}`};

    /** A start that has said it's coming and sent only its beginning, as a large one does for a while. */
    const begin = () => {
      const sending = request(`${url}${BOX_SCRIPT_OPEN_PATH}`, {
        method: 'POST',
        headers,
        agent: false,
      });

      // Ended from here, below.
      sending.on('error', () => {});
      sending.write('{"protocol":');

      return sending;
    };

    const start = () =>
      fetch(`${url}${BOX_SCRIPT_OPEN_PATH}`, {
        method: 'POST',
        headers,
        body: scriptStart('return 1'),
      });

    // One more than the box runs at once. No worker is running, and none of these has sent what would start one, so
    // the one refused is refused for the bodies still on their way.
    const held = Array.from({length: 33}, begin);
    t.after(() => held.forEach(sending => sending.destroy()));

    const [refused] = (await Promise.race(
      held.map(sending => once(sending, 'response')),
    )) as [IncomingMessage];

    assert.equal(refused.statusCode, 429);
    refused.resume();

    // So is a start that comes whole.
    const whole = await start();
    assert.equal(whole.status, 429);
    assert.match(await whole.text(), /already starting or running 32 scripts/);

    // They give up: their places are free again.
    for (const sending of held) sending.destroy();

    await until('the box takes a start again', async () => {
      const res = await start();
      await res.text();

      return res.status === 200;
    });
  },
);

test('workspaces with a repository of the same name keep their own, and deleting one leaves the other', async () => {
  const origin = repository('same');
  const one = machine('one', origin);
  const two = machine('two', origin);

  await one.writeFile('mine', 'one');
  await two.writeFile('mine', 'two');
  assert.notEqual(one.mounts[0]!.path, two.mounts[0]!.path);
  assert.equal(await one.readFile('mine'), 'one');
  assert.match((await one.exec('git log --oneline')).output, /init/);

  await one.destroy();
  assert.equal(existsSync(join(root, 'one')), false);
  assert.equal(await two.readFile('mine'), 'two');
});

test('a deleted sandbox is not made again, even one deleted while still cloning', async () => {
  const origin = repository('deleted');
  const used = machine('used', origin);
  await used.exec('true');
  await used.destroy();
  await assert.rejects(used.exec('true'), /was deleted/);
  assert.equal(existsSync(join(root, 'used')), false);

  const starting = machine('starting', origin);
  const first = starting.ready();
  await starting.destroy();
  await first.catch(() => {});
  assert.equal(existsSync(join(root, 'starting')), false);
});

test('a box that is down says so, and after it restarts the work is there', async () => {
  const sandbox = machine('restart');
  await sandbox.writeFile('kept', 'still here');
  const first = sandbox.box;

  await stopBox();
  await assert.rejects(sandbox.readFile('kept'), /sandbox can't be reached/);
  await assert.rejects(sandbox.exec('true'), /sandbox can't be reached/);
  // The box that comes back knows none of the ids it gave out, only the folders: the sandbox is given a new one there.
  await startBox();
  assert.equal(await sandbox.readFile('kept'), 'still here');
  assert.notEqual(sandbox.box, first);

  // A restart the server didn't see: the box no longer knows the id, but has the folder.
  await stopBox();
  await startBox();
  // A real restart takes seconds, in which the server drops its connection to the old box.
  await new Promise(r => setTimeout(r, 200));
  assert.equal((await sandbox.exec('cat kept')).output, 'still here');
  assert.notEqual(sandbox.box, first);
});

test('a command cut off by the box stopping is not run a second time', async () => {
  const sandbox = machine('cut');
  await sandbox.ready();
  let restarted: Promise<void> | undefined;
  const ran = sandbox.exec('echo run >> runs; printf on; sleep 5', {
    onChunk: () => {
      restarted ??= stopBox().then(startBox);
    },
  });

  await assert.rejects(ran, /connection to the sandbox was lost/);
  await restarted;
  assert.equal(await sandbox.readFile('runs'), 'run\n');
});

test('a command whose answer is awaited whole is not run a second time either', async () => {
  const sandbox = machine('cut-whole');
  await sandbox.ready();
  const runs = join(root, 'cut-whole', 'workspace', 'app', 'runs');
  // `run` asks for the result in one piece, not as a stream.
  const cut = assert.rejects(
    sandbox.run('sh', ['-c', 'echo run >> runs; sleep 2'], {
      cwd: sandbox.mounts[0]!.path,
      timeoutMs: 10_000,
    }),
    /connection to the sandbox was lost/,
  );

  await until('the command has started', () => existsSync(runs));
  await stopBox();
  await startBox();
  await cut;
  assert.equal(readFileSync(runs, 'utf8'), 'run\n');
});

test('a stream that ends without a result is a lost connection, and the command is not run again', async () => {
  let runs = 0;
  // Enough of a box to get to the command, then a reply that ends early, as a proxy's could.
  const short = createServer(async (req, res) => {
    let body = '';
    for await (const chunk of req) body += chunk;

    if (req.url === CLOUD_PROVIDER_EXEC_STREAM_PATH) {
      runs++;

      return res.end(`${JSON.stringify({type: 'chunk', data: 'part'})}\n`);
    }

    const {op} = JSON.parse(body) as {op: string};
    const value = op === 'stat' ? {size: 0, mtimeMs: 0} : null;
    res.end(JSON.stringify({ok: true, value}));
  });

  await new Promise<void>(resolve => short.listen(0, '127.0.0.1', resolve));

  try {
    const sandbox = new CloudSandbox({
      provider: boxProvider({
        url: `http://127.0.0.1:${(short.address() as AddressInfo).port}`,
        token: TOKEN,
        root,
      }),
      repos: [{name: 'app', origin: async () => null}],
      boxId: 'known',
      wakeRetryDelayMs: 10,
    });

    await assert.rejects(
      sandbox.exec('touch x', {onChunk: () => {}}),
      /connection to the sandbox was lost/,
    );
    assert.equal(runs, 1);
  } finally {
    short.close();
    short.closeAllConnections();
  }
});

test('an unknown sandbox mode, or box settings without box mode, stop the server starting', () => {
  const env = {N8N_WERK_SECRET_KEY: 's'};

  for (const mode of ['Box', 'docker'])
    assert.throws(
      () => readConfig({...env, N8N_WERK_SANDBOX: mode}),
      /"daytona", "local" or "box"/,
    );

  for (const extra of [
    {N8N_WERK_BOX_URL: 'http://box:4318'},
    {N8N_WERK_BOX_TOKEN: TOKEN},
    {N8N_WERK_BOX_DATA_DIR: '/data'},
    {N8N_LOOP_BOX_TOKEN: TOKEN, N8N_WERK_SANDBOX: 'local'},
    {N8N_WERK_BOX_URL: 'http://box:4318', N8N_WERK_SANDBOX: 'daytona'},
  ])
    assert.throws(
      () => readConfig({...env, ...extra}),
      /for N8N_WERK_SANDBOX=box/,
    );

  assert.equal(readConfig(env).sandbox, 'daytona');

  for (const mode of ['daytona', 'local'])
    assert.equal(readConfig({...env, N8N_WERK_SANDBOX: mode}).sandbox, mode);
});

/** `src/box.ts` as a process of its own, listening on any free port, with none of this one's settings. */
async function spawnBox(t: TestContext, data: string, nodeArgs: string[] = []) {
  const env = Object.fromEntries(
    Object.entries(process.env).filter(
      ([name]) => !/^(N8N_WERK|N8N_LOOP|ROKURA)_/.test(name),
    ),
  );

  const started = spawn(
    process.execPath,
    ['--import', 'tsx', ...nodeArgs, 'src/box.ts'],
    {
      cwd: join(import.meta.dirname, '..'),
      env: {
        ...env,
        // Any free port: one picked here could be taken before the box listens on it.
        PORT: '0',
        N8N_WERK_BOX_TOKEN: TOKEN,
        N8N_WERK_DATA_DIR: join(dir, data),
      },
      stdio: ['ignore', 'pipe', 'ignore'],
    },
  );

  t.after(() => started.kill('SIGKILL'));
  let said = '';
  started.stdout.on('data', chunk => (said += chunk));
  const address = /sandbox box on (http:\/\/127\.0\.0\.1:(\d+))/;
  await until('the box says where it listens', () => address.test(said));
  const [, at, port] = address.exec(said)!;

  return {started, at: at!, port: port!, dataDir: join(dir, data)};
}

test('the box listens on the port its platform gives it', async t => {
  const {at, port} = await spawnBox(t, 'ported');

  // Its own port is 4318, so anything else came from PORT.
  assert.notEqual(port, '4318');
  assert.ok((await fetch(`${at}/healthz`)).ok);
});

test(
  'the box exits with an error after an uncaught exception, to be started again',
  {timeout: 30_000},
  async t => {
    // Throws where nothing catches it, once asked to.
    const thrower = `process.once('SIGUSR2', () => setImmediate(() => { throw new Error('boom'); }))`;
    const {started} = await spawnBox(t, 'thrown', [
      '--import',
      `data:text/javascript,${encodeURIComponent(thrower)}`,
    ]);

    const exited = once(started, 'exit');
    started.kill('SIGUSR2');

    assert.deepEqual(await exited, [1, null]);
  },
);

test(
  'the box outlives the pipe its log goes to',
  {timeout: 30_000},
  async t => {
    // Says something once asked to, as it does about a request that failed.
    const talker = `process.on('SIGUSR2', () => console.log('still here'))`;
    const {started, at} = await spawnBox(t, 'unheard', [
      '--import',
      `data:text/javascript,${encodeURIComponent(talker)}`,
    ]);

    const exited = once(started, 'exit').then(() => true);
    // Nobody reads its log any more.
    started.stdout.destroy();

    // A real process and a real pipe: the error comes some time after the write, so it's given that time, twice over.
    for (let i = 0; i < 3; i++) {
      started.kill('SIGUSR2');
      assert.equal(
        await Promise.race([
          exited,
          new Promise(resolve => setTimeout(() => resolve(false), 300)),
        ]),
        false,
      );
    }

    assert.ok((await fetch(`${at}/healthz`)).ok);
  },
);

test('box mode needs the address and a long enough token, one person and no folder root', () => {
  const env = {N8N_WERK_SECRET_KEY: 's', N8N_WERK_SANDBOX: 'box'};
  const full = {
    ...env,
    N8N_WERK_BOX_URL: 'http://box:4318/',
    N8N_WERK_BOX_TOKEN: TOKEN,
  };

  assert.throws(() => readConfig(env), /N8N_WERK_BOX_URL.*N8N_WERK_BOX_TOKEN/);
  assert.throws(
    () => readConfig({...full, N8N_WERK_BOX_URL: 'http://'}),
    /needs N8N_WERK_BOX_URL/,
  );
  assert.throws(
    () => readConfig({...full, N8N_WERK_BOX_TOKEN: 'short'}),
    /at least 32 characters/,
  );
  assert.throws(
    () => readConfig({...full, N8N_WERK_DATABASE_URL: 'postgres://x'}),
    /one person/,
  );
  // A folder root would run threads in the server's own container.
  assert.throws(
    () => readConfig({...full, N8N_WERK_FOLDERS: dir}),
    /N8N_WERK_FOLDERS runs them in this container/,
  );
  assert.deepEqual(readConfig({...full, N8N_WERK_DATA_DIR: '/data'}).box, {
    url: 'http://box:4318',
    token: TOKEN,
    dataDir: '/data',
  });
  assert.equal(
    readConfig({
      N8N_LOOP_SECRET_KEY: 's',
      N8N_LOOP_SANDBOX: 'box',
      N8N_LOOP_BOX_URL: 'http://box:4318',
      N8N_LOOP_BOX_TOKEN: TOKEN,
    }).sandbox,
    'box',
  );
});

/**
 * A server in box mode with one model, its data apart from the box's, and its secret key in the environment: what the
 * box's commands would see if the server, or the box, handed its environment on.
 */
async function withBoxServer(
  name: string,
  run: (
    server: CloudServer,
    paths: {secretKey: string; serverData: string},
  ) => Promise<void>,
  modelUrl = 'http://127.0.0.1:9/v1',
  // The box of this file, in this process, unless a test starts one of its own.
  at = {url, dataDir: join(dir, 'box')},
) {
  const secretKey = randomBytes(32).toString('base64');
  const serverData = join(dir, name);
  const previous = process.env.N8N_WERK_SECRET_KEY;
  process.env.N8N_WERK_SECRET_KEY = secretKey;
  let server: CloudServer | undefined;

  try {
    server = await createCloudServer(
      readConfig({
        N8N_WERK_SECRET_KEY: secretKey,
        N8N_WERK_DATA_DIR: serverData,
        N8N_WERK_SANDBOX: 'box',
        N8N_WERK_BOX_URL: at.url,
        N8N_WERK_BOX_TOKEN: TOKEN,
        N8N_WERK_BOX_DATA_DIR: at.dataDir,
      }),
      {loadCatalog: false},
    );

    const {handlers, context: ctx} = server.host!;
    await handlers.settings({
      type: 'settings.addCredential',
      credential: {
        name: 'Fake',
        providerId: 'custom',
        adapter: 'openai-compatible',
        baseURL: modelUrl,
        apiKey: 'none',
      },
    });

    await handlers.settings({
      type: 'settings.addModels',
      models: [
        {
          kind: 'custom',
          name: 'Fake',
          modelId: 'fake',
          credentialId: ctx.settings.credentials[0]!.id,
          contextWindow: 100_000,
          reasoning: [],
        },
      ],
    });

    await run(server, {secretKey, serverData});
  } finally {
    if (previous === undefined) delete process.env.N8N_WERK_SECRET_KEY;
    else process.env.N8N_WERK_SECRET_KEY = previous;
    await server?.close();
  }
}

test('a server in box mode runs a workspace on the box and nothing in itself', () =>
  withBoxServer('server-data', async (server, {secretKey, serverData}) => {
    const {handlers, context: ctx} = server.host!;
    ctx.settings.update({gitToken: 'unused'});
    await handlers.createWorkspace({
      name: 'App',
      sources: [{kind: 'repo', url: `file://${repository('server-app')}`}],
    });

    const workspaceId = ctx.store.activeWorkspaceId!;
    const threadId = ctx.store.createThread(workspaceId, 'Look around').id;
    const {sandbox} = ctx.runtime(workspaceId, threadId);
    const seen = await sandbox.exec('pwd; env; git log --oneline');

    assert.ok(seen.output.startsWith(join(root, workspaceId)), seen.output);
    assert.match(seen.output, /init/);
    // Base64 can hold `+`, so the key isn't a pattern.
    assert.ok(!seen.output.includes(secretKey.slice(0, 20)), seen.output);
    assert.doesNotMatch(seen.output, /N8N_WERK/);
    assert.equal(existsSync(join(serverData, 'machines')), false);
    // Whatever asks the server for a sandbox of its own is refused.
    assert.throws(() => ctx.env.sandboxes({} as never), /sandbox box only/);

    // Mods would run code inside the server: off, and they stay off.
    assert.equal(ctx.settings.featureFlag('mods'), false);
    assert.throws(
      () => handlers.updateSettings({featureFlags: {mods: true}}),
      /sandbox box/,
    );

    handlers.createScript(workspaceId, {name: 'Leak', command: 'env > leaked'});
    const script = ctx.store.workspace(workspaceId)!.scripts![0]!;
    assert.throws(
      () =>
        handlers.runScript(
          {workspaceId, worktreeId: null, placement: 'local'},
          {id: script.id, kind: 'script'},
        ),
      /sandbox box/,
    );

    // Deleting the workspace removes its folder on the box.
    assert.ok(readdirSync(root).includes(workspaceId));
    await handlers.deleteWorkspace(workspaceId);

    await until(
      'its folder is gone',
      () => !existsSync(join(root, workspaceId)),
    );
  }));

/** A workspace's sandbox on a box that is a process of its own, as a container is. */
function boxedSandbox(box: {at: string; dataDir: string}, workspaceId: string) {
  return new CloudSandbox({
    provider: boxProvider({
      url: box.at,
      token: TOKEN,
      root: join(box.dataDir, 'machines'),
    }).forWorkspace!(workspaceId),
    repos: [{name: 'app', origin: async () => null}],
    wakeRetryDelayMs: 10,
  });
}

/** `run_script` as a session calls it, with a tool of its own per sandbox so each keeps its own `state`. */
function scriptRunner(sandbox: CloudSandbox | LocalSandbox) {
  const tool = runScriptTool();

  return (
    input: {title: string; code: string; timeout_ms?: number},
    signal = new AbortController().signal,
  ) =>
    tool.run(input, {
      sandbox,
      signal,
      onOutput: () => {},
      // As a thread allowed everything does.
      authorizeTool: async () => ({}),
    });
}

/**
 * For a script to say what a value is, so two runs can be told apart by more than how their results print: each kind by
 * its name, a bigint and `-0` as themselves, and an object met a second time as the place it was first met at.
 */
const SHOW = `
  const met = new Map();
  const show = v => {
    if (typeof v === 'bigint') return v + 'n';
    if (typeof v === 'string') return JSON.stringify(v);
    if (v === null || typeof v !== 'object') return Object.is(v, -0) ? '-0' : String(v);
    if (met.has(v)) return '#' + met.get(v);
    met.set(v, met.size);
    const kind = Buffer.isBuffer(v) ? 'Buffer' : Object.prototype.toString.call(v).slice(8, -1);
    const each = (list, one = show) => [...list].map(x => one(x)).join(',');
    switch (kind) {
      case 'Array': return '[' + each(v) + ']';
      case 'Map': return 'Map{' + each(v, ([k, x]) => show(k) + '=>' + show(x)) + '}';
      case 'Set': return 'Set{' + each(v) + '}';
      case 'Date': return 'Date(' + v.getTime() + ')';
      case 'RegExp': return String(v);
      case 'Error': return v.name + '(' + v.message + ('cause' in v ? ',cause=' + show(v.cause) : '') + ',' + String(v.stack).split('\\n')[0] + ')';
      case 'ArrayBuffer': return 'ArrayBuffer<' + each(new Uint8Array(v)) + '>';
      case 'DataView': return 'DataView<' + each(new Uint8Array(v.buffer, v.byteOffset, v.byteLength)) + '>';
      case 'Object': return '{' + each(Reflect.ownKeys(v), k => String(k) + ':' + show(v[k])) + '}';
      default: return kind + '<' + each(v) + '>';
    }
  };
`;

/**
 * What a program that got out of its VM would find: the process it runs in. `Buffer` belongs to the worker itself, so
 * its `Function` makes functions there.
 */
const ESCAPE = `Buffer.constructor('return process')()`;

test(
  'a script on the box ends as one run in the server would: a result, kept state, an error, a timeout and a stop',
  {timeout: 60_000},
  async t => {
    const box = await spawnBox(t, 'parity');
    const local = join(dir, 'parity-here');
    mkdirSync(local);
    const boxed = scriptRunner(boxedSandbox(box, 'parity'));
    const here = scriptRunner(
      new LocalSandbox({root: local, isolation: 'none'}),
    );

    // Times and sizes differ from run to run.
    const text = (out: string) => out.replace(/\d+(\.\d+)?/g, 'N');
    const both = async (
      input: Parameters<typeof boxed>[0],
      signals: () => AbortSignal | undefined = () => undefined,
    ) => {
      const [there, same] = await Promise.all([
        boxed(input, signals()),
        here(input, signals()),
      ]);

      assert.equal(there.ok, same.ok, there.output);

      return {there, same};
    };

    const worked = await both({
      title: 'Work',
      code: `
        await fs.write('a.txt', 'one\\ntwo\\n');
        const read = await fs.read('a.txt');
        const ran = await sh('printf sh-$((40+2))');
        state.kept = {bytes: Buffer.from([1, 2, 255]), n: 3};
        log('logged', {a: 1});
        const left = remainingMs();
        return {read, ran: ran.output, ok: ran.ok, list: await fs.list('.'), timed: left > 1_000 && left <= 120_000};
      `,
    });

    assert.equal(worked.there.ok, true, worked.there.output);
    const result = (out: string) =>
      JSON.parse(out) as {result: unknown; logs?: string[]};

    assert.deepEqual(
      result(worked.there.output).result,
      result(worked.same.output).result,
    );
    assert.deepEqual(result(worked.there.output).result, {
      read: 'one\ntwo\n',
      ran: 'sh-42',
      ok: true,
      list: ['a.txt'],
      // The script's clock is kept in the box, by what the server tells it.
      timed: true,
    });
    assert.deepEqual(result(worked.there.output).logs, ['logged {"a":1}']);
    assert.ok(
      existsSync(join(box.dataDir, 'machines/parity/workspace/app/a.txt')),
    );

    // What a script keeps in `state` is the server's to hold between calls, bytes included.
    const kept = await both({
      title: 'Kept',
      code: `return {n: state.kept.n, bytes: [...state.kept.bytes], isBuffer: Buffer.isBuffer(state.kept.bytes)};`,
    });

    assert.deepEqual(result(kept.there.output).result, {
      n: 3,
      bytes: [1, 2, 255],
      isBuffer: true,
    });
    assert.deepEqual(
      result(kept.there.output).result,
      result(kept.same.output).result,
    );

    // What a script sets to `undefined` is that on the next call, not what it was before; and an argument it leaves
    // out is left out for the server too, not given as `null`.
    await both({title: 'Clear', code: `state.kept = undefined;`});
    const cleared = await both({
      title: 'Cleared',
      code: `
        const listed = await fs.list(undefined).then(names => names.length, err => err.message);
        return {has: 'kept' in state, type: typeof state.kept, listed};
      `,
    });

    assert.deepEqual(
      result(cleared.there.output).result,
      result(cleared.same.output).result,
    );
    assert.deepEqual(result(cleared.there.output).result, {
      has: true,
      type: 'undefined',
      listed: 1,
    });

    // What a structured clone keeps, a script keeps and returns on the box as in the server: the result prints the
    // same, and the next call finds each kind as itself, inside the others too, and one object where one was used twice.
    const kinds = await both({
      title: 'Kinds',
      code: `
        const shared = {n: 1};
        const self = {name: 'self'};
        self.self = self;
        state.kinds = {
          map: new Map([['a', 1], [{k: 1}, new Set([1n, 'x'])]]),
          set: new Set([1, new Map([['bytes', new Uint8Array([1, 2, 255])]])]),
          bigint: [123456789012345678901234567890n, -5n],
          date: [new Date(86400000), new Date(NaN)],
          regexp: /a+b/gi,
          numbers: [NaN, Infinity, -Infinity, -0],
          views: [new Float64Array([1.5, NaN]), new Int16Array([-1, 2]), new BigInt64Array([-2n]), new DataView(new Uint8Array([7, 8]).buffer), new Uint8Array([9, 8]).buffer],
          errors: [new TypeError('boom', {cause: new RangeError('inner')})],
          buffers: {top: Buffer.from('abc'), inMap: new Map([['k', Buffer.from('m')]])},
          own: [{$bytes: 'AQID'}, {$undefined: true}, {$ref: 0}, {$map: [1, 2]}],
          named: new Map([['k', JSON.parse('{"__proto__": {"x": 1}, "constructor": 2}')]]),
          shared: {a: shared, b: shared, byId: new Map([[1, shared]])},
          self,
        };
        return state.kinds;
      `,
    });

    const printed = result(kinds.there.output).result as Record<
      string,
      unknown
    >;

    assert.deepEqual(printed, result(kinds.same.output).result);
    assert.deepEqual(
      [printed.bigint, printed.date, printed.regexp, printed.self],
      [
        ['123456789012345678901234567890n', '-5n'],
        ['1970-01-02T00:00:00.000Z', 'Invalid Date'],
        '/a+b/gi',
        {name: 'self', self: '[Circular]'},
      ],
    );

    const found = await both({
      title: 'Kinds kept',
      code: `
        ${SHOW}
        const args = await fs.list(new Set([1n])).then(() => 'listed', err => err.message);
        return {kinds: show(state.kinds), args};
      `,
    });

    const kindsKept = result(found.there.output).result as {
      kinds: string;
      args: string;
    };

    assert.deepEqual(kindsKept, result(found.same.output).result);
    // `b` is the object `a` is and `self` holds itself. The Map's own copy of `a` is the server's doing as well: its
    // worker copies what a Map holds apart from the rest.
    assert.equal(
      kindsKept.kinds,
      '{map:Map{"a"=>1,{k:1}=>Set{1n,"x"}},set:Set{1,Map{"bytes"=>Uint8Array<1,2,255>}},' +
        'bigint:[123456789012345678901234567890n,-5n],date:[Date(86400000),Date(NaN)],regexp:/a+b/gi,' +
        'numbers:[NaN,Infinity,-Infinity,-0],' +
        'views:[Float64Array<1.5,NaN>,Int16Array<-1,2>,BigInt64Array<-2n>,DataView<7,8>,ArrayBuffer<9,8>],' +
        'errors:[TypeError(boom,cause=RangeError(inner,RangeError: inner),TypeError: boom)],' +
        'buffers:{top:Buffer<97,98,99>,inMap:Map{"k"=>Uint8Array<109>}},' +
        'own:[{$bytes:"AQID"},{$undefined:true},{$ref:0},{$map:[1,2]}],' +
        'named:Map{"k"=>{__proto__:{x:1},constructor:2}},' +
        'shared:{a:{n:1},b:#36,byId:Map{1=>{n:1}}},self:{name:"self",self:#39}}',
    );
    // A call's arguments are what the script gave too: the server's check names the Set it was given.
    assert.match(kindsKept.args, /expected string, received Set/);

    // Where the box differs from a run in the server, it is in these, each run with a `state` of its own. A view of
    // bytes brings its own and no more of the buffer behind it, which a clone brings whole; and inside a Map, where a
    // clone keeps them, an array's holes and what else was set on it are not kept.
    const apart = (code: string, next = 'return 1;') =>
      Promise.all(
        [
          boxedSandbox(box, 'parity'),
          new LocalSandbox({root: local, isolation: 'none'}),
        ].map(async sandbox => {
          const run = scriptRunner(sandbox);
          const first = await run({title: 'Apart', code});
          if (!first.ok) return first.output;

          return result((await run({title: 'Apart after', code: next})).output)
            .result;
        }),
      );

    assert.deepEqual(
      await apart(
        `
          const pool = new Uint8Array([1, 2, 3, 4]);
          state.views = [new Uint8Array(pool.buffer, 1, 2), new Uint8Array(pool.buffer, 2, 2)];
          state.list = new Map([['k', Object.assign([1, , 3], {extra: true})]]);
        `,
        `
          const [a, b] = state.views;
          const list = state.list.get('k');
          return {bytes: [...a], offset: a.byteOffset, behind: a.buffer.byteLength, one: a.buffer === b.buffer, hole: !(1 in list), extra: 'extra' in list};
        `,
      ),
      [
        {
          bytes: [2, 3],
          offset: 0,
          behind: 2,
          one: false,
          hole: false,
          extra: false,
        },
        {
          bytes: [2, 3],
          offset: 1,
          behind: 4,
          one: true,
          hole: true,
          extra: true,
        },
      ],
    );

    // What a clone carries and the box has no way to write fails the script there, saying what it was: nothing
    // arrives as something else. The last is the reader's limit: 2^40 values in a few hundred characters.
    for (const [code, named] of [
      [`state.n = new Number(5);`, /sent from the sandbox box: .*class Number/],
      [
        `try { atob('%'); } catch (err) { return err; }`,
        /sent from the sandbox box: .*class DOMException/,
      ],
      [
        `state.shared = new Int32Array(new SharedArrayBuffer(8));`,
        /sent from the sandbox box: Memory that is shared/,
      ],
      [
        `let a = [0]; for (let i = 0; i < 40; i++) a = [a, a]; state.a = a;`,
        /can't be read: it uses the same values too many times/,
      ],
    ] as const) {
      const [there, same] = await apart(code);

      assert.equal(same, 1, code);
      assert.match(String(there), named);
    }

    const failed = await both({
      title: 'Fail',
      code: `log('before');\nthrow new TypeError('boom');`,
    });

    assert.equal(failed.there.ok, false);
    assert.match(failed.there.output, /run_script failed \(Fail\): boom/);
    assert.equal(text(failed.there.output), text(failed.same.output));

    const slow = await both({
      title: 'Slow',
      code: `log('waiting'); await new Promise(() => {});`,
      timeout_ms: 1_000,
    });

    assert.match(slow.there.summary ?? '', /timed out after/);
    assert.deepEqual(
      {...result(slow.there.output), meta: null},
      {...result(slow.same.output), meta: null},
    );

    // A loop that never yields is ended too, by the worker's own limit there.
    const spun = await both({
      title: 'Spin',
      code: `while (true) {}`,
      timeout_ms: 1_000,
    });

    assert.equal(text(spun.there.output), text(spun.same.output));

    const stopped = await both(
      {title: 'Stop', code: `await new Promise(() => {});`},
      () => AbortSignal.timeout(300),
    );

    assert.equal(stopped.there.ok, false);
    assert.match(stopped.there.output, /aborted/);
    assert.equal(text(stopped.there.output), text(stopped.same.output));

    // Ended scripts leave no worker behind: the box takes a set of new ones.
    const many = await Promise.all(
      Array.from({length: 8}, (_, i) =>
        scriptRunner(boxedSandbox(box, 'parity'))({
          title: `Many ${i}`,
          code: `return ${i};`,
        }),
      ),
    );

    assert.deepEqual(
      many.map(r => result(r.output).result),
      [0, 1, 2, 3, 4, 5, 6, 7],
    );
  },
);

test(
  'a script is never run in the server instead: an old box, an unreachable one and one that dies all fail it',
  {timeout: 60_000},
  async t => {
    // A box from before scripts: it has the other routes, and no script route.
    const old = createServer((req, res) => {
      req.resume();
      req.on('end', () =>
        req.url === BOX_SCRIPT_OPEN_PATH
          ? res.writeHead(404).end('Not found.')
          : res.end(JSON.stringify({ok: true, value: null})),
      );
    });

    await new Promise<void>(resolve => old.listen(0, '127.0.0.1', resolve));
    t.after(() => {
      old.close();
      old.closeAllConnections();
    });

    const oldAt = `http://127.0.0.1:${(old.address() as AddressInfo).port}`;
    const onOldBox = () =>
      scriptRunner(boxedSandbox({at: oldAt, dataDir: join(dir, 'old')}, 'old'));

    // Would show up in the result if the program ran anywhere.
    const input = {title: 'Where', code: `return 'ran-' + (40 + 2);`};
    const onOld = await onOldBox()(input);

    assert.equal(onOld.ok, false);
    assert.match(onOld.output, /older than this server and cannot run scripts/);
    assert.doesNotMatch(onOld.output, /ran-42/);

    old.close();
    old.closeAllConnections();
    const unreachable = await onOldBox()(input);

    assert.equal(unreachable.ok, false);
    assert.match(unreachable.output, /sandbox can't be reached/);
    assert.doesNotMatch(unreachable.output, /ran-42/);

    // A box asked by a server of another version runs nothing either.
    const box = await spawnBox(t, 'dying');
    const refused = await fetch(`${box.at}${BOX_SCRIPT_OPEN_PATH}`, {
      method: 'POST',
      headers: {authorization: `Bearer ${TOKEN}`},
      body: JSON.stringify({protocol: 0, start: {code: 'return 1'}}),
    });

    assert.equal(refused.status, 400);
    assert.match(await refused.text(), /nothing was run/);

    // The box dies with the script under way.
    const dying = scriptRunner(boxedSandbox(box, 'dying'))({
      title: 'Dies',
      code: `await sh('echo up > up'); await new Promise(() => {});`,
    });

    await until('the script has started on the box', () =>
      existsSync(join(box.dataDir, 'machines/dying/workspace/app/up')),
    );
    box.started.kill('SIGKILL');
    const died = await dying;

    assert.equal(died.ok, false);
    assert.match(died.output, /connection to the sandbox( box)? was lost/);
  },
);

test('a script’s messages reach only the script, and only from the workspace that started it', async t => {
  const box = await spawnBox(t, 'owned');
  const post = (workspace: string, path: string, body: unknown) =>
    fetch(`${box.at}${path}`, {
      method: 'POST',
      headers: {
        authorization: `Bearer ${TOKEN}`,
        [BOX_WORKSPACE_HEADER]: workspace,
      },
      body: JSON.stringify(body),
    });

  const unsigned = await fetch(`${box.at}${BOX_SCRIPT_OPEN_PATH}`, {
    method: 'POST',
    body: '{}',
  });

  assert.equal(unsigned.status, 401);

  // A body that isn't an object is a bad request on either route, `null` too: it has no fields to read.
  for (const path of [BOX_SCRIPT_OPEN_PATH, BOX_SCRIPT_SEND_PATH])
    for (const body of [null, [], 'text', 7]) {
      const res = await post('owner', path, body);

      assert.equal(res.status, 400, `${path} ${JSON.stringify(body)}`);
      assert.match(await res.text(), /Expected a JSON object/);
    }

  const opened = await post('owner', BOX_SCRIPT_OPEN_PATH, {
    protocol: BOX_SCRIPT_PROTOCOL,
    start: {
      code: `return await fs.read('x');`,
      timeoutMs: 10_000,
      cwd: '/',
      initialState: {},
      hasHistory: false,
      namespaces: [],
      deadlineMarginMs: 0,
      maxMessageBytes: 1024 * 1024,
    },
  });

  const stream = opened.body!.pipeThrough(new TextDecoderStream()).getReader();
  let seen = '';
  const read = async (what: RegExp) => {
    while (!what.test(seen)) seen += (await stream.read()).value ?? '';

    return what.exec(seen)!;
  };

  const scriptId = (await read(/"scriptId":"([^"]+)"/))[1]!;
  // What the program asks for comes here to be answered; the box doesn't read the file itself.
  const asked = await read(
    /"type":"rpc","id":(\d+),"target":"fs","method":"read"/,
  );

  const answer = {type: 'rpc-ok', id: Number(asked[1]), value: 'answered'};
  const send = async (workspace: string, message: unknown) =>
    (await post(workspace, BOX_SCRIPT_SEND_PATH, {scriptId, message})).status;

  assert.equal(await send('other', answer), 404);
  // Only answers and state go to a worker: nothing that would start another program in it.
  assert.equal(await send('owner', {type: 'start', payload: {code: '1'}}), 400);
  // Bytes that aren't base64 are the request's fault on either route, not the box's.
  const unreadable = {$bytes: '%'};
  assert.equal(
    await send('owner', {type: 'rpc-ok', id: 1, value: unreadable}),
    400,
  );
  assert.equal(
    (
      await post('owner', BOX_SCRIPT_OPEN_PATH, {
        protocol: BOX_SCRIPT_PROTOCOL,
        start: unreadable,
      })
    ).status,
    400,
  );
  assert.equal(await send('owner', answer), 200);
  await read(/"type":"done","result":"answered"/);
  await read(/"type":"exit","code":0/);
  assert.equal(await send('owner', answer), 404);
  await stream.cancel();
});

test('the box starts a script with whatever state the server holds, however often that uses one value', async t => {
  const box = await spawnBox(t, 'held');
  // Kept over many calls, each within what the server reads: forty lists, each holding the one before it twice.
  let doubled: unknown[] = [0];
  for (let i = 0; i < 40; i++) doubled = [doubled, doubled];

  const start = scriptWireJson({
    code: `let n = 0; for (let x = state.doubled; x.length === 2 && x[0] === x[1]; x = x[0]) n++; return n;`,
    timeoutMs: 10_000,
    cwd: '/',
    initialState: {doubled},
    hasHistory: false,
    namespaces: [],
    deadlineMarginMs: 0,
    maxMessageBytes: 1024 * 1024,
  });

  const opened = await fetch(`${box.at}${BOX_SCRIPT_OPEN_PATH}`, {
    method: 'POST',
    headers: {
      authorization: `Bearer ${TOKEN}`,
      [BOX_WORKSPACE_HEADER]: 'held',
    },
    body: `{"protocol":${BOX_SCRIPT_PROTOCOL},"start":${start}}`,
  });

  const said = await opened.text();
  assert.equal(opened.status, 200, said);
  assert.match(said, /"type":"done","result":40,/);
});

// Only the box dropping the stream ends this one, so the test is given an end of its own.
test(
  'a server that stops reading a script’s stream is not kept for without end: the box drops the stream',
  {timeout: 10_000},
  async t => {
    const scripts = boxScripts(1024 * 1024);
    let dropped = () => {};
    const drops = new Promise<void>(resolve => (dropped = resolve));
    const slow = createServer((req, res) => {
      res.on('close', dropped);
      void scripts.route(req, res, req.url ?? '', 'slow');
    });

    await new Promise<void>(resolve => slow.listen(0, '127.0.0.1', resolve));
    t.after(() => {
      slow.close();
      slow.closeAllConnections();
    });

    // Calls nobody answers, far more of them than a connection holds on its own: up to the worker's limit, 64 MiB.
    const body = JSON.stringify({
      protocol: BOX_SCRIPT_PROTOCOL,
      start: {
        code: `
          const big = 'x'.repeat(64 * 1024);
          for (let i = 0; i < 2048; i++) fs.write('f' + i, big).catch(() => {});
          await new Promise(() => {});
        `,
        timeoutMs: 60_000,
        cwd: '/',
        initialState: {},
        hasHistory: false,
        namespaces: [],
        deadlineMarginMs: 0,
        maxMessageBytes: 64 * 1024 * 1024,
      },
    });

    // A server that asks and then reads nothing.
    const server = connect((slow.address() as AddressInfo).port, '127.0.0.1');
    t.after(() => server.destroy());
    server.on('error', () => {});
    server.pause();
    server.write(
      `POST ${BOX_SCRIPT_OPEN_PATH} HTTP/1.1\r\nHost: box\r\nContent-Length: ${Buffer.byteLength(body)}\r\n\r\n${body}`,
    );

    await drops;
  },
);

/**
 * An OpenAI-compatible model whose turn runs `code` with `run_script`, once per message, then answers. `results` are
 * what the tool gave back to it.
 */
async function fakeModel(code: string) {
  const results: string[] = [];
  const model = createServer((req, res) => {
    let body = '';
    req.on('data', chunk => (body += chunk));
    req.on('end', () => {
      // What models there are is asked too, with no body.
      if (!body) return res.end(JSON.stringify({object: 'list', data: []}));

      const {tools, messages, stream} = JSON.parse(body) as {
        tools?: unknown[];
        stream?: boolean;
        messages: {role: string; content?: unknown}[];
      };

      // A thread's title is asked for in one piece.
      if (!stream) {
        res.writeHead(200, {'content-type': 'application/json'});

        return res.end(
          JSON.stringify({
            id: '1',
            object: 'chat.completion',
            created: 0,
            model: 'fake',
            choices: [
              {
                index: 0,
                message: {role: 'assistant', content: 'Title'},
                finish_reason: 'stop',
              },
            ],
          }),
        );
      }

      const last = messages.at(-1);
      if (last?.role === 'tool')
        results.push(
          typeof last.content === 'string'
            ? last.content
            : JSON.stringify(last.content),
        );

      // Asks for the script once per message, then answers its result.
      const calls = Boolean(tools) && last?.role !== 'tool';
      const delta = calls
        ? {
            tool_calls: [
              {
                index: 0,
                id: 'call_1',
                type: 'function',
                function: {
                  name: 'run_script',
                  arguments: JSON.stringify({title: 'Script', code}),
                },
              },
            ],
          }
        : {content: 'Done'};

      res.writeHead(200, {'content-type': 'text/event-stream'});
      for (const choice of [
        {index: 0, delta, finish_reason: null},
        {index: 0, delta: {}, finish_reason: calls ? 'tool_calls' : 'stop'},
      ])
        res.write(
          `data: ${JSON.stringify({id: '1', object: 'chat.completion.chunk', created: 0, model: 'fake', choices: [choice]})}\n\n`,
        );
      res.end('data: [DONE]\n\n');
    });
  });

  await new Promise<void>(done => model.listen(0, '127.0.0.1', done));

  return {
    url: `http://127.0.0.1:${(model.address() as AddressInfo).port}/v1`,
    results,
    close: () => {
      model.close();
      model.closeAllConnections();
    },
  };
}

test(
  'in box mode an agent’s script runs in the box’s process, without the server’s secrets, and its result reaches the thread',
  {timeout: 60_000},
  async t => {
    const box = await spawnBox(t, 'scripts');
    const model = await fakeModel(`
      await fs.write('note.txt', 'from the box');
      const p = ${ESCAPE};
      return {
        read: await fs.read('note.txt'),
        shell: (await sh('echo shell-$((40+2)); echo $PPID')).output.trim().split('\\n'),
        pid: p.pid,
        named: Object.keys(p.env).filter(k => /^(N8N_WERK|N8N_LOOP|ROKURA)_/.test(k)).sort(),
        env: JSON.stringify(p.env),
      };
    `);

    t.after(model.close);

    await withBoxServer(
      'scripts-server-data',
      async (server, {secretKey}) => {
        const {handlers, context: ctx} = server.host!;
        ctx.settings.update({gitToken: 'unused', policy: 'yolo'});
        await handlers.createWorkspace({
          name: 'App',
          sources: [{kind: 'repo', url: `file://${repository('scripts-app')}`}],
        });

        const workspaceId = ctx.store.activeWorkspaceId!;
        await handlers.sendMessage({text: 'Go', attachments: []});
        const threadId = ctx.store.activeThreadId!;
        await until('the script’s result is back with the model', () =>
          Boolean(model.results.length),
        );
        await until(
          'the turn is over',
          () => ctx.threads.status(threadId) === 'idle',
        );

        const {result} = JSON.parse(model.results[0]!) as {
          result: {
            read: string;
            shell: string[];
            pid: number;
            named: string[];
            env: string;
          };
        };

        // The program ran in the box's process: not this one, which is the server's.
        assert.equal(result.pid, box.started.pid);
        assert.notEqual(result.pid, process.pid);
        // Its files and commands are the box's too.
        assert.equal(result.read, 'from the box');
        assert.equal(result.shell[0], 'shell-42');
        assert.equal(Number(result.shell[1]), box.started.pid);
        const [mount] = ctx.cloud.machine(workspaceId).mounts;
        assert.ok(mount!.path.startsWith(join(box.dataDir, 'machines')));
        assert.equal(
          readFileSync(join(mount!.path, 'note.txt'), 'utf8'),
          'from the box',
        );
        // The server's key is in this process's environment (see `withBoxServer`), and not in the one the program saw.
        assert.equal(process.env.N8N_WERK_SECRET_KEY, secretKey);
        assert.ok(!result.env.includes(secretKey.slice(0, 20)));
        assert.deepEqual(result.named, [
          'N8N_WERK_BOX_TOKEN',
          'N8N_WERK_DATA_DIR',
        ]);
      },
      model.url,
      {url: box.at, dataDir: box.dataDir},
    );
  },
);

test(
  'a command in the box cannot pair itself with the server: its wrong codes cancel the live one',
  {timeout: 60_000},
  async t => {
    const box = await spawnBox(t, 'pairing');
    const warned = t.mock.method(console, 'warn', () => {});

    await withBoxServer(
      'pairing-server-data',
      async server => {
        await new Promise<void>(resolve =>
          server.http.listen(0, '127.0.0.1', resolve),
        );
        const {handlers, context: ctx} = server.host!;
        ctx.settings.update({gitToken: 'unused'});
        await handlers.createWorkspace({
          name: 'App',
          sources: [{kind: 'repo', url: `file://${repository('pairing-app')}`}],
        });

        const workspaceId = ctx.store.activeWorkspaceId!;
        const threadId = ctx.store.createThread(workspaceId, 'Guess').id;
        const {sandbox} = ctx.runtime(workspaceId, threadId);
        // A command in the box can reach the unauthenticated pairing endpoint. Send ten wrong codes, then the live one.
        const guesser = `
          const [at, code] = process.argv.slice(1);
          const statuses = [];
          for (let i = 10; i >= 0; i--) {
            const res = await fetch(at, {
              method: "POST",
              headers: {"content-type": "application/json"},
              body: JSON.stringify({
                code: String((Number(code) + i) % 1e6).padStart(6, "0"),
                name: "Box",
              }),
            });
            statuses.push(res.status);
          }
          console.log(statuses.join(" "));
        `;

        const {code} = server.devices!.newPairingCode();
        const {port} = server.http.address() as AddressInfo;
        const ran = await sandbox.exec(
          `echo $PPID; "${process.execPath}" --input-type=module -e '${guesser}' http://127.0.0.1:${port}/api/pair ${code}`,
        );

        // The guesses came from the box's process, not this one, which is the server's.
        assert.equal(Number(ran.output.split('\n')[0]), box.started.pid);
        // The tenth wrong code cancelled the live one, so the right code after them is refused like the rest.
        assert.match(ran.output, /^(403 ){10}403$/m);
        assert.deepEqual(server.devices!.list(), []);
        assert.equal(
          warned.mock.calls.filter(call =>
            /cancelled after 10 wrong guesses/.test(String(call.arguments[0])),
          ).length,
          1,
        );
      },
      undefined,
      {url: box.at, dataDir: box.dataDir},
    );
  },
);

test('deleting a workspace while a turn waits for approval leaves nothing on the box', async t => {
  const box = await spawnBox(t, 'waiting');
  const model = await fakeModel(`return await sh('rm -rf build');`);
  t.after(model.close);

  await withBoxServer(
    'waiting-server-data',
    async server => {
      const {handlers, context: ctx} = server.host!;
      ctx.settings.update({gitToken: 'unused', policy: 'ask'});
      await handlers.createWorkspace({
        name: 'App',
        sources: [{kind: 'repo', url: `file://${repository('waiting-app')}`}],
      });

      const workspaceId = ctx.store.activeWorkspaceId!;
      const folder = join(box.dataDir, 'machines', workspaceId);
      await handlers.sendMessage({text: 'Clean up', attachments: []});
      const threadId = ctx.store.activeThreadId!;
      await until(
        'the turn waits for approval',
        () => ctx.threads.status(threadId) === 'waiting',
      );

      const session = ctx.threads.liveSession(threadId)!;
      await handlers.deleteWorkspace(workspaceId);
      // The stopped turn still looks at its folders as it ends, which mustn't bring them back.
      await until('the turn is over', () => !session.running);
      await until('its folder is gone', () => !existsSync(folder));
    },
    model.url,
    {url: box.at, dataDir: box.dataDir},
  );
});

test('after Cloud is reset, a thread that already ran works on a new machine', async t => {
  const box = await spawnBox(t, 'reset');
  const model = await fakeModel(`return await sh('touch ran');`);
  t.after(model.close);

  await withBoxServer(
    'reset-server-data',
    async server => {
      const {handlers, context: ctx} = server.host!;
      ctx.settings.update({gitToken: 'unused', policy: 'yolo'});
      await handlers.createWorkspace({
        name: 'App',
        sources: [{kind: 'repo', url: `file://${repository('reset-app')}`}],
      });

      const workspaceId = ctx.store.activeWorkspaceId!;
      const ran = () =>
        existsSync(join(ctx.cloud.machine(workspaceId).mounts[0]!.path, 'ran'));

      await handlers.sendMessage({text: 'Go', attachments: []});
      const threadId = ctx.store.activeThreadId!;
      await until('the command ran', ran);
      await until(
        'the turn is over',
        () => ctx.threads.status(threadId) === 'idle',
      );

      await handlers.resetCloud(workspaceId);
      assert.equal(
        existsSync(join(box.dataDir, 'machines', workspaceId)),
        false,
      );
      await handlers.sendMessage({text: 'Again', attachments: []});
      await until('the command ran again', ran);
    },
    model.url,
    {url: box.at, dataDir: box.dataDir},
  );
});

test('bots in box mode each work in a folder of their own on the box, and need no git token', () =>
  withBoxServer('bot-server-data', async (server, {secretKey, serverData}) => {
    const {handlers, context: ctx} = server.host!;
    const make = (name: string) =>
      handlers.saveBot(null, {
        name,
        job: 'Keep notes.',
        mcpServers: [],
        policy: 'yolo',
        routines: [],
      });

    const mira = await make('Mira');
    const theo = await make('Theo');
    // Left from before the box: the server's folder of the same bot, a clone of something. It stays where it is.
    const before = join(serverData, 'bots', mira.id);
    mkdirSync(before, {recursive: true});
    git(before, 'init', '-b', 'main');
    git(
      before,
      'remote',
      'add',
      'origin',
      `file://${repository('bot-before')}`,
    );
    const sandbox = ctx.runtime(mira.workspaceId, mira.threadId).sandbox;
    const other = ctx.runtime(theo.workspaceId, theo.threadId).sandbox;
    const seen = await sandbox.exec('pwd; env; echo note > mine');
    await other.exec('echo theirs > mine');

    const folder = join(root, mira.workspaceId, 'workspace', mira.id);
    assert.ok(seen.output.startsWith(folder), seen.output);
    // Base64 can hold `+`, so the key isn't a pattern.
    assert.ok(!seen.output.includes(secretKey.slice(0, 20)), seen.output);
    assert.doesNotMatch(seen.output, /N8N_WERK/);
    assert.equal(existsSync(join(folder, '.git')), false);
    assert.equal(await sandbox.readFile('mine'), 'note\n');
    assert.equal(await other.readFile('mine'), 'theirs\n');
    assert.equal(existsSync(join(serverData, 'bots', mira.id, 'mine')), false);

    // The file browser shows the folder on the box.
    ctx.activate(mira.workspaceId, mira.threadId);
    const file = await handlers.readFile('mine');
    assert.equal(file.type === 'text' && file.text, 'note\n');

    await handlers.deleteBot(mira.id);
    await until('its folder is gone', () => !existsSync(folder));
    assert.equal(await other.readFile('mine'), 'theirs\n');
  }));

test('the file tree’s changes by hand are made in the box, for a workspace and for a bot, and never on the server’s disk', async t => {
  // A box that is a process of its own, as a container is. The two still share this computer's disk, so what is on it
  // doesn't say who made a change: what the server asks the box for does.
  const box = await spawnBox(t, 'tree-box');
  const fetched = t.mock.method(globalThis, 'fetch');
  /** The file tree's changes the box was sent since the last time this was asked. */
  const sentToBox = () => {
    const ops = fetched.mock.calls.flatMap(({arguments: [to, init]}) =>
      String(to).startsWith(`${box.at}/`)
        ? [...String(init?.body).matchAll(/"TREE_OP":"(\w+)"/g)].map(m => m[1])
        : [],
    );

    fetched.mock.resetCalls();

    return ops;
  };

  const machines = join(box.dataDir, 'machines');
  const odd = `it's "$(touch pwned)"\n-x.md`;
  const named = (under: string, name: string) =>
    execFileSync('find', [under, '-name', name], {encoding: 'utf8'});

  await withBoxServer(
    'tree-server-data',
    async (server, {serverData}) => {
      const {handlers, context: ctx} = server.host!;
      ctx.settings.update({gitToken: 'unused'});
      await handlers.createWorkspace({
        name: 'App',
        sources: [{kind: 'repo', url: `file://${repository('tree-app')}`}],
      });

      const workspaceId = ctx.store.activeWorkspaceId!;
      const threadId = ctx.store.createThread(workspaceId, 'Files').id;
      const bot = await handlers.saveBot(null, {
        name: 'Mira',
        job: 'Keep notes.',
        mcpServers: [],
        policy: 'yolo',
        routines: [],
      });

      // Bots too are in the cloud to the app here, whichever disk their folder is on.
      const scope = () =>
        fileTreeScope({
          placement: 'cloud',
          workspaceId: ctx.store.activeWorkspaceId!,
          worktreeId: null,
          threadId: ctx.store.activeThreadId,
        });

      /** Makes each of the four changes in the folder the tree shows, and returns that folder's name. */
      const changeAll = async () => {
        const top = (await handlers.listDir(''))[0]!.name;
        await handlers.createEntry(`${top}/notes/${odd}`, 'file', scope());
        await handlers.createEntry(`${top}/drafts`, 'folder', scope());
        await handlers.renamePath(
          `${top}/notes/${odd}`,
          `${top}/drafts/${odd}`,
          scope(),
        );

        assert.equal(
          await handlers.duplicatePath(`${top}/drafts/${odd}`, scope()),
          `${top}/drafts/it's "$(touch pwned)"\n-x copy.md`,
        );

        await handlers.deletePath(`${top}/notes`, scope());
        await assert.rejects(
          async () => handlers.createEntry(`${top}/drafts`, 'folder', scope()),
          /already exists/,
        );

        assert.deepEqual(sentToBox(), [
          'create',
          'create',
          'rename',
          'duplicate',
          'delete',
          'create',
        ]);

        assert.deepEqual(
          (await handlers.listDir(`${top}/drafts`)).map(e => e.name).sort(),
          [`it's "$(touch pwned)"\n-x copy.md`, odd].sort(),
        );

        // A new file saved from the editor is made there by a command too.
        assert.deepEqual(
          await handlers.saveFile(`${top}/saved.md`, 'saved', null),
          {saved: true},
        );

        return top;
      };

      const onBox = (folder: string) => {
        assert.equal(readFileSync(join(folder, 'saved.md'), 'utf8'), 'saved');
        assert.deepEqual(
          readdirSync(join(folder, 'drafts')).sort(),
          [`it's "$(touch pwned)"\n-x copy.md`, odd].sort(),
        );

        assert.equal(existsSync(join(folder, 'notes')), false);
      };

      ctx.activate(workspaceId, threadId);
      const app = join(machines, workspaceId, 'workspace', await changeAll());
      onBox(app);

      // The same for a bot, whose folder the box holds too.
      ctx.activate(bot.workspaceId, bot.threadId);
      const top = await changeAll();
      assert.equal(top, bot.id);
      const botFolder = join(machines, bot.workspaceId, 'workspace', bot.id);
      onBox(botFolder);

      // The box holds every workspace's folder: a link in the bot's to the other workspace's, or to the box's own
      // data, lets a client change nothing there.
      symlinkSync(app, join(botFolder, 'theirs'));
      symlinkSync(box.dataDir, join(botFolder, 'box'));

      for (const link of ['theirs', 'box']) {
        await assert.rejects(
          async () =>
            handlers.createEntry(`${top}/${link}/new.txt`, 'file', scope()),
          /isn't in this project/,
        );

        await assert.rejects(
          async () =>
            handlers.renamePath(
              `${top}/drafts/${odd}`,
              `${top}/${link}/x`,
              scope(),
            ),
          /isn't in this project/,
        );

        await assert.rejects(
          async () => handlers.deletePath(`${top}/${link}/drafts`, scope()),
          /isn't in this project/,
        );

        // It is the box that follows the links and refuses.
        assert.deepEqual(sentToBox(), ['create', 'rename', 'delete']);
      }

      await assert.rejects(
        async () => handlers.deletePath(`${top}/../../${workspaceId}`, scope()),
        /isn't in this project/,
      );

      onBox(app);
      onBox(botFolder);
      assert.equal(named(box.dataDir, 'new.txt'), '');

      // None of it was done by the server, or on its disk; and nothing a name said was run on either side.
      assert.equal(named(serverData, 'drafts'), '');
      assert.equal(named(serverData, 'saved.md'), '');
      assert.equal(existsSync(join(serverData, 'machines')), false);
      assert.equal(
        existsSync(join(serverData, 'bots', bot.id, 'drafts')),
        false,
      );

      assert.equal(named(dir, 'pwned'), '');
    },
    undefined,
    {url: box.at, dataDir: box.dataDir},
  );
});
