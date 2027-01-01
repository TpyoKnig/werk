import assert from 'node:assert/strict';
import {mkdirSync, mkdtempSync, realpathSync, rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {test} from 'node:test';
import {crc32, deflateSync} from 'node:zlib';

import {readConfig, serverEnv} from '../src/env.ts';

// The two places a server runs commands itself: a bot's folder on any server, a workspace's with a folder root.
for (const kind of ['bot', 'folder workspace'] as const)
  test(`a ${kind}'s commands on the server don't see its secrets`, async () => {
    const dir = mkdtempSync(join(tmpdir(), 'n8n-werk-command-env-'));
    const dataDir = join(dir, 'data');
    const foldersRoot = join(dir, 'workspaces');
    const folder =
      kind === 'bot'
        ? join(dataDir, 'bots', 'bot-1')
        : join(foldersRoot, 'notes');

    mkdirSync(folder, {recursive: true});
    const secretKey = Buffer.alloc(32).toString('base64');
    const secrets = {
      N8N_WERK_SECRET_KEY: secretKey,
      N8N_WERK_DATABASE_URL: 'postgres://u:database-password@db/werk',
      GOOGLE_CLIENT_SECRET: 'google-secret',
    };

    const before = {...process.env};
    Object.assign(process.env, secrets);

    try {
      const sandbox = serverEnv({
        dataDir,
        secretKey,
        ...(kind === 'folder workspace' && {foldersRoot}),
      }).sandboxes({
        mounts: [{name: 'work', path: folder}],
        allowNetwork: false,
      });

      // Both ways a sandbox starts a process: a shell command, and a program such as git or rg. Not `env`: Windows
      // has none, and a sandbox runs there too.
      const outputs = [
        (await sandbox.exec('node -p process.env')).output,
        (await sandbox.run('node', ['-p', 'process.env'], {cwd: folder}))
          .stdout,
      ];

      for (const output of outputs) {
        for (const value of Object.values(secrets))
          assert.ok(!output.includes(value), `leaked ${value}`);
        // Windows spells the first `Path`, and has `USERPROFILE` for the second.
        assert.match(output, /\bPATH: /i);
        assert.match(output, /\b(HOME|USERPROFILE): /i);
      }
    } finally {
      for (const name of Object.keys(secrets))
        if (before[name] === undefined) delete process.env[name];
        else process.env[name] = before[name];
      rmSync(dir, {recursive: true, force: true});
    }
  });

test('commands on the server get the variables N8N_WERK_COMMAND_ENV names, and no others', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'n8n-werk-command-env-'));
  const dataDir = join(dir, 'data');
  const foldersRoot = join(dir, 'workspaces');
  const bot = join(dataDir, 'bots', 'bot-1');
  const notes = join(foldersRoot, 'notes');
  mkdirSync(bot, {recursive: true});
  mkdirSync(notes, {recursive: true});
  const previousToken = process.env.WERK_TEST_TOKEN;
  process.env.WERK_TEST_TOKEN = 'unlisted-token';

  try {
    const config = readConfig({
      N8N_WERK_SECRET_KEY: Buffer.alloc(32).toString('base64'),
      N8N_WERK_DATA_DIR: dataDir,
      N8N_WERK_COMMAND_ENV: 'WERK_TEST_PROXY',
      WERK_TEST_PROXY: 'http://proxy:3128',
    });

    // A bot's folder on any server, and a workspace's on one with a folder root.
    for (const [folder, root] of [
      [bot, undefined],
      [notes, foldersRoot],
    ] as const) {
      const sandbox = serverEnv({...config, foldersRoot: root}).sandboxes({
        mounts: [{name: 'work', path: folder}],
        allowNetwork: false,
      });

      for (const output of [
        (await sandbox.exec('node -p process.env')).output,
        (await sandbox.run('node', ['-p', 'process.env'], {cwd: folder}))
          .stdout,
      ]) {
        assert.match(output, /\bWERK_TEST_PROXY: 'http:\/\/proxy:3128'/);
        assert.doesNotMatch(output, /unlisted-token/);
        assert.match(output, /\bPATH: /i);
      }
    }
  } finally {
    if (previousToken === undefined) delete process.env.WERK_TEST_TOKEN;
    else process.env.WERK_TEST_TOKEN = previousToken;
    rmSync(dir, {recursive: true, force: true});
  }
});

