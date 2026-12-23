import {mkdirSync} from 'node:fs';
import {rm} from 'node:fs/promises';
import {join} from 'node:path';

import {
  BindingBackend,
  type BlobStore,
  bootHost,
  buildSyncManifest,
  type Dispatcher,
  dispatchStorageRpc,
  ensureBlobHydrated,
  exportStorageSnapshot,
  exportSyncMeta,
  flushDataDirToBlobs,
  type Host,
  hostId,
  hydrateDataDirFromBlobs,
  hydrateThreadBlobs,
  importStorageSnapshot,
  importSyncMeta,
  importSyncThreadBatch,
  KeyCipher,
  migrate,
  type OAuthCallback,
  pgStorage,
  type PgStorage,
  plainCipher,
  PrefixedBlobStore,
  previewHandler,
  readSyncBlob,
  SharedPgPool,
  type SnapshotImportCount,
  stagedDir,
  type Storage,
  type StorageSnapshot,
  type SyncManifest,
  type SyncMeta,
  type SyncMetaResult,
  type SyncThreadBatch,
  type SyncThreadBatchResult,
  threadAttachmentsDir,
  transformAuthJson,
  transformModSecretsJson,
  unwrapPlain,
  writeSyncBlob,
} from '@n8n-werk/host';
import {noAppHandlers} from '@n8n-werk/host/http';
import {
  type BoxExecOptions,
  type BoxExecResult,
  type BoxPty,
  type BoxPtyOptions,
  type CloudProvider,
  dispatchCloudProviderRpc,
  RemotePtyRegistry,
  SandboxError,
} from '@n8n-werk/sandbox';
import {
  createScopedTelemetryClient,
  type TelemetryClient,
} from '@n8n-werk/telemetry';

import {type ServerConfig, serverCloudProvider, serverEnv} from './env';

/** Default time an inactive account host stays warm in memory before eviction. */
const DEFAULT_IDLE_MS = 30 * 60 * 1000;
/** How often the sweeper checks for idle hosts (clamped to `idleMs / 2` in tests). */
const DEFAULT_SWEEP_MS = 60 * 1000;

/** One account's host, running while anyone on it is connected. */
export interface AccountHost {
  host: Host;
  dispatcher: Dispatcher;
  preview: (req: Request) => Promise<Response>;
  storage: Storage;
  /** Local scratch folder holding hydrated blobs for this account. */
  dataDir: string;
  /** Account-scoped blob store when configured (e.g. GCS on Cloud Run). */
  blobs?: BlobStore;
}

interface Entry {
  account: AccountHost;
  lastUsedAt: number;
  internalListeners: number;
}

interface ProviderEntry {
  provider: CloudProvider;
  lastUsedAt: number;
}

interface LightStorageEntry {
  raw: PgStorage;
  target: Storage;
  lastUsedAt: number;
}

/** Lightweight cross-device change notification broadcast over `/api/sync/events`. */
export interface SyncChangeEvent {
  scope: 'all' | 'workspace' | 'documents' | 'thread';
  threadId?: string;
  origin?: string;
}

/** Default schema where the shared multi-tenant tables live (row-level isolated by `account_id`). */
const DEFAULT_DATA_SCHEMA = 'public';

/** Validates an account id before scoping a Postgres transaction or scratch folder to it. */
const validateAccountId = (accountId: string): string => {
  if (!/^[0-9a-f]{16}$/.test(accountId))
    throw new Error(`Invalid account id "${accountId}".`);

  return accountId;
};

/**
 * A host per account, started the first time the account is used and kept warm until idle or the server stops.
 * All accounts share one bounded `SharedPgPool` and one set of Postgres tables isolated by Row-Level Security
 * (`app.account_id` set via `SET LOCAL` per transaction). When a `BlobStore` is configured (GCS on Cloud Run),
 * attachments, saved previews, code guides and themes are backed by `accounts/<accountId>/...`.
 */
