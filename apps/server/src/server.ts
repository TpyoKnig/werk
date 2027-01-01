import type {Server} from 'node:http';

import {
  type BlobStore,
  bootHost,
  ExternalOAuthCallback,
  GcsBlobStore,
  type Host,
  previewHandler,
  SharedPgPool,
  stagedDir,
  threadAttachmentsDir,
} from '@n8n-werk/host';
import {
  CLOUD_OAUTH_ORIGINS,
  DESKTOP_OAUTH_REDIRECT_URI,
  MCP_OAUTH_CALLBACK_PATH,
} from '@n8n-werk/protocol/constants';
import type {CloudProvider} from '@n8n-werk/sandbox';
import type {TelemetryClient} from '@n8n-werk/telemetry';

import {accountGate} from './account-gate';
import {AccountHosts} from './account-hosts';
import {AccountDirectory} from './accounts';
import {deviceGate} from './device-gate';
import {DeviceStore} from './devices';
import {
  boxedEnv,
  type ServerConfig,
  serverCloudProvider,
  serverEnv,
} from './env';
import {createHttpServer} from './http';
import {createMcpOAuthProxy} from './mcp-oauth-proxy';
import {noAppHandlers} from './no-app';
import {SignIn} from './sign-in';

export interface CloudServer {
  http: Server;
  /** One person's server: its host and paired devices. Absent when accounts sign in. */
  host?: Host;
  devices?: DeviceStore;
  /** Accounts' server: who signs in, and each account's host. */
  accounts?: {directory: AccountDirectory; hosts: AccountHosts; signIn: SignIn};
  close(): Promise<void>;
}

type Config = Pick<ServerConfig, 'dataDir' | 'secretKey' | 'webDir'> &
  Partial<
    Pick<
      ServerConfig,
      | 'databaseUrl'
      | 'foldersRoot'
      | 'publicUrl'
      | 'google'
      | 'allowedDomains'
      | 'allowedEmails'
      | 'gcsBucket'
      | 'hostIdleMs'
      | 'dataSchema'
      | 'dbPoolMax'
      | 'sandbox'
      | 'box'
      | 'mcpOAuthClients'
    >
  >;

/**
 * A cloud host served over HTTP. With a database it's an accounts' server: people sign in and each account gets a host
 * on Postgres. Without, it's one person's: devices pair with a code and the host keeps files. Not listening yet.
 */
export async function createCloudServer(
  config: Config,
  options: {
    cloudProvider?: CloudProvider;
    loadCatalog?: boolean;
    blobs?: BlobStore;
    telemetry?: TelemetryClient;
  } = {},
): Promise<CloudServer> {
  if (config.databaseUrl) return accountsServer(config, options);

  const publicUrl = (config.publicUrl ?? 'http://localhost:4317').replace(
    /\/$/,
    '',
  );

  const mcpOAuth = new ExternalOAuthCallback(
    `${publicUrl}${MCP_OAUTH_CALLBACK_PATH}`,
  );

  const mcpOAuthProxy = config.mcpOAuthClients
    ? createMcpOAuthProxy({
        clients: config.mcpOAuthClients,
        allowedRedirectUris: [
          ...new Set([
            DESKTOP_OAUTH_REDIRECT_URI,
            `${publicUrl}${MCP_OAUTH_CALLBACK_PATH}`,
            ...CLOUD_OAUTH_ORIGINS.map(
              origin => `${origin}${MCP_OAUTH_CALLBACK_PATH}`,
            ),
          ]),
        ],
      })
    : undefined;

  const env = serverEnv(
    config,
    options.cloudProvider ?? serverCloudProvider(config, config.dataDir),
    mcpOAuth,
    undefined,
    options.telemetry,
  );

  const host = await bootHost({
    // With a sandbox box, nothing an agent or the user writes runs in this process.
    env: config.sandbox === 'box' ? boxedEnv(env) : env,
    loadCatalog: options.loadCatalog,
    picksUpThreads: true,
  });

  const preview = previewHandler(
    id => threadAttachmentsDir(config.dataDir, id),
    undefined,
    undefined,
    () => stagedDir(config.dataDir),
  );

  const devices = new DeviceStore(config.dataDir);
  const http = createHttpServer({
    gate: deviceGate(
      devices,
      {
        dispatcher: host.dispatcher(() => noAppHandlers),
        events: host.events,
        preview,
      },
      {foldersRoot: config.foldersRoot},
    ),
    webDir: config.webDir,
    mcpOAuth,
    mcpOAuthProxy,
    telemetry: options.telemetry,
    publicUrl,
  });

  return {
    host,
    devices,
    http,
    async close() {
      mcpOAuth.close();
      http.closeAllConnections();
      await new Promise<void>(resolve => http.close(() => resolve()));
      await host.dispose();
    },
  };
}

async function accountsServer(
  config: Config,
  options: {
    cloudProvider?: CloudProvider;
    loadCatalog?: boolean;
    blobs?: BlobStore;
    telemetry?: TelemetryClient;
  },
): Promise<CloudServer> {
  const publicUrl = (config.publicUrl ?? 'http://localhost:4317').replace(
    /\/$/,
    '',
  );

  const mcpOAuth = new ExternalOAuthCallback(
    `${publicUrl}${MCP_OAUTH_CALLBACK_PATH}`,
  );

  const mcpOAuthProxy = config.mcpOAuthClients
    ? createMcpOAuthProxy({
        clients: config.mcpOAuthClients,
        allowedRedirectUris: [
          ...new Set([
            DESKTOP_OAUTH_REDIRECT_URI,
            `${publicUrl}${MCP_OAUTH_CALLBACK_PATH}`,
            ...CLOUD_OAUTH_ORIGINS.map(
              origin => `${origin}${MCP_OAUTH_CALLBACK_PATH}`,
            ),
          ]),
        ],
      })
    : undefined;

  const blobs =
    options.blobs ??
    (config.gcsBucket
      ? new GcsBlobStore({bucket: config.gcsBucket})
      : undefined);

  const pool = new SharedPgPool(config.databaseUrl!, {
    max: config.dbPoolMax,
  });

  await pool.ensureSchema('directory');
  const directorySql = pool.forSchema('directory');
  const directory = await AccountDirectory.open(directorySql);
  const hosts = new AccountHosts(
    {...config, databaseUrl: config.databaseUrl},
    {...options, mcpOAuthCallback: mcpOAuth, blobs, pool, wake: true},
  );

  await hosts.prepare();

  const signIn = new SignIn({
    publicUrl,
    google: config.google,
    allowedDomains: config.allowedDomains,
    allowedEmails: config.allowedEmails,
  });

  const http = createHttpServer({
    gate: accountGate(directory, hosts, signIn),
    webDir: config.webDir,
    mcpOAuth,
    mcpOAuthProxy,
    telemetry: options.telemetry,
    publicUrl,
    healthCheck: async () => {
      await directorySql.query('select 1');
      const mem = process.memoryUsage();

      return {
        pool: pool.stats(),
        memoryMb: {
          rss: Math.round(mem.rss / (1024 * 1024)),
          heapUsed: Math.round(mem.heapUsed / (1024 * 1024)),
        },
      };
    },
  });

  return {
    http,
    accounts: {directory, hosts, signIn},
    async close() {
      mcpOAuth.close();
      http.closeAllConnections();
      await new Promise<void>(resolve => http.close(() => resolve()));
      await hosts.close();
      await directorySql.close();
      await pool.close();
    },
  };
}
