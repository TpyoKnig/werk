import assert from 'node:assert/strict';
import {randomBytes} from 'node:crypto';
import {
  existsSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import {tmpdir} from 'node:os';
import path from 'node:path';
import {afterEach, test} from 'node:test';

import {fileStorage} from '../src/data/file-storage.ts';
import {
  exportSyncMeta,
  importSyncMeta,
  lockedSecretCount,
  LockedSecretsError,
} from '../src/data/sync.ts';
import {
  isKeychainSecret,
  KeyCipher,
  keychainCipher,
  plainCipher,
} from '../src/key-cipher.ts';
import {ModStore} from '../src/mods/mod-store.ts';
import {SettingsStore} from '../src/stores/settings-store.ts';
import {testEnv} from './host-env.ts';

const dirs: string[] = [];

afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, {recursive: true, force: true});
});

function dataDir(): string {
  const dir = mkdtempSync(path.join(tmpdir(), 'werk-keychain-'));
  dirs.push(dir);

  return dir;
}

const credential = (id: string) => ({
  id,
  name: id,
  providerId: 'anthropic',
  adapter: 'anthropic',
});

/** A data folder as a build before the keychain left it: settings, and secrets in `auth.json` as `plain:` values. */
function seed(dir: string, auth: object): void {
  writeFileSync(
    path.join(dir, 'settings.json'),
    JSON.stringify({
      version: 5,
      policy: 'ask',
      credentials: [credential('good'), credential('lost')],
      models: [],
      defaultModelId: null,
      daytona: {apiUrl: 'https://d.test'},
    }),
  );

  writeFileSync(path.join(dir, 'auth.json'), JSON.stringify(auth));
}

const readAuth = (dir: string) =>
  JSON.parse(readFileSync(path.join(dir, 'auth.json'), 'utf8')) as {
    credentials: Record<string, string>;
    daytona: Record<string, string>;
    mcpSecrets: Record<string, string>;
    mcpAuth: Record<string, string>;
  };

test('the keychain cipher writes ks1: values only its key reads, and still reads plain ones', () => {
  const key = randomBytes(32);
  const cipher = keychainCipher(key);
  const sealed = cipher.encrypt('sk-ant-1');

  assert.ok(sealed.startsWith('ks1:'));
  assert.ok(!sealed.includes('sk-ant-1'));
  assert.ok(isKeychainSecret(sealed));
  assert.equal(cipher.decrypt(sealed), 'sk-ant-1');
  assert.equal(cipher.isCurrent?.(sealed), true);

  // Plain values from before the keychain are read, and due to be encrypted again.
  assert.equal(cipher.decrypt('plain:sk-old'), 'sk-old');
  assert.equal(cipher.isCurrent?.('plain:sk-old'), false);

  // Another key (another build's keychain entry), a headless host's k1: values and plain text read as nothing.
  assert.equal(keychainCipher(randomBytes(32)).decrypt(sealed), undefined);
  assert.equal(cipher.decrypt(new KeyCipher(key).encrypt('x')), undefined);
  assert.equal(plainCipher.decrypt(sealed), undefined);
  assert.equal(cipher.decrypt('sk-raw'), undefined);
});