export class AccountHosts {
  private hosts = new Map<string, Entry>();
  private opening = new Map<string, Promise<AccountHost>>();
  private providers = new Map<string, ProviderEntry>();
  private lightStorage = new Map<string, LightStorageEntry>();
  private boxOwners = new Map<string, string>();
  private changeListeners = new Map<
    string,
    Set<(event: SyncChangeEvent) => void>
  >();
  private readonly ptys = new RemotePtyRegistry();
  private readonly cipher: KeyCipher;
  private sweepTimer?: ReturnType<typeof setInterval>;
  private readonly idleMs: number;
  private readonly now: () => number;
  private readonly pool: SharedPgPool;
  private readonly ownsPool: boolean;
  private readonly dataSchema: string;
  private schemaMigrated: Promise<void> | null = null;

  constructor(
    private readonly config: Pick<
      ServerConfig,
      'dataDir' | 'secretKey' | 'databaseUrl'
    > &
      Partial<
        Pick<
          ServerConfig,
          | 'sandbox'
          | 'daytonaApiKey'
          | 'daytonaApiUrl'
          | 'hostIdleMs'
          | 'dataSchema'
          | 'dbPoolMax'
        >
      >,
    private readonly options: {
      cloudProvider?: CloudProvider;
      loadCatalog?: boolean;
      mcpOAuthCallback?: OAuthCallback;
      blobs?: BlobStore;
      pool?: SharedPgPool;
      now?: () => number;
      telemetry?: TelemetryClient;
    } = {},
  ) {
    this.idleMs = config.hostIdleMs ?? DEFAULT_IDLE_MS;
    this.now = options.now ?? Date.now;
    this.dataSchema = config.dataSchema ?? DEFAULT_DATA_SCHEMA;
    this.cipher = new KeyCipher(config.secretKey);

    if (options.pool) {
      this.pool = options.pool;
      this.ownsPool = false;
    } else {
      this.pool = new SharedPgPool(config.databaseUrl!, {
        max: config.dbPoolMax,
      });

      this.ownsPool = true;
    }

    if (this.idleMs > 0) {
      const interval = Math.max(
        50,
        Math.min(DEFAULT_SWEEP_MS, Math.floor(this.idleMs / 2)),
      );

      this.sweepTimer = setInterval(() => {
        void this.evictIdle().catch(err =>
          console.error('Idle host eviction failed:', err),
        );
      }, interval);

      this.sweepTimer.unref();
    }
  }

  /** Runs shared-table migrations once per server startup (idempotent). */
  async prepare(): Promise<void> {
    if (!this.schemaMigrated) {
      this.schemaMigrated = (async () => {
        if (this.dataSchema !== 'public') {
          await this.pool.ensureSchema(this.dataSchema);
        }

        const adminSql = this.pool.forSchema(
          this.dataSchema === 'public' ? undefined : this.dataSchema,
        );

        await migrate(adminSql);
      })().catch(err => {
        this.schemaMigrated = null;
        throw err;
      });
    }

    await this.schemaMigrated;
  }

  /** Number of account hosts currently warm in memory. */
  get size(): number {
    return this.hosts.size;
  }

  /** Whether an account's host is currently warm in memory. */
  has(accountId: string): boolean {
    return this.hosts.has(accountId);
  }

  get(accountId: string): Promise<AccountHost> {
    const running = this.hosts.get(accountId);

    if (running) {
      running.lastUsedAt = this.now();

      return Promise.resolve(running.account);
    }

    const inFlight = this.opening.get(accountId);
    if (inFlight) return inFlight;

    const p = this.open(accountId)
      .then(made => {
        this.hosts.set(accountId, {
          account: made,
          lastUsedAt: this.now(),
          internalListeners: made.host.events.listenerCount,
        });

        return made;
      })
      .finally(() => {
        this.opening.delete(accountId);
      });

    this.opening.set(accountId, p);

    return p;
  }