test('readConfig takes N8N_WERK_COMMAND_ENV as names to let through, never its own settings or API keys', () => {
  const key = {N8N_WERK_SECRET_KEY: 'k'};

  assert.equal(readConfig(key).commandEnv, undefined);
  // Names that aren't set have nothing to pass on.
  assert.deepEqual(
    readConfig({
      ...key,
      N8N_WERK_COMMAND_ENV: ' HTTPS_PROXY, NO_PROXY ,,SSL_CERT_FILE',
      HTTPS_PROXY: 'http://proxy:3128',
      NO_PROXY: 'localhost',
      NPM_TOKEN: 'unlisted',
    }).commandEnv,
    {HTTPS_PROXY: 'http://proxy:3128', NO_PROXY: 'localhost'},
  );

  assert.deepEqual(
    readConfig({
      N8N_LOOP_SECRET_KEY: 'k',
      N8N_LOOP_COMMAND_ENV: 'TZ',
      TZ: 'UTC',
    }).commandEnv,
    {TZ: 'UTC'},
  );

  // What every object has under these names is not a variable.
  assert.deepEqual(
    readConfig({...key, N8N_WERK_COMMAND_ENV: 'toString,constructor'})
      .commandEnv,
    {},
  );

  for (const name of [
    'N8N_WERK_SECRET_KEY',
    'n8n_werk_database_url',
    'N8N_LOOP_SECRET_KEY',
    'ROKURA_SECRET_KEY',
    'DAYTONA_API_KEY',
    'OPENAI_API_KEY',
    'GOOGLE_CLIENT_SECRET',
    'MCP_OAUTH_CLIENTS',
  ])
    assert.throws(
      () => readConfig({...key, N8N_WERK_COMMAND_ENV: `HTTPS_PROXY,${name}`}),
      new RegExp(`N8N_WERK_COMMAND_ENV can't let ${name} through`),
    );

  for (const name of ['HTTPS-PROXY', 'A=B', '1ST', 'TWO WORDS', '*'])
    assert.throws(
      () => readConfig({...key, N8N_WERK_COMMAND_ENV: name}),
      (err: Error) =>
        err.message.startsWith('N8N_WERK_COMMAND_ENV takes variable names') &&
        err.message.includes(`"${name}"`),
    );
});

test('readConfig prefers N8N_WERK_* and falls back to legacy N8N_LOOP_* and ROKURA_*', () => {
  const fromWerk = readConfig({
    N8N_WERK_SECRET_KEY: 'werk-secret',
    N8N_LOOP_SECRET_KEY: 'loop-secret',
    N8N_WERK_PORT: '5001',
    N8N_LOOP_PORT: '5002',
  });

  assert.equal(fromWerk.secretKey, 'werk-secret');
  assert.equal(fromWerk.port, 5001);

  const fromLoop = readConfig({
    N8N_LOOP_SECRET_KEY: 'loop-secret',
    N8N_LOOP_PORT: '5002',
    N8N_LOOP_HOST: '0.0.0.0',
  });

  assert.equal(fromLoop.secretKey, 'loop-secret');
  assert.equal(fromLoop.port, 5002);
  assert.equal(fromLoop.host, '0.0.0.0');

  const fromRokura = readConfig({
    ROKURA_SECRET_KEY: 'rokura-secret',
  });

  assert.equal(fromRokura.secretKey, 'rokura-secret');
});

test('defaultDataDir falls back to legacy ~/.n8n-loop-server when ~/.n8n-werk-server does not exist', () => {
  const fakeHome = mkdtempSync(join(tmpdir(), 'n8n-werk-env-test-'));
  const prevHome = process.env.HOME;

  try {
    process.env.HOME = fakeHome;

    // Fresh user -> ~/.n8n-werk-server
    assert.equal(
      readConfig({N8N_WERK_SECRET_KEY: 'k'}).dataDir,
      join(fakeHome, '.n8n-werk-server'),
    );

    // Existing n8n Loop server user -> keeps ~/.n8n-loop-server
    const legacyLoop = join(fakeHome, '.n8n-loop-server');
    mkdirSync(legacyLoop);
    assert.equal(readConfig({N8N_WERK_SECRET_KEY: 'k'}).dataDir, legacyLoop);

    // Once ~/.n8n-werk-server exists -> prefers it
    const werkDir = join(fakeHome, '.n8n-werk-server');
    mkdirSync(werkDir);
    assert.equal(readConfig({N8N_WERK_SECRET_KEY: 'k'}).dataDir, werkDir);
  } finally {
    process.env.HOME = prevHome;
    rmSync(fakeHome, {recursive: true, force: true});
  }
});

