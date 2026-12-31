import assert from 'node:assert/strict';
import {mkdirSync, mkdtempSync, realpathSync, rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {test} from 'node:test';
import {crc32, deflateSync} from 'node:zlib';

import {readConfig, serverEnv} from '../src/env.ts';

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

test("serverEnv keeps Claude Code's sign-in in the data folder of one person's server, and offers none to an account", () => {
  const config = {
    dataDir: '/tmp/werk-env-test',
    secretKey: Buffer.alloc(32, 1).toString('base64'),
  };

  assert.equal(
    serverEnv(config).claudeConfigDir,
    join(config.dataDir, 'claude-code'),
  );

  assert.equal(
    serverEnv(config, undefined, undefined, 'acct_1').claudeConfigDir,
    undefined,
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