  private async open(accountId: string): Promise<AccountHost> {
    validateAccountId(accountId);
    await this.prepare();

    const dataDir = join(this.config.dataDir, 'accounts', accountId);
    mkdirSync(dataDir, {recursive: true, mode: 0o700});

    const blobs = this.options.blobs
      ? new PrefixedBlobStore(this.options.blobs, `accounts/${accountId}`)
      : undefined;

    if (blobs) {
      await hydrateDataDirFromBlobs(blobs, dataDir);
    }

    const sql = this.pool.forAccount(
      accountId,
      this.dataSchema === 'public' ? undefined : this.dataSchema,
    );

    const storage = pgStorage(sql, {
      accountId,
      workspace: records =>
        new BindingBackend(
          records,
          hostId(dataDir),
          undefined,
          undefined,
          dataDir,
        ),
      sharedWriter: true,
    });

    const baseTelemetry = this.options.telemetry;
    const accountTelemetry: TelemetryClient | undefined = baseTelemetry
      ? createScopedTelemetryClient(baseTelemetry, {distinctId: accountId})
      : undefined;

    const host = await bootHost({
      env: serverEnv(
        {dataDir, secretKey: this.config.secretKey},
        this.getCloudProviderOptional(accountId),
        this.options.mcpOAuthCallback,
        accountId,
        accountTelemetry,
      ),
      loadCatalog: this.options.loadCatalog,
      storage: blobs ? {...storage, blobs} : storage,
    });

    // Forward warm web/mobile host mutations to lightweight `/api/sync/events` subscribers (e.g. desktop).
    host.events.subscribe(name => {
      if (name === 'workspaceChanged') {
        this.publishChange(accountId, {scope: 'workspace'});
      } else if (name === 'settingsChanged') {
        this.publishChange(accountId, {scope: 'documents'});
      }
    });

    const rawPreview = previewHandler(
      id => threadAttachmentsDir(dataDir, id),
      undefined,
      undefined,
      () => stagedDir(dataDir),
      blobs ? key => ensureBlobHydrated(blobs, dataDir, key) : undefined,
    );

    const preview = async (req: Request): Promise<Response> => {
      const first = await rawPreview(req);
      if (first.status !== 404 || !blobs) return first;

      // Lazy on-demand hydration for thread attachments & saved previews (threads/<threadId>/...).
      try {
        const parsed = new URL(req.url);
        let hostSegment = parsed.hostname;

        if (parsed.protocol === 'http:' || parsed.protocol === 'https:') {
          const rest = parsed.pathname.replace(
            /^\/_preview\/(?:~[^/]+\/)?/,
            '',
          );

          hostSegment = rest.split('/')[0] ?? '';
        }

        const threadMatch =
          /^([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})\./i.exec(
            hostSegment,
          );

        if (threadMatch?.[1]) {
          const hydrated = await hydrateThreadBlobs(
            blobs,
            dataDir,
            threadMatch[1],
          );

          if (hydrated > 0) return rawPreview(req);
        }
      } catch {
        // Ignore malformed preview URLs; return the original 404.
      }

      return first;
    };

    return {
      host,
      dispatcher: host.dispatcher(() => noAppHandlers),
      preview,
      storage,
      dataDir,
      blobs,
    };
  }

  /**
   * Evicts account hosts that have no connected event-stream subscribers and haven't been used for `idleMs`.
   * Flushes any local blobs to `BlobStore` before disposing so nothing is lost on stateless containers.
   */
  async evictIdle(): Promise<string[]> {
    if (this.idleMs <= 0) return [];
    const cutoff = this.now() - this.idleMs;
    const evicted: string[] = [];

    for (const [accountId, entry] of this.hosts.entries()) {
      if (entry.lastUsedAt > cutoff) continue;

      if (entry.account.host.events.listenerCount > entry.internalListeners) {
        entry.lastUsedAt = this.now();
        continue;
      }

      this.hosts.delete(accountId);
      evicted.push(accountId);
      await this.disposeEntry(entry.account);
    }

    // Evict idle lightweight storage handles so PgThreadLog caches don't grow unbounded across inactive accounts.
    for (const [accountId, entry] of this.lightStorage.entries()) {
      if (entry.lastUsedAt <= cutoff) {
        this.lightStorage.delete(accountId);
      }
    }

    // Evict idle cached cloud providers when no warm host or active PTY is using them.
    for (const [accountId, entry] of this.providers.entries()) {
      if (
        entry.lastUsedAt <= cutoff &&
        !this.hosts.has(accountId) &&
        this.ptys.countForAccount(accountId) === 0
      ) {
        this.providers.delete(accountId);
      }
    }

    return evicted;
  }

