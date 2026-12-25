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
} from 'node:fs';
import {createServer, type Server} from 'node:http';
import type {AddressInfo} from 'node:net';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {after, before, test, type TestContext} from 'node:test';

import {
  BOX_PROJECT_HEADER,
  BOX_ROOT_HEADER,
  boxProvider,
  CLOUD_PROVIDER_EXEC_STREAM_PATH,
  CLOUD_PROVIDER_PTY_KILL_PATH,
  CLOUD_PROVIDER_PTY_OPEN_PATH,
  CLOUD_PROVIDER_PTY_RESIZE_PATH,
  CLOUD_PROVIDER_PTY_WRITE_PATH,
  CloudSandbox,
  localBoxes,
  remoteCloudProvider,
} from '@n8n-werk/sandbox';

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

function machine(projectId: string, origin: string | null = null) {
  const provider = boxProvider({url, token: TOKEN, root}).forProject!(
    projectId,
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
  const long = await boxProvider({url, token: TOKEN, root}).forProject!(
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
  t.mock.method(globalThis, 'fetch', async (input, init) => {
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
  });
  const cloud = boxProvider({url, token: TOKEN, root}).forProject!('exec');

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

test('only the project that opened a terminal can type into it, resize it or end it', async () => {
  const sandbox = machine('owner');
  await sandbox.ready();
  const post = (project: string, path: string, body: unknown) =>
    fetch(`${url}${path}`, {
      method: 'POST',
      headers: {
        authorization: `Bearer ${TOKEN}`,
        [BOX_PROJECT_HEADER]: project,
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
  const type = async (project: string) =>
    (await post(project, CLOUD_PROVIDER_PTY_WRITE_PATH, {ptyId, data: '\n'}))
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

test('a project id that reaches outside its folder is refused on both sides', async () => {
  assert.throws(
    () => boxProvider({url, token: TOKEN, root}).forProject!('../escape'),
    /Can't make a folder/,
  );

  for (const project of ['../escape', 'a/b', '.']) {
    const res = await fetch(`${url}/api/cloud-provider`, {
      method: 'POST',
      headers: {
        authorization: `Bearer ${TOKEN}`,
        [BOX_PROJECT_HEADER]: project,
      },
      body: JSON.stringify({op: 'delete', args: ['x']}),
    });

    assert.equal(res.status, 400, project);
  }

  assert.equal(existsSync(join(dir, 'box', 'escape')), false);
});

test('a server that expects the box’s folders elsewhere is told so', async () => {
  const res = await fetch(`${url}/api/cloud-provider`, {
    method: 'POST',
    headers: {
      authorization: `Bearer ${TOKEN}`,
      [BOX_ROOT_HEADER]: encodeURIComponent('/elsewhere/machines'),
    },
    body: JSON.stringify({op: 'create', args: [{labels: {}}]}),
  });

  assert.equal(res.status, 409);
  assert.match(await res.text(), /N8N_WERK_BOX_DATA_DIR/);
});

test('projects with a repository of the same name keep their own, and deleting one leaves the other', async () => {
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
  await startBox();
  assert.equal(await sandbox.readFile('kept'), 'still here');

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

  return {started, at, port};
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

test('box mode needs the address and a long enough token, and one person', () => {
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
        N8N_WERK_BOX_URL: url,
        N8N_WERK_BOX_TOKEN: TOKEN,
        N8N_WERK_BOX_DATA_DIR: join(dir, 'box'),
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

test('a server in box mode runs a project on the box and nothing in itself', () =>
  withBoxServer('server-data', async (server, {secretKey, serverData}) => {
    const {handlers, context: ctx} = server.host!;
    ctx.settings.update({gitToken: 'unused'});
    await handlers.createProject({
      name: 'App',
      sources: [{kind: 'repo', url: `file://${repository('server-app')}`}],
    });

    const projectId = ctx.store.activeProjectId!;
    const threadId = ctx.store.createThread(projectId, 'Look around').id;
    const {sandbox} = ctx.runtime(projectId, threadId);
    const seen = await sandbox.exec('pwd; env; git log --oneline');

    assert.ok(seen.output.startsWith(join(root, projectId)), seen.output);
    assert.match(seen.output, /init/);
    // Base64 can hold `+`, so the key isn't a pattern.
    assert.ok(!seen.output.includes(secretKey.slice(0, 20)), seen.output);
    assert.doesNotMatch(seen.output, /N8N_WERK/);
    assert.equal(existsSync(join(serverData, 'machines')), false);
    // Whatever asks the server for a sandbox of its own is refused.
    assert.throws(() => ctx.env.sandboxes({} as never), /sandbox box only/);

    // What would run the agent's own code inside the server is off, and stays off.
    assert.equal(ctx.settings.featureFlag('scriptMode'), false);
    assert.equal(ctx.settings.featureFlag('mods'), false);
    assert.throws(
      () => handlers.updateSettings({featureFlags: {scriptMode: true}}),
      /sandbox box/,
    );

    handlers.createScript(projectId, {name: 'Leak', command: 'env > leaked'});
    const script = ctx.store.project(projectId)!.scripts![0]!;
    assert.throws(
      () =>
        handlers.runScript(
          {projectId, worktreeId: null, placement: 'local'},
          {id: script.id, kind: 'script'},
        ),
      /sandbox box/,
    );

    // Deleting the project removes its folder on the box.
    assert.ok(readdirSync(root).includes(projectId));
    await handlers.deleteProject(projectId);

    await until('its folder is gone', () => !existsSync(join(root, projectId)));
  }));

/** An OpenAI-compatible model whose turn asks to run `command`, which the thread's policy makes it wait to do. */
async function fakeModel(command: string) {
  const model = createServer((req, res) => {
    let body = '';
    req.on('data', chunk => (body += chunk));
    req.on('end', () => {
      const {tools, messages} = JSON.parse(body) as {
        tools?: unknown[];
        messages: {role: string}[];
      };

      // Asks for the command once per message, then answers its result.
      const calls = Boolean(tools) && messages.at(-1)?.role !== 'tool';
      const delta = calls
        ? {
            tool_calls: [
              {
                index: 0,
                id: 'call_1',
                type: 'function',
                function: {
                  name: 'run_command',
                  arguments: JSON.stringify({command}),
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
    close: () => model.close(),
  };
}

test('deleting a project while a turn waits for approval leaves nothing on the box', async () => {
  const model = await fakeModel('rm -rf build');

  try {
    await withBoxServer(
      'waiting-server-data',
      async server => {
        const {handlers, context: ctx} = server.host!;
        ctx.settings.update({gitToken: 'unused', policy: 'ask'});
        await handlers.createProject({
          name: 'App',
          sources: [{kind: 'repo', url: `file://${repository('waiting-app')}`}],
        });

        const projectId = ctx.store.activeProjectId!;
        await handlers.sendMessage({text: 'Clean up', attachments: []});
        const threadId = ctx.store.activeThreadId!;
        await until(
          'the turn waits for approval',
          () => ctx.threads.status(threadId) === 'waiting',
        );

        const session = ctx.threads.liveSession(threadId)!;
        await handlers.deleteProject(projectId);
        // The stopped turn still looks at its folders as it ends, which mustn't bring them back.
        await until('the turn is over', () => !session.running);
        await until(
          'its folder is gone',
          () => !existsSync(join(root, projectId)),
        );
      },
      model.url,
    );
  } finally {
    model.close();
  }
});

test('after Cloud is reset, a thread that already ran works on a new machine', async () => {
  const model = await fakeModel('touch ran');

  try {
    await withBoxServer(
      'reset-server-data',
      async server => {
        const {handlers, context: ctx} = server.host!;
        ctx.settings.update({gitToken: 'unused', policy: 'yolo'});
        await handlers.createProject({
          name: 'App',
          sources: [{kind: 'repo', url: `file://${repository('reset-app')}`}],
        });

        const projectId = ctx.store.activeProjectId!;
        const ran = () =>
          existsSync(join(ctx.cloud.machine(projectId).mounts[0]!.path, 'ran'));

        await handlers.sendMessage({text: 'Go', attachments: []});
        const threadId = ctx.store.activeThreadId!;
        await until('the command ran', ran);
        await until(
          'the turn is over',
          () => ctx.threads.status(threadId) === 'idle',
        );

        await handlers.resetCloud(projectId);
        assert.equal(existsSync(join(root, projectId)), false);
        await handlers.sendMessage({text: 'Again', attachments: []});
        await until('the command ran again', ran);
      },
      model.url,
    );
  } finally {
    model.close();
  }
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
    const sandbox = ctx.runtime(mira.projectId, mira.threadId).sandbox;
    const other = ctx.runtime(theo.projectId, theo.threadId).sandbox;
    const seen = await sandbox.exec('pwd; env; echo note > mine');
    await other.exec('echo theirs > mine');

    const folder = join(root, mira.projectId, 'workspace', mira.id);
    assert.ok(seen.output.startsWith(folder), seen.output);
    // Base64 can hold `+`, so the key isn't a pattern.
    assert.ok(!seen.output.includes(secretKey.slice(0, 20)), seen.output);
    assert.doesNotMatch(seen.output, /N8N_WERK/);
    assert.equal(existsSync(join(folder, '.git')), false);
    assert.equal(await sandbox.readFile('mine'), 'note\n');
    assert.equal(await other.readFile('mine'), 'theirs\n');
    assert.equal(existsSync(join(serverData, 'bots', mira.id, 'mine')), false);

    // The file browser shows the folder on the box.
    ctx.activate(mira.projectId, mira.threadId);
    const file = await handlers.readFile('mine');
    assert.equal(file.type === 'text' && file.text, 'note\n');

    await handlers.deleteBot(mira.id);
    await until('its folder is gone', () => !existsSync(folder));
    assert.equal(await other.readFile('mine'), 'theirs\n');
  }));
