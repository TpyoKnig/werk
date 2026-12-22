import assert from 'node:assert/strict';
import {spawnSync} from 'node:child_process';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import {createServer} from 'node:net';
import {tmpdir, uptime} from 'node:os';
import {join} from 'node:path';
import {test} from 'node:test';

import {bootHost, keychainCipher, serveHostSocket} from '@n8n-werk/host';
import {nodeShell} from '@n8n-werk/host/node';

import {cliEdge, connectHost} from '../src/host/connect.ts';
import {resolveDataDir, signedInAccount} from '../src/host/data-dir.ts';

// Hosts booted here must not read the user's home: MCP servers, themes, the Personal folder.
const home = realpathSync(mkdtempSync(join(tmpdir(), 'loop-cli-home-')));
process.env.HOME = home;
process.env.N8N_LOOP_HOME = join(home, '.n8n-loop');

const tempDir = () => realpathSync(mkdtempSync(join(tmpdir(), 'loop-cli-')));
const env = {} as NodeJS.ProcessEnv;

/** A lock as `tryLockDataDir` writes it, naming `pid`. */
function lockAs(dataDir: string, pid: number): void {
  const boot = Math.round((Date.now() / 1000 - uptime()) / 60);
  writeFileSync(join(dataDir, 'host.lock'), JSON.stringify({pid, boot}));
}

test('the data folder: flag, then LOOP_DATA_DIR, then the app’s', () => {
  const home = '/home/me';

  assert.equal(
    resolveDataDir({flag: 'data', env: {LOOP_DATA_DIR: '/env'}, cwd: '/work'}),
    '/work/data',
  );

  assert.equal(
    resolveDataDir({env: {LOOP_DATA_DIR: 'rel'}, cwd: '/work'}),
    '/work/rel',
  );

  assert.equal(
    resolveDataDir({env: {}, platform: 'darwin', home}),
    '/home/me/Library/Application Support/n8n Werk',
  );

  assert.equal(
    resolveDataDir({env: {}, platform: 'linux', home}),
    '/home/me/.local/share/n8n-werk',
  );

  assert.equal(
    resolveDataDir({env: {XDG_DATA_HOME: '/xdg'}, platform: 'linux', home}),
    '/xdg/n8n-werk',
  );

  // Existing n8n Loop installs stay in place when n8n Werk does not exist yet.
  const existingHome = tempDir();
  mkdirSync(join(existingHome, 'Library', 'Application Support', 'n8n Loop'), {
    recursive: true,
  });

  assert.equal(
    resolveDataDir({env: {}, platform: 'darwin', home: existingHome}),
    join(existingHome, 'Library', 'Application Support', 'n8n Loop'),
  );

  // An empty/stub n8n Werk dir does not shadow a populated n8n Loop dir.
  const stubHome = tempDir();
  mkdirSync(
    join(stubHome, 'Library', 'Application Support', 'n8n Werk', 'Cache'),
    {recursive: true},
  );

  mkdirSync(join(stubHome, 'Library', 'Application Support', 'n8n Loop'), {
    recursive: true,
  });

  writeFileSync(
    join(
      stubHome,
      'Library',
      'Application Support',
      'n8n Loop',
      'workspace.json',
    ),
    '{}',
  );

  assert.equal(
    resolveDataDir({env: {}, platform: 'darwin', home: stubHome}),
    join(stubHome, 'Library', 'Application Support', 'n8n Loop'),
  );
});

test('a saved terminal command survives an empty Werk profile', () => {
  const home = tempDir();
  const base = join(home, '.local', 'share');
  const legacy = join(base, 'n8n-loop');
  mkdirSync(legacy, {recursive: true});
  mkdirSync(join(base, 'n8n-werk'));
  writeFileSync(
    join(legacy, 'terminal-config.json'),
    JSON.stringify({startupCommand: 'source ~/.config/loop.zsh'}),
  );

  assert.equal(resolveDataDir({env, platform: 'linux', home}), legacy);
});

test('the account: the app’s plain session once synced, else the one loop login saves', () => {
  const dir = tempDir();
  assert.equal(signedInAccount(dir), undefined);

  const appSession = (plain: object) =>
    writeFileSync(
      join(dir, 'account-session.json'),
      JSON.stringify({serverUrl: 'https://a', ...plain}),
    );

  appSession({encrypted: 'c2VjcmV0'});
  assert.equal(signedInAccount(dir), undefined, 'safeStorage is the app’s');

  appSession({plain: {serverUrl: 'https://a', token: 't', synced: false}});
  assert.equal(signedInAccount(dir), undefined, 'not synced yet');

  writeFileSync(
    join(dir, 'cli-session.json'),
    JSON.stringify({serverUrl: 'https://cli', token: 'c'}),
  );

  assert.deepEqual(signedInAccount(dir), {
    serverUrl: 'https://cli',
    token: 'c',
  });

  appSession({plain: {serverUrl: 'https://a', token: 't', synced: true}});
  assert.deepEqual(signedInAccount(dir), {serverUrl: 'https://a', token: 't'});
});