  private async disposeEntry(account: AccountHost): Promise<void> {
    let flushed = false;

    try {
      if (account.blobs) {
        await flushDataDirToBlobs(account.blobs, account.dataDir)
          .then(() => {
            flushed = true;
          })
          .catch(err => {
            console.error('Failed to flush account blobs before dispose:', err);
          });
      }
    } finally {
      await account.host.dispose();
    }

    // Reclaim Cloud Run's in-memory tmpfs once local thread blobs are safely flushed to GCS.
    if (account.blobs && flushed) {
      await rm(join(account.dataDir, 'threads'), {
        recursive: true,
        force: true,
      }).catch(() => {});
    }
  }

  /** Exports an account's storage snapshot (with `auth.json` decrypted for transfer over the authenticated channel). */
  async exportSnapshot(accountId: string): Promise<StorageSnapshot> {
    const account = await this.get(accountId);
    const cipher = new KeyCipher(this.config.secretKey);

    return exportStorageSnapshot(account.storage, cipher, account.dataDir);
  }

  /**
   * Merges a desktop snapshot into the account's storage (adding missing projects/threads/settings and newer local
   * edits without clobbering newer account rows), restores any bundled blobs, then reloads the account's running host
   * so connected clients see the new data.
   */
  async importSnapshot(
    accountId: string,
    snapshot: StorageSnapshot,
  ): Promise<SnapshotImportCount> {
    const account = await this.get(accountId);
    const cipher = new KeyCipher(this.config.secretKey);
    const count = await importStorageSnapshot(
      account.storage,
      snapshot,
      'merge',
      cipher,
      account.dataDir,
    );

    if (account.blobs && count.blobs > 0) {
      await flushDataDirToBlobs(account.blobs, account.dataDir).catch(err => {
        console.error('Failed to flush imported blobs to BlobStore:', err);
      });
    }

    // Tear down the cached host so the next request reopens with fresh in-memory stores & settings.
    if (this.hosts.get(accountId)?.account === account) {
      this.hosts.delete(accountId);
      await this.disposeEntry(account);
    }

    return count;
  }

  /** Lightweight inventory of thread versions and blob hashes for chunked/resumable sync. */
  async syncManifest(accountId: string): Promise<SyncManifest> {
    const account = await this.get(accountId);

    return buildSyncManifest(account.storage, {
      dataDir: account.dataDir,
      blobs: account.blobs,
    });
  }

  /** Exports workspace records, documents (`auth.json` decrypted), and logs without thread histories or blobs. */
  async exportSyncMeta(accountId: string): Promise<SyncMeta> {
    const account = await this.get(accountId);
    const cipher = new KeyCipher(this.config.secretKey);

    return exportSyncMeta(account.storage, cipher);
  }

  /** Imports workspace records, documents, and logs, then reloads the warm host so connected clients see them. */
  async importSyncMeta(
    accountId: string,
    meta: SyncMeta,
    mode: 'merge' | 'replace' = 'merge',
    clientHostId?: string,
  ): Promise<SyncMetaResult> {
    const account = await this.get(accountId);
    const cipher = new KeyCipher(this.config.secretKey);

    let targetStorage = account.storage;

    if (clientHostId) {
      const sql = this.pool.forAccount(
        accountId,
        this.dataSchema === 'public' ? undefined : this.dataSchema,
      );

      const raw = pgStorage(sql, {accountId, sharedWriter: true});
      targetStorage = {
        ...raw,
        workspace: new BindingBackend(raw.workspace, clientHostId),
        ...(account.blobs && {blobs: account.blobs}),
      };
    }

    const result = await importSyncMeta(targetStorage, meta, mode, cipher);

    if (this.hosts.get(accountId)?.account === account) {
      this.hosts.delete(accountId);
      await this.disposeEntry(account);
    }

    return result;
  }