test('plain secrets are encrypted with the keychain key on start; ones it cannot read are left alone', async () => {
  const dir = dataDir();
  const otherBuild = keychainCipher(randomBytes(32)).encrypt('sk-lost');

  seed(dir, {
    credentials: {good: 'plain:sk-good-secret', lost: otherBuild},
    daytona: {
      apiKey: 'plain:daytona-secret',
      gitToken: 'plain:git-token-secret',
    },
    mcpSecrets: {TOKEN: 'plain:mcp-token-secret'},
    mcpAuth: {'https://m.test': 'plain:{"access":"oauth-secret"}'},
  });

  const key = randomBytes(32);
  const cipher = keychainCipher(key);
  const settingsBefore = readFileSync(path.join(dir, 'settings.json'), 'utf8');
  const store = await SettingsStore.open({...testEnv(dir), cipher});

  // Every value it could read is now ks1:, and nothing readable is left in the file.
  const auth = readAuth(dir);
  const text = readFileSync(path.join(dir, 'auth.json'), 'utf8');
  for (const plain of ['plain:', 'secret'])
    assert.ok(!text.includes(plain), plain);
  for (const value of [
    auth.credentials.good!,
    auth.daytona.apiKey!,
    auth.daytona.gitToken!,
    auth.mcpSecrets.TOKEN!,
    auth.mcpAuth['https://m.test']!,
  ])
    assert.ok(isKeychainSecret(value), value);

  // The one another build sealed is kept as it was: it reads as missing here, to be entered again.
  assert.equal(auth.credentials.lost, otherBuild);
  assert.equal(store.keychainLockedSecrets(), 1);
  // The app tells the user it's locked, rather than that there's no key.
  const shown = store.toPublic(
    (await import('@n8n-werk/core')).snapshotCatalog(),
  ).credentials;

  assert.deepEqual(
    shown.map(c => [c.id, c.hasKey, c.keyLocked]),
    [
      ['good', true, undefined],
      ['lost', false, true],
    ],
  );

  // Settings themselves aren't rewritten by this.
  assert.equal(
    readFileSync(path.join(dir, 'settings.json'), 'utf8'),
    settingsBefore,
  );

  // The host reads them in memory, and so does the next start, which has nothing more to do.
  assert.equal(store.daytona?.apiKey, 'daytona-secret');
  assert.equal(store.daytona?.gitToken, 'git-token-secret');
  assert.equal(store.mcpSecrets.get('TOKEN'), 'mcp-token-secret');
  assert.equal(
    store.mcpAuth.get('https://m.test'),
    '{"access":"oauth-secret"}',
  );

  const again = await SettingsStore.open({...testEnv(dir), cipher});
  assert.deepEqual(readAuth(dir), auth);
  assert.equal(again.mcpSecrets.get('TOKEN'), 'mcp-token-secret');

  // Adding the lost key again replaces only it, encrypted.
  const catalog = (await import('@n8n-werk/core')).snapshotCatalog();
  const providers = (await import('@n8n-werk/core')).listProviders(catalog);
  again.addCredential(
    {name: 'again', providerId: 'anthropic', apiKey: 'sk-new-secret'},
    providers,
  );

  await again.flush();
  const after = readAuth(dir);
  assert.equal(after.credentials.good, auth.credentials.good);
  assert.ok(
    Object.values(after.credentials).every(isKeychainSecret),
    JSON.stringify(after.credentials),
  );

  assert.ok(
    !readFileSync(path.join(dir, 'auth.json'), 'utf8').includes(
      'sk-new-secret',
    ),
  );
});

test('without the keychain, secrets stay plain, and keychain ones survive saves untouched', async () => {
  const dir = dataDir();
  const sealed = keychainCipher(randomBytes(32)).encrypt('sk-sealed');
  seed(dir, {credentials: {good: 'plain:sk-good', lost: sealed}});

  // As the app where safeStorage is unavailable, or `werk` running its own host.
  const store = await SettingsStore.open({
    ...testEnv(dir),
    cipher: plainCipher,
  });

  assert.equal(readAuth(dir).credentials.good, 'plain:sk-good');
  assert.equal(store.keychainLockedSecrets(), 1);

  store.mcpAuth.set('https://m.test', 'oauth');
  await store.flush();
  const auth = readAuth(dir);
  assert.equal(auth.credentials.lost, sealed);
  assert.equal(auth.mcpAuth['https://m.test'], 'plain:oauth');
});

test('a folder with no settings yet gets its plain secrets encrypted, and no settings file', async () => {
  const dir = dataDir();
  writeFileSync(
    path.join(dir, 'auth.json'),
    JSON.stringify({mcpSecrets: {TOKEN: 'plain:t'}}),
  );

  const cipher = keychainCipher(randomBytes(32));
  const store = await SettingsStore.open({...testEnv(dir), cipher});

  assert.ok(isKeychainSecret(readAuth(dir).mcpSecrets.TOKEN!));
  assert.equal(store.mcpSecrets.get('TOKEN'), 't');
  assert.equal(existsSync(path.join(dir, 'settings.json')), false);
});

test('plain mod secrets are encrypted with the keychain key on start', async () => {
  const dir = dataDir();
  const storage = fileStorage(dir);
  const sealed = keychainCipher(randomBytes(32)).encrypt('other');
  await storage.documents.write(
    'mod-secrets.json',
    JSON.stringify({mod: {TOKEN: 'plain:t', OTHER: sealed}}),
  );

  const cipher = keychainCipher(randomBytes(32));
  const store = await ModStore.open(storage.documents, cipher);
  const saved = JSON.parse(
    (await storage.documents.read('mod-secrets.json'))!,
  ) as {mod: Record<string, string>};

  assert.ok(isKeychainSecret(saved.mod.TOKEN!));
  assert.equal(saved.mod.OTHER, sealed);
  assert.equal(store.getSecret('mod', 'TOKEN'), 't');
  assert.equal(store.getSecret('mod', 'OTHER'), undefined);
});

test('signing in uploads keychain secrets readable to the account; signing out brings them back encrypted', async () => {
  const local = fileStorage(dataDir());
  const key = keychainCipher(randomBytes(32));
  await local.documents.write(
    'auth.json',
    JSON.stringify({credentials: {c: key.encrypt('sk-sync-secret')}}),
  );

  // Upload: the account's server gets the value itself, over its own channel, and encrypts it with its key.
  const meta = await exportSyncMeta(local, key);
  assert.deepEqual(JSON.parse(meta.documents['auth.json']!), {
    credentials: {c: 'sk-sync-secret'},
  });

  // Download, into a folder with its own keychain key: encrypted with it, and read back.
  const back = fileStorage(dataDir());
  const otherKey = keychainCipher(randomBytes(32));
  await importSyncMeta(back, meta, 'merge', otherKey);
  const stored = JSON.parse((await back.documents.read('auth.json'))!) as {
    credentials: Record<string, string>;
  };

  assert.ok(isKeychainSecret(stored.credentials.c!));
  assert.equal(otherKey.decrypt(stored.credentials.c!), 'sk-sync-secret');
});

