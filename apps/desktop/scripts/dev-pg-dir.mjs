// Where dev.mjs keeps the Postgres cluster it starts for the dev app.
import {existsSync} from 'node:fs';
import {homedir} from 'node:os';
import {join, resolve} from 'node:path';

const USER_DATA_SWITCH = '--user-data-dir=';

function devPgDirFor(product) {
  if (process.platform === 'darwin') {
    return join(
      homedir(),
      'Library',
      'Application Support',
      product,
      'embedded-pg',
    );
  }

  if (process.platform === 'win32') {
    return join(
      process.env.APPDATA || join(homedir(), 'AppData', 'Roaming'),
      product,
      'embedded-pg',
    );
  }

  return join(
    process.env.XDG_CONFIG_HOME || join(homedir(), '.config'),
    product,
    'embedded-pg',
  );
}

/**
 * In the folder `--user-data-dir` gives the app, so a run with its own data keeps its database there too; else in the
 * dev app's usual folder.
 */
export function devPgDir(argv) {
  const given = argv
    .findLast(arg => arg.startsWith(USER_DATA_SWITCH))
    ?.slice(USER_DATA_SWITCH.length);

  if (given) return join(resolve(given), 'embedded-pg');

  const werkDir = devPgDirFor('n8n Werk Dev');
  const legacyDir = devPgDirFor('n8n Loop Dev');

  return !existsSync(werkDir) && existsSync(legacyDir) ? legacyDir : werkDir;
}