  /** Reads a batch of thread histories by id for chunked sign-out copy-down. */
  async exportSyncThreads(
    accountId: string,
    ids: readonly string[],
  ): Promise<Record<string, unknown>> {
    const account = await this.get(accountId);
    const threads: Record<string, unknown> = {};

    for (const id of ids) {
      if ((await account.storage.threadLog.version(id)) === 0) continue;
      threads[id] = await account.storage.threadLog.read(id);
    }

    return threads;
  }

  /** Imports one chunk of thread histories into the account's storage. */
  async importSyncThreads(
    accountId: string,
    batch: SyncThreadBatch,
  ): Promise<SyncThreadBatchResult> {
    const account = await this.get(accountId);

    return importSyncThreadBatch(account.storage, batch);
  }

  /** Reads one blob by key for chunked sign-out copy-down. */
  async readSyncBlob(
    accountId: string,
    key: string,
  ): Promise<Uint8Array | undefined> {
    const account = await this.get(accountId);

    return readSyncBlob(key, {dataDir: account.dataDir, blobs: account.blobs});
  }

  /** Writes one blob by key directly to local scratch and GCS (if configured). */
  async writeSyncBlob(
    accountId: string,
    key: string,
    bytes: Uint8Array,
  ): Promise<void> {
    const account = await this.get(accountId);

    await writeSyncBlob(key, bytes, {
      dataDir: account.dataDir,
      blobs: account.blobs,
    });
  }

  /** Writes a batch of small blobs in parallel (concurrency 16) to local scratch and GCS. */
  async writeSyncBlobBatch(
    accountId: string,
    entries: readonly {key: string; bytes: Uint8Array}[],
  ): Promise<{written: number; bytes: number}> {
    const account = await this.get(accountId);
    const CONCURRENCY = 16;
    let totalBytes = 0;

    for (let i = 0; i < entries.length; i += CONCURRENCY) {
      const slice = entries.slice(i, i + CONCURRENCY);
      await Promise.all(
        slice.map(async ({key, bytes}) => {
          await writeSyncBlob(key, bytes, {
            dataDir: account.dataDir,
            blobs: account.blobs,
          });

          totalBytes += bytes.byteLength;
        }),
      );
    }

    return {written: entries.length, bytes: totalBytes};
  }

  /**
   * Subscribes a lightweight change listener for `accountId` (used by `GET /api/sync/events`).
   * Does NOT boot an `AccountHost`, hydrate GCS blobs, or block `evictIdle()`.
   */
  subscribeChanges(
    accountId: string,
    listener: (event: SyncChangeEvent) => void,
  ): () => void {
    validateAccountId(accountId);
    let set = this.changeListeners.get(accountId);

    if (!set) {
      set = new Set();
      this.changeListeners.set(accountId, set);
    }

    set.add(listener);

    return () => {
      const current = this.changeListeners.get(accountId);
      if (!current) return;
      current.delete(listener);
      if (current.size === 0) this.changeListeners.delete(accountId);
    };
  }

  /** Publishes a lightweight change notification to in-process subscribers and best-effort Postgres `NOTIFY`. */
  publishChange(accountId: string, event: SyncChangeEvent): void {
    const listeners = this.changeListeners.get(accountId);

    if (listeners) {
      for (const fn of listeners) {
        try {
          fn(event);
        } catch {
          // Listener errors must never disrupt storage writes.
        }
      }
    }

    // Best-effort cross-instance Postgres NOTIFY for multi-instance Cloud Run deployments.
    const payload = JSON.stringify({accountId, ...event});

    if (payload.length < 7500) {
      const sql = this.pool.forSchema(
        this.dataSchema === 'public' ? undefined : this.dataSchema,
      );

      void sql
        .query("select pg_notify('account_changes', $1)", [payload])
        .catch(() => {});
    }
  }