test("a key the keychain can't unlock now isn't moved to a new endpoint without being entered again", async () => {
  const dir = dataDir();
  const key = keychainCipher(randomBytes(32));
  const sealed = key.encrypt('sk-proxy-secret');
  const proxy = {
    ...credential('proxy'),
    providerId: 'custom',
    adapter: 'openai-compatible',
    baseURL: 'https://proxy.test/v1',
  };

  writeFileSync(
    path.join(dir, 'settings.json'),
    JSON.stringify({
      version: 5,
      policy: 'ask',
      credentials: [proxy, {...proxy, id: 'keyless', name: 'keyless'}],
      models: [],
      defaultModelId: null,
    }),
  );

  writeFileSync(
    path.join(dir, 'auth.json'),
    JSON.stringify({credentials: {proxy: sealed}}),
  );

  // While the keychain is unavailable: the saved key reads as nothing, but is still there.
  const locked = await SettingsStore.open({
    ...testEnv(dir),
    cipher: plainCipher,
  });

  assert.throws(
    () =>
      locked.updateCredential('proxy', {baseURL: 'https://elsewhere.test/v1'}),
    /key again/,
  );

  await locked.flush();
  const settings = () =>
    JSON.parse(readFileSync(path.join(dir, 'settings.json'), 'utf8')) as {
      credentials: {id: string; baseURL?: string}[];
    };

  assert.equal(
    settings().credentials.find(c => c.id === 'proxy')?.baseURL,
    'https://proxy.test/v1',
  );

  assert.equal(readAuth(dir).credentials.proxy, sealed);

  // Once the keychain is back, the key still goes only where it was meant to.
  const unlocked = await SettingsStore.open({...testEnv(dir), cipher: key});
  const target = unlocked.credentialDiscoveryTarget('proxy');
  assert.deepEqual(
    [target?.baseURL, target?.apiKey],
    ['https://proxy.test/v1', 'sk-proxy-secret'],
  );

  // Entering the key with the new endpoint is allowed, and one without a saved key moves freely.
  locked.updateCredential('proxy', {
    baseURL: 'https://elsewhere.test/v1',
    apiKey: 'sk-new',
  });

  locked.updateCredential('keyless', {baseURL: 'https://elsewhere.test/v1'});
  await locked.flush();
  assert.deepEqual(
    settings().credentials.map(c => c.baseURL),
    ['https://elsewhere.test/v1', 'https://elsewhere.test/v1'],
  );
});

test("signing in refuses to upload secrets the keychain can't unlock, rather than the ciphertext", async () => {
  const local = fileStorage(dataDir());
  const key = keychainCipher(randomBytes(32));
  // Sealed by another copy's keychain key, or by this one's while it can't be unlocked.
  const otherKey = keychainCipher(randomBytes(32));
  await local.documents.write(
    'auth.json',
    JSON.stringify({
      credentials: {ok: key.encrypt('sk-ok'), lost: otherKey.encrypt('sk-x')},
    }),
  );

  assert.equal(await lockedSecretCount(local, key), 1);
  await assert.rejects(exportSyncMeta(local, key), (err: Error) => {
    assert.ok(err instanceof LockedSecretsError);
    assert.equal(err.count, 1);
    assert.match(
      err.message,
      /A saved secret .* can't be unlocked with the system keychain .* try again/,
    );

    return true;
  });

  // Mod secrets too.
  await local.documents.write(
    'auth.json',
    JSON.stringify({credentials: {ok: key.encrypt('sk-ok')}}),
  );

  await local.documents.write(
    'mod-secrets.json',
    JSON.stringify({mod: {A: otherKey.encrypt('a'), B: otherKey.encrypt('b')}}),
  );

  assert.equal(await lockedSecretCount(local, key), 2);
  await assert.rejects(exportSyncMeta(local, key), /2 saved secrets/);

  // Readable again (e.g. the keychain unlocked): uploaded readable.
  assert.equal(await lockedSecretCount(local, otherKey), 1);
  await local.documents.write(
    'auth.json',
    JSON.stringify({credentials: {ok: otherKey.encrypt('sk-ok')}}),
  );

  const meta = await exportSyncMeta(local, otherKey);
  assert.deepEqual(JSON.parse(meta.documents['mod-secrets.json']!), {
    mod: {A: 'a', B: 'b'},
  });

  // Without a cipher (a server copying its own storage), values go as they are.
  await exportSyncMeta(local);
});
