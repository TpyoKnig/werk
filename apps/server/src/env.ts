import {existsSync, realpathSync, statSync} from 'node:fs';
import {homedir} from 'node:os';
import {dirname, join, resolve} from 'node:path';
import {fileURLToPath} from 'node:url';

import {
  type HostEnv,
  insideFoldersRoot,
  KeyCipher,
  type OAuthCallback,
} from '@n8n-werk/host';
import {sharpImages} from '@n8n-werk/host/node';
import {
  type CloudProvider,
  daytonaProvider,
  localBoxes,
  localSandboxes,
  type SandboxFactory,
} from '@n8n-werk/sandbox';
import type {TelemetryClient} from '@n8n-werk/telemetry';

import {type McpOAuthClients, parseMcpOAuthClients} from './mcp-oauth-proxy';

/** How the server is started, read from the environment by `readConfig`. */
export interface ServerConfig {
  /** Where settings, the workspace and threads live. */
  dataDir: string;
  /** 32 bytes, base64: encrypts API keys and tokens saved in settings. */
  secretKey: string;
  host: string;
  port: number;
  /** Serves the web client from here when set. */
  webDir?: string;
  /**
   * Postgres for accounts and their data. When set, people sign in (Google, or the local stand-in) and each account
   * gets a host of its own; when absent, the server is one person's, with devices paired by code and data in files.
   */
  databaseUrl?: string;
  /** This server as a browser reaches it; sign-in sends people back here. */
  publicUrl: string;
  /** Google sign-in; without it, a local stand-in asks for any name and email (for trying things out only). */
  google?: {clientId: string; clientSecret: string};
  /**
   * Optional email/domain allowlist for sign-in (comma-separated in `N8N_LOOP_ALLOWED_DOMAINS` /
   * `N8N_LOOP_ALLOWED_EMAILS`). When either is set, only matching emails may sign in.
   */
  allowedDomains?: string[];
  allowedEmails?: string[];
  /** Optional GCS bucket name (`N8N_LOOP_GCS_BUCKET`) for stateless container blob storage. */
  gcsBucket?: string;
  /** How long an inactive account host stays warm in memory before being evicted (ms, default 30 min; 0 disables). */
  hostIdleMs?: number;
  /**
   * Optional separate schema for shared tenant tables (default `'public'`). Mostly used by tests to isolate runs
   * inside one Postgres database.
   */
  dataSchema?: string;
  /** Maximum Postgres connections in the shared pool (default 15, override via `N8N_LOOP_DB_POOL_MAX`). */
  dbPoolMax?: number;
  /**
   * Where threads run: server-managed Daytona (default when `DAYTONA_API_KEY` is set), or `local`, folders inside this
   * server's data folder standing in for cloud machines, for trying things out without a Daytona account.
   */
  sandbox: 'daytona' | 'local';
  /** Server-managed Daytona API key (`DAYTONA_API_KEY` or `N8N_LOOP_DAYTONA_API_KEY`). Keeps Daytona hidden from users. */
  daytonaApiKey?: string;
  /** Optional Daytona API URL override (`DAYTONA_API_URL` or `N8N_LOOP_DAYTONA_API_URL`). */
  daytonaApiUrl?: string;
  /** Server-side OAuth client credentials (`MCP_OAUTH_CLIENTS`) for the stateless MCP token-exchange proxy. */
  mcpOAuthClients?: McpOAuthClients;
  /**
   * A folder on this server for workspaces (`N8N_WERK_FOLDERS`), on one person's server only (no `databaseUrl`):
   * workspaces can then be folders inside it, and their threads run there as in the desktop app.
   */
  foldersRoot?: string;
  /**
   * Variables let through to what this server starts in its own container (`N8N_WERK_COMMAND_ENV`, their names
   * separated by commas, e.g. `HTTPS_PROXY,NO_PROXY,SSL_CERT_FILE`), with their values: bots' and folder workspaces'
   * commands, workspace scripts and hooks, and git. Without it they get none of the server's environment beyond a
   * plain shell's. Never the server's own settings or API keys.
   */
  commandEnv?: Record<string, string>;
}

