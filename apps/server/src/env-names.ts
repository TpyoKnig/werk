import {existsSync} from 'node:fs';
import {homedir} from 'node:os';

// What the server and the sandbox box both read from the environment. The box loads none of the server's own code, so
// this imports nothing of it.

/** Reads `N8N_WERK_<name>`, or its older `N8N_LOOP_` and `ROKURA_` names. */
export const envReader =
  (env: NodeJS.ProcessEnv) =>
  (name: string): string | undefined =>
    env[`N8N_WERK_${name}`] ||
    env[`N8N_LOOP_${name}`] ||
    env[`ROKURA_${name}`] ||
    undefined;

/** The default data folder: `~/.n8n-werk-server`, falling back to legacy `~/.n8n-loop-server` or `~/.rokura-server` if only one of those exists. */
export function defaultDataDir(): string {
  const dir = `${homedir()}/.n8n-werk-server`;
  if (existsSync(dir)) return dir;

  for (const legacy of [
    `${homedir()}/.n8n-loop-server`,
    `${homedir()}/.rokura-server`,
  ]) {
    if (existsSync(legacy)) return legacy;
  }

  return dir;
}

/** The secret a server and its sandbox box share; neither starts without it. */
export function boxToken(get: (name: string) => string | undefined): string {
  const token = get('BOX_TOKEN');

  if (!token || token.length < 32)
    throw new Error(
      'Set N8N_WERK_BOX_TOKEN to the same secret of at least 32 characters on the server and the box (e.g. `openssl rand -hex 32`).',
    );

  return token;
}