  /**
   * Returns a cached lightweight `Storage` handle for `accountId` (no `AccountHost`, no GCS blob hydration).
   * Keeps `PgThreadLog.kept` row hashes warm across desktop `storageRpc` calls so incremental saves skip
   * re-fetching existing row hashes from Postgres.
   */
  private getLightStorage(accountId: string): LightStorageEntry {
    const cached = this.lightStorage.get(accountId);

    if (cached) {
      cached.lastUsedAt = this.now();

      return cached;
    }

    const sql = this.pool.forAccount(
      accountId,
      this.dataSchema === 'public' ? undefined : this.dataSchema,
    );

    const blobs = this.options.blobs
      ? new PrefixedBlobStore(this.options.blobs, `accounts/${accountId}`)
      : undefined;

    const raw = pgStorage(sql, {accountId, sharedWriter: true});
    const cipher = this.cipher;

    const documents: Storage['documents'] = {
      read: async name => {
        const text = await raw.documents.read(name);
        if (text === undefined) return text;

        if (name === 'auth.json') {
          return transformAuthJson(text, v =>
            plainCipher.encrypt(unwrapPlain(cipher.decrypt(v) ?? v)),
          );
        }

        if (name === 'mod-secrets.json') {
          return transformModSecretsJson(text, v =>
            plainCipher.encrypt(unwrapPlain(cipher.decrypt(v) ?? v)),
          );
        }

        return text;
      },
      write: (name, text) => {
        const payload =
          name === 'auth.json'
            ? transformAuthJson(text, v => cipher.encrypt(unwrapPlain(v)))
            : name === 'mod-secrets.json'
              ? transformModSecretsJson(text, v =>
                  cipher.encrypt(unwrapPlain(v)),
                )
              : text;

        return raw.documents.write(name, payload);
      },
      version: name => raw.documents.version(name),
      setAside: (name, reason) => raw.documents.setAside(name, reason),
    };

    const target: Storage = {
      ...raw,
      documents,
      ...(blobs && {blobs}),
    };

    const entry: LightStorageEntry = {raw, target, lastUsedAt: this.now()};
    this.lightStorage.set(accountId, entry);

    return entry;
  }