/** The default data folder: `~/.n8n-werk-server`, falling back to legacy `~/.n8n-loop-server` or `~/.rokura-server` if only one of those exists. */
function defaultDataDir(): string {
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

/**
 * The config from `N8N_WERK_*` variables (the older `N8N_LOOP_*` and `ROKURA_*` names still work), or an error naming
 * the first one missing.
 */
export function readConfig(env: NodeJS.ProcessEnv = process.env): ServerConfig {
  const get = (name: string) =>
    env[`N8N_WERK_${name}`] ||
    env[`N8N_LOOP_${name}`] ||
    env[`ROKURA_${name}`] ||
    undefined;

  const secretKey = get('SECRET_KEY');
  if (!secretKey)
    throw new Error(
      'Set N8N_WERK_SECRET_KEY to 32 random bytes, base64-encoded (e.g. `openssl rand -base64 32`).',
    );

  const webDir = get('WEB_DIR');
  // Cloud Run sets PORT directly; accept it as a fallback after N8N_WERK_PORT / N8N_LOOP_PORT.
  const port = Number(get('PORT') ?? env.PORT ?? 4317);
  const clientId = env.GOOGLE_CLIENT_ID || get('GOOGLE_CLIENT_ID');
  const clientSecret = env.GOOGLE_CLIENT_SECRET || get('GOOGLE_CLIENT_SECRET');

  if (clientId && !clientSecret)
    throw new Error('Set GOOGLE_CLIENT_SECRET along with GOOGLE_CLIENT_ID.');

  const parseList = (raw?: string): string[] | undefined => {
    if (!raw) return undefined;
    const items = raw
      .split(',')
      .map(s => s.trim().toLowerCase())
      .filter(Boolean);

    return items.length ? items : undefined;
  };

  const idleRaw = get('HOST_IDLE_MS');
  const hostIdleMs =
    idleRaw !== undefined && Number.isFinite(Number(idleRaw))
      ? Math.max(0, Number(idleRaw))
      : undefined;

  const poolMaxRaw = get('DB_POOL_MAX');
  const dbPoolMax =
    poolMaxRaw !== undefined && Number.isFinite(Number(poolMaxRaw))
      ? Math.max(2, Math.floor(Number(poolMaxRaw)))
      : undefined;

  const mcpOAuthRaw = env.MCP_OAUTH_CLIENTS || get('MCP_OAUTH_CLIENTS');
  const mcpOAuthClients = mcpOAuthRaw
    ? parseMcpOAuthClients(mcpOAuthRaw)
    : undefined;

  const dataDir = resolve(get('DATA_DIR') ?? defaultDataDir());

  return {
    dataDir,
    secretKey,
    // Tailscale or the LAN only for now: bind to localhost unless told otherwise.
    host: get('HOST') ?? '127.0.0.1',
    port,
    webDir: webDir ? resolve(webDir) : undefined,
    databaseUrl: get('DATABASE_URL'),
    publicUrl: (get('PUBLIC_URL') ?? `http://localhost:${port}`).replace(
      /\/$/,
      '',
    ),
    google: clientId && clientSecret ? {clientId, clientSecret} : undefined,
    allowedDomains: parseList(get('ALLOWED_DOMAINS')),
    allowedEmails: parseList(get('ALLOWED_EMAILS')),
    gcsBucket: get('GCS_BUCKET'),
    hostIdleMs,
    dataSchema: get('DATA_SCHEMA'),
    dbPoolMax,
    sandbox: get('SANDBOX') === 'local' ? 'local' : 'daytona',
    daytonaApiKey: env.DAYTONA_API_KEY || get('DAYTONA_API_KEY'),
    daytonaApiUrl: env.DAYTONA_API_URL || get('DAYTONA_API_URL'),
    mcpOAuthClients,
    foldersRoot: foldersRoot(get('FOLDERS'), get('DATABASE_URL'), dataDir),
    commandEnv: commandEnv(get('COMMAND_ENV'), env),
  };
}

/** What `N8N_WERK_COMMAND_ENV` can't name: this server's own settings, and the secrets it reads under other names. */
const KEPT_FROM_COMMANDS =
  /^(N8N_WERK_|N8N_LOOP_|ROKURA_)|_API_KEY$|^(GOOGLE_CLIENT_SECRET|MCP_OAUTH_CLIENTS)$/i;

/**
 * `N8N_WERK_COMMAND_ENV` as the variables it names that are set, or an error naming the first it can't let through.
 * A list of names to let through rather than to hide: a secret nobody thought to list stays with the server.
 */
function commandEnv(
  raw: string | undefined,
  env: NodeJS.ProcessEnv,
): Record<string, string> | undefined {
  if (!raw) return undefined;
  const out: Record<string, string> = {};

  for (const name of raw.split(',').map(s => s.trim())) {
    if (!name) continue;

    if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(name))
      throw new Error(
        `N8N_WERK_COMMAND_ENV takes variable names separated by commas; "${name}" isn't one.`,
      );

    if (KEPT_FROM_COMMANDS.test(name))
      throw new Error(
        `N8N_WERK_COMMAND_ENV can't let ${name} through: this server's own settings and API keys stay with it.`,
      );

    // A string only: `env.toString` is what every object has, not a variable that's set.
    const value = env[name];
    if (typeof value === 'string') out[name] = value;
  }

  return out;
}

/** `N8N_WERK_FOLDERS` as an existing folder, or an error saying what's wrong with it. */
function foldersRoot(
  raw: string | undefined,
  databaseUrl: string | undefined,
  dataDir: string,
): string | undefined {
  if (!raw) return undefined;

  if (databaseUrl)
    throw new Error(
      "N8N_WERK_FOLDERS is for one person's server; unset it or N8N_WERK_DATABASE_URL.",
    );

  const dir = resolve(raw);
  if (!statSync(dir, {throwIfNoEntry: false})?.isDirectory())
    throw new Error(`N8N_WERK_FOLDERS must be an existing folder: ${dir}`);

  // Resolve symlinks, canonical casing, and Windows 8.3 short names once so every check after compares real paths.
  const realRoot = realpathSync.native(dir);

  if (
    insideFoldersRoot(realRoot, dataDir) ||
    insideFoldersRoot(dataDir, realRoot)
  )
    throw new Error(
      `N8N_WERK_FOLDERS cannot be or overlap the server data folder (${dataDir}).`,
    );

  return realRoot;
}