test('Dockerfile ENV defaults allow Cloud Run PORT, N8N_LOOP_*, and N8N_WERK_* overrides', () => {
  // Mirrors apps/server/Dockerfile baked ENV (N8N_LOOP_PORT intentionally omitted).
  const imageDefaults = {
    N8N_LOOP_DATA_DIR: '/data',
    N8N_LOOP_WEB_DIR: '/app/apps/desktop/out/web',
    N8N_LOOP_HOST: '0.0.0.0',
  };

  // 1. Cloud Run with default PORT=8080 and legacy N8N_LOOP_DATA_DIR override
  const cloudRunDefault = readConfig({
    ...imageDefaults,
    PORT: '8080',
    N8N_LOOP_DATA_DIR: '/tmp/n8n-loop-data',
    N8N_LOOP_SECRET_KEY: 'loop-secret',
  });

  assert.equal(cloudRunDefault.port, 8080);
  assert.equal(cloudRunDefault.dataDir, '/tmp/n8n-loop-data');
  assert.equal(cloudRunDefault.host, '0.0.0.0');

  // 2. Cloud Run / self-hosted with N8N_WERK_* overrides
  const werkOverride = readConfig({
    ...imageDefaults,
    PORT: '8080',
    N8N_WERK_DATA_DIR: '/tmp/n8n-werk-data',
    N8N_WERK_PORT: '6000',
    N8N_WERK_SECRET_KEY: 'werk-secret',
  });

  assert.equal(werkOverride.port, 6000);
  assert.equal(werkOverride.dataDir, '/tmp/n8n-werk-data');

  // 3. Self-hosted Docker with no port env defaults to 4317 and /data
  const selfHostedDefault = readConfig({
    ...imageDefaults,
    N8N_LOOP_SECRET_KEY: 'loop-secret',
  });

  assert.equal(selfHostedDefault.port, 4317);
  assert.equal(selfHostedDefault.dataDir, '/data');

  // 4. Explicit N8N_LOOP_PORT overrides PORT
  const explicitLoopPort = readConfig({
    ...imageDefaults,
    PORT: '8080',
    N8N_LOOP_PORT: '5000',
    N8N_LOOP_SECRET_KEY: 'loop-secret',
  });

  assert.equal(explicitLoopPort.port, 5000);
});

test("serverEnv marks one person's server as their own machine, but not an accounts server", () => {
  const config = {
    dataDir: '/tmp/werk-env-test',
    secretKey: Buffer.alloc(32, 1).toString('base64'),
  };

  assert.equal(serverEnv(config).ownMachine, true);
  assert.equal(
    serverEnv(config, undefined, undefined, 'acct_1').ownMachine,
    false,
  );
});

test("readConfig takes N8N_WERK_FOLDERS as a real, existing folder, on one person's server only", () => {
  const dir = mkdtempSync(join(tmpdir(), 'n8n-werk-folders-'));

  try {
    const root = join(dir, 'workspaces');
    mkdirSync(root);
    const key = {N8N_WERK_SECRET_KEY: 'k'};

    assert.equal(readConfig(key).foldersRoot, undefined);
    assert.equal(
      readConfig({...key, N8N_WERK_FOLDERS: root}).foldersRoot,
      realpathSync(root),
    );

    assert.throws(
      () => readConfig({...key, N8N_WERK_FOLDERS: join(dir, 'missing')}),
      /must be an existing folder/,
    );

    assert.throws(
      () =>
        readConfig({
          ...key,
          N8N_WERK_FOLDERS: root,
          N8N_WERK_DATABASE_URL: 'postgres://x',
        }),
      /one person's server/,
    );

    const dataDir = join(dir, 'data');
    mkdirSync(dataDir);
    const nestedInRoot = join(root, 'nested-data');
    mkdirSync(nestedInRoot);
    const nestedInData = join(dataDir, 'nested-workspaces');
    mkdirSync(nestedInData);

    assert.throws(
      () =>
        readConfig({
          ...key,
          N8N_WERK_DATA_DIR: dataDir,
          N8N_WERK_FOLDERS: dataDir,
        }),
      /overlap the server data folder/,
    );

    assert.throws(
      () =>
        readConfig({
          ...key,
          N8N_WERK_DATA_DIR: nestedInRoot,
          N8N_WERK_FOLDERS: root,
        }),
      /overlap the server data folder/,
    );

    assert.throws(
      () =>
        readConfig({
          ...key,
          N8N_WERK_DATA_DIR: dataDir,
          N8N_WERK_FOLDERS: nestedInData,
        }),
      /overlap the server data folder/,
    );
  } finally {
    rmSync(dir, {recursive: true, force: true});
  }
});

/** A gray PNG of this size, made without the image library the server uses. */
function grayPng(width: number, height: number): Buffer {
  const chunk = (type: string, data: Buffer) => {
    const body = Buffer.concat([Buffer.from(type, 'latin1'), data]);
    const out = Buffer.alloc(body.length + 8);
    out.writeUInt32BE(data.length, 0);
    body.copy(out, 4);
    out.writeUInt32BE(crc32(body), body.length + 4);

    return out;
  };

  const header = Buffer.alloc(13);
  header.writeUInt32BE(width, 0);
  header.writeUInt32BE(height, 4);
  header[8] = 8;

  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    chunk('IHDR', header),
    chunk('IDAT', deflateSync(Buffer.alloc((width + 1) * height))),
    chunk('IEND', Buffer.alloc(0)),
  ]);
}

test('serverEnv shrinks a large image to what the model takes', async () => {
  const {images} = serverEnv({
    dataDir: tmpdir(),
    secretKey: Buffer.alloc(32).toString('base64'),
  });

  const out = await images.downscale(grayPng(2080, 3220), 'image/png', {
    edge: 1568,
    maxBytes: 400 * 1024,
  });

  // A PNG's width and height follow its signature and first chunk's header.
  assert.equal(out.mediaType, 'image/png');
  assert.deepEqual(
    [out.bytes.readUInt32BE(16), out.bytes.readUInt32BE(20)],
    [1013, 1568],
  );
});