  /**
   * Executes a `Storage` RPC operation directly against the account's Cloud SQL tables (`sharedWriter: true`)
   * without applying the server's `BindingBackend`, so remote desktop hosts can apply their own `hostId` bindings
   * while sharing Cloud SQL as the single source of truth.
   *
   * `auth.json` is decrypted on read and encrypted on write with the server's `KeyCipher` so desktop (`plainCipher`)
   * and cloud web/mobile hosts (`KeyCipher`) share the same secrets document seamlessly.
   */
  async storageRpc(
    accountId: string,
    op: string,
    args: unknown[],
    origin?: string,
  ): Promise<unknown> {
    validateAccountId(accountId);
    await this.prepare();

    const {target} = this.getLightStorage(accountId);
    const result = await dispatchStorageRpc(target, op, args);

    const patchSkipped =
      op === 'threadLog.writePatch' &&
      !(result as {applied?: boolean} | null)?.applied;

    const recoverSkipped =
      op === 'threadLog.recover' &&
      !(result as {recovered?: boolean} | null)?.recovered;

    // Refresh any warm web/mobile host in place on mutating writes instead of evicting it:
    // evicting kills active cloud turns, stops Daytona sandboxes, and strands open SSE streams.
    if (
      !patchSkipped &&
      !recoverSkipped &&
      (op === 'workspace.write' ||
        op === 'documents.write' ||
        op === 'documents.setAside' ||
        op === 'threadLog.write' ||
        op === 'threadLog.writePatch' ||
        op === 'threadLog.recover' ||
        op === 'threadLog.writeBatch' ||
        op === 'threadLog.remove' ||
        op === 'logs.append' ||
        op === 'logs.replace' ||
        op === 'blobs.put' ||
        op === 'blobs.delete' ||
        op === 'blobs.deletePrefix')
    ) {
      const warm = this.hosts.get(accountId);

      if (warm) {
        const ctx = warm.account.host.context;

        if (
          op === 'workspace.write' ||
          op === 'documents.write' ||
          op === 'documents.setAside'
        ) {
          await ctx.syncFromDisk().catch(() => {});
          ctx.broadcastWorkspace();
        } else if (
          op === 'threadLog.write' ||
          op === 'threadLog.writePatch' ||
          op === 'threadLog.recover' ||
          op === 'threadLog.remove'
        ) {
          const threadId = typeof args[0] === 'string' ? args[0] : undefined;

          if (threadId && !ctx.threads.running(threadId)) {
            ctx.threads.discard(threadId);
            if (ctx.store.activeThreadId === threadId) ctx.broadcastSession();
          }

          ctx.broadcastWorkspace();
        } else if (op === 'threadLog.writeBatch') {
          ctx.broadcastWorkspace();
        }
      }

      // Broadcast scoped lightweight change notification (tagging `origin` so the writer ignores its own echo).
      if (op === 'workspace.write') {
        this.publishChange(accountId, {scope: 'workspace', origin});
      } else if (op === 'documents.write' || op === 'documents.setAside') {
        this.publishChange(accountId, {scope: 'documents', origin});
      } else if (
        op === 'threadLog.write' ||
        op === 'threadLog.writePatch' ||
        op === 'threadLog.recover' ||
        op === 'threadLog.remove'
      ) {
        const threadId = typeof args[0] === 'string' ? args[0] : undefined;
        this.publishChange(
          accountId,
          threadId
            ? {scope: 'thread', threadId, origin}
            : {scope: 'all', origin},
        );
      } else if (op === 'threadLog.writeBatch') {
        this.publishChange(accountId, {scope: 'all', origin});
      }
    }

    return result;
  }

  /**
   * Returns a cached `CloudProvider` for `accountId` when configured, or `undefined`.
   * Reusing one instance per account keeps Daytona toolbox URLs, in-flight wake deduplication,
   * and zsh readiness warm across both web/mobile hosts and desktop RPC calls.
   */
  private getCloudProviderOptional(
    accountId: string,
  ): CloudProvider | undefined {
    validateAccountId(accountId);
    if (this.options.cloudProvider) return this.options.cloudProvider;

    const cached = this.providers.get(accountId);

    if (cached) {
      cached.lastUsedAt = this.now();

      return cached.provider;
    }

    const dataDir = join(this.config.dataDir, 'accounts', accountId);
    mkdirSync(dataDir, {recursive: true});

    const provider = serverCloudProvider(this.config, dataDir);

    if (provider) {
      this.providers.set(accountId, {provider, lastUsedAt: this.now()});
    }

    return provider;
  }

  private getCloudProvider(accountId: string): CloudProvider {
    const provider = this.getCloudProviderOptional(accountId);

    if (!provider) {
      throw new SandboxError(
        'Cloud sandboxes are not configured on this server yet.',
        503,
      );
    }

    return provider;
  }

