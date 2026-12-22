import {randomBytes} from 'node:crypto';
import {
  existsSync,
  mkdirSync,
  readFileSync,
  renameSync,
  writeFileSync,
} from 'node:fs';
import {join} from 'node:path';

import {
  keychainCipher,
  plainCipher,
  type SecretCipher,
} from '@n8n-werk/host/desktop';
import {app, safeStorage} from 'electron';

/**
 * The key secrets in `auth.json` are encrypted with, kept in the data folder encrypted by the OS keychain
 * (`safeStorage`). Only main unlocks it; the host gets it in memory.
 */
export const SECRET_KEY_FILE = 'secret-key';

/**
 * Set to `1` in a dev build to keep secrets as plain text, e.g. for a data folder shared with a build whose keychain
 * entry this one can't read. Packaged builds ignore it.
 */
export const PLAIN_SECRETS_ENV = 'N8N_WERK_PLAIN_SECRETS';

type Keychain = Pick<
  typeof safeStorage,
  | 'isEncryptionAvailable'
  | 'encryptString'
  | 'decryptString'
  | 'getSelectedStorageBackend'
>;

export interface SecretKeyOptions {
  keychain?: Keychain;
  platform?: NodeJS.Platform;
  isPackaged?: boolean;
  env?: NodeJS.ProcessEnv;
  log?: (line: string) => void;
}

/**
 * The data folder's secret key, unlocked with the OS keychain, made on first use. Undefined when secrets stay plain
 * text: the keychain can't be used here (e.g. Linux without a keyring), a dev build opted out, or the saved key can't be
 * unlocked by this build. A saved key is never replaced, so the copy of the app that made it still reads its secrets.
 */
export function loadSecretKey(
  dataDir: string,
  {
    keychain = safeStorage,
    platform = process.platform,
    isPackaged = app.isPackaged,
    env = process.env,
    log = line => console.error(`[secrets] ${line}`),
  }: SecretKeyOptions = {},
): Buffer | undefined {
  if (!isPackaged && env[PLAIN_SECRETS_ENV] === '1') {
    log(`${PLAIN_SECRETS_ENV}=1: secrets are kept as plain text.`);

    return undefined;
  }

  if (!keychain.isEncryptionAvailable()) {
    log(
      'System encryption is unavailable: secrets are kept as plain text, readable only by this user.',
    );

    return undefined;
  }

  // Without a keyring, Linux "encrypts" with a password built into Chromium: no better than plain text, so it isn't
  // claimed as keychain protection. `unknown` only before the app is ready.
  const backend =
    platform === 'linux' ? keychain.getSelectedStorageBackend() : undefined;

  if (backend === 'basic_text' || backend === 'unknown') {
    log(
      `No system keyring (safeStorage backend "${backend}"): secrets are kept as plain text, readable only by this user.`,
    );

    return undefined;
  }

  const file = join(dataDir, SECRET_KEY_FILE);

  if (existsSync(file)) {
    try {
      const sealed = Buffer.from(readFileSync(file, 'utf8').trim(), 'base64');
      const key = Buffer.from(keychain.decryptString(sealed), 'base64');
      if (key.length === 32) return key;
      log(`${file} holds no valid key: secrets are kept as plain text.`);
    } catch (err) {
      log(
        `Could not unlock ${file} with the keychain (${(err as Error).message}): saved secrets can't be read and new ones are kept as plain text.`,
      );
    }

    return undefined;
  }

  const key = randomBytes(32);
  const sealed = keychain.encryptString(key.toString('base64'));
  mkdirSync(dataDir, {recursive: true});
  // Written whole, so a crash can't leave a key that no longer unlocks.
  writeFileSync(`${file}.tmp`, sealed.toString('base64'), {mode: 0o600});
  renameSync(`${file}.tmp`, file);

  return key;
}

/** Each data folder's key, unlocked once per launch: the keychain may ask the user. */
const keys = new Map<string, Buffer | undefined>();

/** The data folder's secret key (`loadSecretKey`), unlocked once per launch. Call only once the app is ready. */
export function secretKey(dataDir: string): Buffer | undefined {
  if (!keys.has(dataDir)) keys.set(dataDir, loadSecretKey(dataDir));

  return keys.get(dataDir);
}

/** The cipher for the data folder's own secrets: the keychain's key, else plain text. */
export function localSecretCipher(dataDir: string): SecretCipher {
  const key = secretKey(dataDir);

  return key ? keychainCipher(key) : plainCipher;
}
