import assert from 'node:assert/strict';
import {
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {afterEach, mock, test} from 'node:test';

mock.module('electron', {
  namedExports: {
    app: {isPackaged: true},
    safeStorage: {
      isEncryptionAvailable: () => false,
      encryptString: () => {
        throw new Error('unused');
      },
      decryptString: () => {
        throw new Error('unused');
      },
      getSelectedStorageBackend: () => 'unknown',
    },
  },
});

const load = () => import('../src/main/secret-key.ts');

const dirs: string[] = [];

afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, {recursive: true, force: true});
});

function dataDir(): string {
  const dir = mkdtempSync(join(tmpdir(), 'werk-secret-key-'));
  dirs.push(dir);

  return dir;
}

/**
 * A stand-in for the OS keychain: `entry` names which app's keychain item seals the value; `backend` is what Linux
 * reports.
 */
function keychain(
  entry: string,
  available = true,
  backend: 'basic_text' | 'gnome_libsecret' | 'unknown' = 'gnome_libsecret',
) {
  return {
    isEncryptionAvailable: () => available,
    getSelectedStorageBackend: () => backend,
    encryptString: (text: string) => Buffer.from(`${entry}|${text}`, 'utf8'),
    decryptString: (sealed: Buffer) => {
      const [by, text] = sealed.toString('utf8').split('|');
      if (by !== entry)
        throw new Error('Error while decrypting the ciphertext');

      return text!;
    },
  };
}

test('the key is made on first start, kept sealed by the keychain, and unlocked again on the next', async () => {
  const {loadSecretKey, SECRET_KEY_FILE} = await load();
  const dir = dataDir();
  const lines: string[] = [];
  const log = (line: string) => lines.push(line);
  const key = loadSecretKey(dir, {keychain: keychain('werk'), log});

  assert.equal(key?.length, 32);
  const file = join(dir, SECRET_KEY_FILE);
  assert.equal(statSync(file).mode & 0o777, 0o600);
  // On disk only as the keychain sealed it.
  assert.ok(!readFileSync(file, 'utf8').includes(key!.toString('base64')));
  assert.deepEqual(readdirSync(dir), [SECRET_KEY_FILE]);

  assert.deepEqual(loadSecretKey(dir, {keychain: keychain('werk'), log}), key);
  assert.deepEqual(lines, []);
});

test('without system encryption, secrets stay plain and no key is made', async () => {
  const {loadSecretKey} = await load();
  const dir = dataDir();
  const lines: string[] = [];
  const key = loadSecretKey(dir, {
    keychain: keychain('werk', false),
    log: line => lines.push(line),
  });

  assert.equal(key, undefined);
  assert.deepEqual(readdirSync(dir), []);
  assert.match(lines[0]!, /unavailable/);
});

test('on Linux without a keyring, secrets stay plain: no key is made and a saved one is left', async () => {
  const {loadSecretKey, SECRET_KEY_FILE} = await load();
  const dir = dataDir();
  const lines: string[] = [];
  const log = (line: string) => lines.push(line);

  // Chromium's built-in password: encryption "works", but protects nothing.
  for (const backend of ['basic_text', 'unknown'] as const) {
    const key = loadSecretKey(dir, {
      keychain: keychain('werk', true, backend),
      platform: 'linux',
      log,
    });

    assert.equal(key, undefined);
  }

  assert.deepEqual(readdirSync(dir), []);
  assert.match(lines[0]!, /No system keyring .*basic_text/);
  assert.match(lines[1]!, /No system keyring .*unknown/);

  // With a keyring, it's used as on macOS.
  const key = loadSecretKey(dir, {
    keychain: keychain('werk'),
    platform: 'linux',
    log,
  });

  assert.equal(key?.length, 32);
  const sealed = readFileSync(join(dir, SECRET_KEY_FILE), 'utf8');

  // A saved key is left as it is when the keyring is gone, for when it's back.
  assert.equal(
    loadSecretKey(dir, {
      keychain: keychain('werk', true, 'basic_text'),
      platform: 'linux',
      log,
    }),
    undefined,
  );

  assert.equal(readFileSync(join(dir, SECRET_KEY_FILE), 'utf8'), sealed);

  // Other platforms don't ask.
  assert.deepEqual(
    loadSecretKey(dir, {
      keychain: keychain('werk', true, 'basic_text'),
      platform: 'darwin',
      log,
    }),
    key,
  );
});

test('a key another build sealed is never replaced', async () => {
  const {loadSecretKey, SECRET_KEY_FILE} = await load();
  const dir = dataDir();
  const original = loadSecretKey(dir, {keychain: keychain('stable')});
  const file = join(dir, SECRET_KEY_FILE);
  const sealed = readFileSync(file, 'utf8');
  const lines: string[] = [];

  // e.g. the dev build on the stable app's data folder: a keychain entry of its own.
  const key = loadSecretKey(dir, {
    keychain: keychain('dev'),
    isPackaged: false,
    log: line => lines.push(line),
  });

  assert.equal(key, undefined);
  assert.equal(readFileSync(file, 'utf8'), sealed);
  assert.match(lines[0]!, /Could not unlock/);
  assert.deepEqual(
    loadSecretKey(dir, {keychain: keychain('stable')}),
    original,
  );

  // A file that holds no key is left too.
  writeFileSync(file, 'not a key');

  assert.equal(
    loadSecretKey(dir, {keychain: keychain('stable'), log() {}}),
    undefined,
  );

  assert.equal(readFileSync(file, 'utf8'), 'not a key');
});

test('a dev build can opt into plain secrets; a packaged one cannot', async () => {
  const {loadSecretKey, PLAIN_SECRETS_ENV} = await load();
  const env = {[PLAIN_SECRETS_ENV]: '1'};
  const dev = dataDir();
  const lines: string[] = [];

  assert.equal(
    loadSecretKey(dev, {
      keychain: keychain('dev'),
      isPackaged: false,
      env,
      log: line => lines.push(line),
    }),
    undefined,
  );

  assert.deepEqual(readdirSync(dev), []);
  assert.match(lines[0]!, /plain text/);

  const packaged = dataDir();
  assert.equal(
    loadSecretKey(packaged, {keychain: keychain('werk'), isPackaged: true, env})
      ?.length,
    32,
  );
});