  /**
   * Verifies that `boxId` belongs to `accountId` before forwarding any sandbox operation, preventing
   * cross-account IDOR when accounts share a server-managed Daytona API key.
   */
  private async assertBoxOwned(
    accountId: string,
    boxId: string,
  ): Promise<void> {
    const knownOwner = this.boxOwners.get(boxId);
    if (knownOwner === accountId) return;

    if (knownOwner && knownOwner !== accountId) {
      throw new SandboxError('Sandbox does not belong to this account.', 403);
    }

    // Cold-instance fallback: check whether this account's workspace references `boxId`.
    await this.prepare();
    const {raw} = this.getLightStorage(accountId);
    const [projects, threads] = await Promise.all([
      raw.records.load('projects') as Promise<
        Array<{cloud?: {boxId?: string}}>
      >,
      raw.records.load('threads') as Promise<Array<{cloudBoxId?: string}>>,
    ]);

    const owned =
      projects.some(p => p.cloud?.boxId === boxId) ||
      threads.some(t => t.cloudBoxId === boxId);

    if (!owned) {
      throw new SandboxError('Sandbox does not belong to this account.', 403);
    }

    this.boxOwners.set(boxId, accountId);
  }

  /**
   * Executes a `CloudProvider` RPC operation using this server's managed sandbox provider (Daytona or local boxes),
   * keeping server-side provider credentials off desktop clients while allowing opt-in cloud sandboxes from desktop.
   */
  async cloudProviderRpc(
    accountId: string,
    op: string,
    args: unknown[],
  ): Promise<unknown> {
    const provider = this.getCloudProvider(accountId);

    if (op === 'create' && args[0] && typeof args[0] === 'object') {
      const opts = args[0] as {
        labels?: Record<string, string>;
        size?: 'small' | 'medium' | 'large';
      };

      const tagged = {
        ...opts,
        labels: {...opts.labels, account: accountId},
      };

      const createdId = (await dispatchCloudProviderRpc(provider, op, [
        tagged,
      ])) as string;

      if (typeof createdId === 'string' && createdId) {
        this.boxOwners.set(createdId, accountId);
      }

      return createdId;
    }

    const boxId = typeof args[0] === 'string' ? args[0] : '';

    if (boxId) {
      await this.assertBoxOwned(accountId, boxId);
    }

    const result = await dispatchCloudProviderRpc(provider, op, args);

    if (op === 'delete' && boxId) {
      this.boxOwners.delete(boxId);
    }

    return result;
  }

  /** Runs a streaming `exec` on the account's cached cloud provider with live `onChunk` and `AbortSignal`. */
  async cloudProviderExecStream(
    accountId: string,
    boxId: string,
    command: string,
    opts?: BoxExecOptions,
  ): Promise<BoxExecResult> {
    const provider = this.getCloudProvider(accountId);
    await this.assertBoxOwned(accountId, boxId);

    return provider.exec(boxId, command, opts);
  }

  /** Opens an interactive PTY session on the account's cached cloud provider. */
  async openCloudPty(
    accountId: string,
    boxId: string,
    opts: BoxPtyOptions,
  ): Promise<{ptyId: string; pty: BoxPty}> {
    const provider = this.getCloudProvider(accountId);
    await this.assertBoxOwned(accountId, boxId);

    return this.ptys.open(accountId, provider, boxId, opts);
  }

  writeCloudPty(accountId: string, ptyId: string, data: string): boolean {
    return this.ptys.write(accountId, ptyId, data);
  }

  resizeCloudPty(
    accountId: string,
    ptyId: string,
    cols: number,
    rows: number,
  ): boolean {
    return this.ptys.resize(accountId, ptyId, cols, rows);
  }

  killCloudPty(accountId: string, ptyId: string): boolean {
    return this.ptys.kill(accountId, ptyId);
  }

  async close(): Promise<void> {
    if (this.sweepTimer) {
      clearInterval(this.sweepTimer);
      this.sweepTimer = undefined;
    }

    this.ptys.closeAll();
    this.providers.clear();
    this.lightStorage.clear();
    this.boxOwners.clear();
    this.changeListeners.clear();
    const pending = [...this.opening.values()];
    if (pending.length) await Promise.allSettled(pending);
    const all = [...this.hosts.values()].map(e => e.account);
    this.hosts.clear();
    await Promise.all(all.map(account => this.disposeEntry(account)));
    if (this.ownsPool) await this.pool.close();
  }
}