/**
 * One person's server with a folder root: threads run in folders inside it, and in the worktrees and bot folders n8n
 * Werk makes in its data folder; never in the data folder itself, which holds settings and secrets.
 */
function folderSandboxes(
  dataDir: string,
  foldersRoot: string,
  extraEnv?: Record<string, string>,
): SandboxFactory {
  const worktreesRoot = join(dataDir, 'worktrees');
  const botsRoot = join(dataDir, 'bots');
  // Commands run in this server's own container: its secrets stay out of their environment.
  const local = localSandboxes('auto', {machineEnvOnly: true, extraEnv});

  const mountAllowed = (mountPath: string): boolean => {
    if (
      insideFoldersRoot(worktreesRoot, mountPath) ||
      insideFoldersRoot(botsRoot, mountPath)
    )
      return true;
    // Never allow mounting the data folder itself, other subdirs inside it, or an ancestor containing it.
    if (
      insideFoldersRoot(dataDir, mountPath) ||
      insideFoldersRoot(mountPath, dataDir)
    )
      return false;

    return insideFoldersRoot(foldersRoot, mountPath);
  };

  return req => {
    const allowed =
      req.mounts.length > 0 && req.mounts.every(m => mountAllowed(m.path));

    if (!allowed)
      throw new Error(
        `Threads on this server run only in folders inside ${foldersRoot}.`,
      );

    return local(req);
  };
}

/**
 * A cloud host runs project threads in cloud sandboxes, not on the server. Bots' own scratch folders under
 * `<dataDir>/bots/` are the only local sandboxes allowed here.
 */
function botOnlySandboxes(
  dataDir: string,
  extraEnv?: Record<string, string>,
): SandboxFactory {
  const botsRoot = join(dataDir, 'bots');
  // Bot commands run in this server's own container: its secrets stay out of their environment.
  const local = localSandboxes('auto', {machineEnvOnly: true, extraEnv});

  return req => {
    const allowed =
      req.mounts.length > 0 &&
      req.mounts.every(m => insideFoldersRoot(botsRoot, m.path));

    if (!allowed) {
      throw new Error(
        'This host runs threads only in cloud sandboxes; set one up in settings.',
      );
    }

    return local(req);
  };
}

/**
 * Resolves the server's managed cloud sandbox provider from config: local stand-in folders when `sandbox === 'local'`,
 * or server-managed Daytona when `daytonaApiKey` is set. Returns `undefined` when neither is configured.
 */
export function serverCloudProvider(
  config: Partial<
    Pick<ServerConfig, 'sandbox' | 'daytonaApiKey' | 'daytonaApiUrl'>
  >,
  dataDir: string,
): CloudProvider | undefined {
  if (config.sandbox === 'local') {
    return localBoxes(join(dataDir, 'machines'));
  }

  if (config.daytonaApiKey) {
    return daytonaProvider.create({
      apiKey: config.daytonaApiKey,
      apiUrl: config.daytonaApiUrl,
    });
  }

  return undefined;
}

/**
 * The host's view of this server: no desktop, secrets under the given key, and threads in the cloud, or with a folder
 * root (one person's server only) in folders inside it, as in the desktop app.
 */
export function serverEnv(
  config: Pick<
    ServerConfig,
    'dataDir' | 'secretKey' | 'foldersRoot' | 'commandEnv'
  >,
  cloudProvider?: CloudProvider,
  mcpOAuthCallback?: OAuthCallback,
  accountId?: string,
  telemetry?: TelemetryClient,
): HostEnv {
  // An account's host never gets the server's folders: they belong to the server's owner, not to an account.
  const foldersRoot = accountId ? undefined : config.foldersRoot;

  return {
    dataDir: config.dataDir,
    homeDir: config.dataDir,
    cipher: new KeyCipher(config.secretKey),
    images: sharpImages,
    sandboxes: foldersRoot
      ? folderSandboxes(config.dataDir, foldersRoot, config.commandEnv)
      : botOnlySandboxes(config.dataDir, config.commandEnv),
    cloudProvider,
    cloudOnly: !foldersRoot,
    ...(foldersRoot && {foldersRoot}),
    ...(config.commandEnv && {commandEnv: config.commandEnv}),
    // One person's server runs on their own machine; an accounts server's belongs to no one account.
    ownMachine: !accountId,
    accountId,
    mcpOAuthCallback,
    ...(telemetry ? {telemetry} : {}),
    // Everything here runs in the cloud, so Cloud settings are always shown.
    featureFlags: {cloud: true},
    // The server runs from the repo, so the app's skills are read where they're kept.
    appSkillsDir: resolve(
      dirname(fileURLToPath(import.meta.url)),
      '../../../packages/host/skills',
    ),
  };
}