test('loop boots a host on a free folder, and a second connect attaches over host.sock', async () => {
  const dataDir = tempDir();
  const first = await connectHost({dataDir, env, loadCatalog: false});
  assert.equal(first.mode, 'booted');
  assert.equal(
    JSON.parse(readFileSync(join(dataDir, 'host.lock'), 'utf8')).pid,
    process.pid,
  );

  assert.equal(statSync(join(dataDir, 'host.sock')).mode & 0o777, 0o600);

  const second = await connectHost({dataDir, env});
  assert.equal(second.mode, 'attached');

  const changed = new Promise<void>(resolve => {
    const off = second.client.on('workspaceChanged', () => {
      off();
      resolve();
    });
  });

  const work = join(dataDir, 'project');
  mkdirSync(work);
  await first.client.invoke('createProject', {
    name: 'demo',
    sources: [{kind: 'folder', path: work}],
  });

  await changed;
  const workspace = await second.client.invoke('getWorkspace');
  assert.ok(workspace.projects.some(p => p.name === 'demo'));

  await second.close();
  await first.close();
  assert.equal(existsSync(join(dataDir, 'host.lock')), false);
  assert.equal(existsSync(join(dataDir, 'host.sock')), false);
});

test('a lock and socket left by a dead loop are taken over', async () => {
  const dataDir = tempDir();
  const {pid} = spawnSync('true');
  assert.ok(pid);
  lockAs(dataDir, pid);
  writeFileSync(join(dataDir, 'host.sock'), '');

  const loop = await connectHost({dataDir, env, loadCatalog: false});
  assert.equal(loop.mode, 'booted');
  assert.equal(statSync(join(dataDir, 'host.sock')).isSocket(), true);
  await loop.close();
});

test('a live holder that does not serve host.sock is reported', async () => {
  const dataDir = tempDir();
  lockAs(dataDir, process.ppid);

  await assert.rejects(
    connectHost({dataDir, env, waitMs: 300}),
    new RegExp(
      `process ${process.ppid}\\) is using .* doesn't answer on host.sock`,
    ),
  );
});

test('attaching to a host of another version says which side to update', async () => {
  const dataDir = tempDir();
  lockAs(dataDir, process.ppid);

  for (const [hello, side] of [
    [{version: 1, minClient: 1}, /Update the app/],
    [{version: 99, minClient: 99}, /Update werk/],
  ] as const) {
    const server = createServer(socket =>
      socket.write(
        `${JSON.stringify({t: 'push', name: 'hostHello', payload: hello})}\n`,
      ),
    );

    await new Promise<void>(resolve =>
      server.listen(join(dataDir, 'host.sock'), resolve),
    );

    await assert.rejects(connectHost({dataDir, env}), side);
    await new Promise(resolve => server.close(resolve));
  }
});

/** A data folder the desktop app left with one API key, encrypted with the key it keeps in the OS keychain. */
function keychainFolder() {
  const dataDir = tempDir();
  const cipher = keychainCipher(Buffer.alloc(32, 7));
  writeFileSync(
    join(dataDir, 'settings.json'),
    JSON.stringify({
      version: 5,
      policy: 'ask',
      credentials: [
        {
          id: 'c1',
          name: 'Anthropic',
          providerId: 'anthropic',
          adapter: 'anthropic',
        },
      ],
      models: [],
      defaultModelId: null,
    }),
  );

  const auth = JSON.stringify({credentials: {c1: cipher.encrypt('sk-ant')}});
  writeFileSync(join(dataDir, 'auth.json'), auth);

  return {dataDir, cipher, auth};
}

test('without the app, keychain-encrypted secrets fail clearly and are left as they were', async () => {
  const {dataDir, auth} = keychainFolder();

  await assert.rejects(
    connectHost({dataDir, env, loadCatalog: false}),
    /a saved secret .* encrypted with the system keychain, which only the app can unlock\. Open n8n Werk .* --ephemeral/,
  );

  assert.equal(readFileSync(join(dataDir, 'auth.json'), 'utf8'), auth);
  // The folder is let go, for the app.
  assert.equal(existsSync(join(dataDir, 'host.lock')), false);
  assert.equal(existsSync(join(dataDir, 'host.sock')), false);
});

test('without the app, keychain-encrypted mod secrets fail clearly too and are left as they were', async () => {
  const dataDir = tempDir();
  const cipher = keychainCipher(Buffer.alloc(32, 7));
  // No API keys: only a mod's secret, which its mod would otherwise get as unset.
  const secrets = JSON.stringify({mod: {TOKEN: cipher.encrypt('t')}});
  writeFileSync(join(dataDir, 'mod-secrets.json'), secrets);

  await assert.rejects(
    connectHost({dataDir, env, loadCatalog: false}),
    /a saved secret \(API keys, sign-ins, mod secrets\) that n8n Werk encrypted with the system keychain/,
  );

  assert.equal(
    readFileSync(join(dataDir, 'mod-secrets.json'), 'utf8'),
    secrets,
  );

  assert.equal(existsSync(join(dataDir, 'host.lock')), false);
});

test('with the app running, werk uses its host and so its keychain-encrypted secrets', async () => {
  const {dataDir, cipher} = keychainFolder();
  // The app, another process holding the folder: reads secrets with its keychain key and serves host.sock.
  lockAs(dataDir, process.ppid);
  const shell = nodeShell({dataDir, env});
  const edge = cliEdge(dataDir, shell, {local: true, env, loadCatalog: false});
  edge.env.cipher = cipher;
  const app = await bootHost(edge);
  const socket = await serveHostSocket(dataDir, app);

  try {
    const cli = await connectHost({dataDir, env});
    assert.equal(cli.mode, 'attached');
    const settings = await cli.client.invoke('getSettings');
    assert.equal(settings.credentials.find(c => c.id === 'c1')?.hasKey, true);
    await cli.close();
  } finally {
    await socket.close();
    await app.dispose(1_000);
    await shell.dispose();
  }
});
