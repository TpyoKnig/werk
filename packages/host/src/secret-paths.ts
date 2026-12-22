import {join} from 'node:path';

import {
  APP_DATA_DIR,
  LEGACY_APP_DATA_DIR,
  ROKURA_APP_DATA_DIR,
  SECRET_DATA_ENTRIES,
  SECRET_HOME_ENTRIES,
} from '@n8n-werk/protocol/constants';

import type {HostEnv} from './env';

/**
 * Where this host keeps secrets an agent must never read: the secret files of its data folder and of any earlier data
 * folder still in use, and those of the user-wide folder (`~/.n8n-werk`, its legacy `~/.n8n-loop` and `~/.rokura`, or where
 * `N8N_WERK_HOME` points). Only the secrets: worktrees, skills and attachments in the same folders stay reachable.
 */
export function secretPaths(
  env: Pick<HostEnv, 'dataDir' | 'homeDir' | 'legacyDataDirs'>,
): string[] {
  const dataDirs = [env.dataDir, ...(env.legacyDataDirs ?? [])];
  // Not `loopHome()`, which moves a legacy folder the first time it's called: the same choices, read without moving.
  const moved =
    process.env.N8N_WERK_HOME ||
    process.env.N8N_LOOP_HOME ||
    process.env.ROKURA_HOME;

  const homeDirs = [
    ...(moved ? [moved] : []),
    join(env.homeDir, APP_DATA_DIR),
    join(env.homeDir, LEGACY_APP_DATA_DIR),
    join(env.homeDir, ROKURA_APP_DATA_DIR),
  ];

  return [
    ...new Set([
      ...dataDirs.flatMap(dir => SECRET_DATA_ENTRIES.map(e => join(dir, e))),
      ...homeDirs.flatMap(dir => SECRET_HOME_ENTRIES.map(e => join(dir, e))),
    ]),
  ];
}
