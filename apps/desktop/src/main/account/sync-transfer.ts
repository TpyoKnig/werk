import {
  buildSyncManifest,
  diffSyncManifests,
  EAGER_BLOB_PREFIXES,
  exportSyncMeta,
  hostId,
  importSyncMeta,
  importSyncThreadBatch,
  lockedSecretCount,
  LockedSecretsError,
  openStorage,
  optimizeStorage as optimizeLocalStorage,
  readSyncBlob,
  SYNC_BLOB_BATCH_BYTES,
  SYNC_SMALL_BLOB_BYTES,
  SYNC_THREAD_BATCH_BYTES,
  type SyncBlobBatch,
  type SyncManifest,
  type SyncMeta,
  writeSyncBlob,
} from '@n8n-werk/host/desktop';
import {API_ROUTES} from '@n8n-werk/protocol/constants';
import type {AccountSyncProgress} from '@n8n-werk/protocol/host-api/types';

import {localSecretCipher} from '../secret-key';
import {serverFlag} from '../server-flag';
import {gzipAsync, runWithConcurrency, withRetry} from './oauth';
import type {
  PendingBackgroundSync,
  StoredAccountSession,
} from './session-store';

/** Number of most recent threads synced before switching the app to signed-in mode (~5–10s). */
const PRIORITY_THREAD_COUNT = 25;
/** Concurrent thread batch uploads (`POST /api/sync/threads`); matches the server's 3-slot semaphore. */
const THREAD_BATCH_CONCURRENCY = 3;
/** Concurrent small-blob batch uploads (`POST /api/sync/blobs-batch`). */
const SMALL_BLOB_BATCH_CONCURRENCY = 2;
/** Concurrent large-blob uploads (`PUT /api/sync/blob`). */
const LARGE_BLOB_CONCURRENCY = 4;

export interface AccountSyncTransferDeps {
  dataDir: () => string;
  setSyncProgress: (progress: AccountSyncProgress | undefined) => void;
  writePendingSync: (state: PendingBackgroundSync) => void;
  clearPendingSync: () => void;
}

/** Handles bulk upload and download of manifests, threads, blobs, and metadata between local storage and cloud sync endpoints. */
export class AccountSyncTransfer {
  private blobBatchSupported = true;

  constructor(private readonly deps: AccountSyncTransferDeps) {}

  /**
   * Uploads local data to the cloud account:
   * 1. Diff local and remote manifests.
   * 2. Upload eager blobs (themes, skills, bots).
   * 3. Upload the 25 most recent threads in parallel ~2 MiB gzipped batches.
   * 4. Commit workspace metadata (`POST /api/sync/meta`) so the app can switch to signed-in immediately.
   * 5. Persist any remaining older threads & attachments/previews to `pending-cloud-sync.json` for silent,
   *    resumable background upload.
   *
   * Returns `true` when there is background work queued to run after `onSignedIn`.
   */
  async uploadLocalToAccount(
    session: StoredAccountSession,
    signal?: AbortSignal,
  ): Promise<boolean> {
    if (signal?.aborted) return false;

    const dir = this.deps.dataDir();

    this.deps.setSyncProgress({
      direction: 'upload',
      stage: 'preparing',
      label: 'Optimizing local storage…',
      done: 0,
      total: 0,
      bytesDone: 0,
      bytesTotal: 0,
    });

    try {
      await optimizeLocalStorage(dir, {signal});
    } catch (err) {
      if (!signal?.aborted) {
        console.warn('Local storage optimization before sync failed:', err);
      }
    }

    if (signal?.aborted) return false;

    const opened = await openStorage(dir, serverFlag(dir));

    try {
      if (signal?.aborted) return false;

      // Before anything is uploaded: secrets the keychain can't unlock now would reach the account as ciphertext and
      // be kept there over the real key (`exportSyncMeta` checks again).
      const locked = await lockedSecretCount(
        opened.storage,
        localSecretCipher(dir),
      );

      if (locked > 0) throw new LockedSecretsError(locked);

      this.deps.setSyncProgress({
        direction: 'upload',
        stage: 'preparing',
        label: 'Checking what needs to sync…',
        done: 0,
        total: 0,
        bytesDone: 0,
        bytesTotal: 0,
      });

      const [localManifest, remoteManifest] = await Promise.all([
        buildSyncManifest(opened.storage, {dataDir: dir}),
        this.fetchJson<SyncManifest>(session, API_ROUTES.syncManifest, signal),
      ]);

      if (signal?.aborted) return false;

      const diff = diffSyncManifests(localManifest, remoteManifest, 'merge');
      const totalThreads = Object.keys(localManifest.threads).length;

      // Sort missing/newer threads newest-first so the user's active & recent conversations land first.
      const sortedThreadIds = [...diff.threadIds].sort((a, b) => {
        const ua = localManifest.threads[a]?.updatedAt ?? 0;
        const ub = localManifest.threads[b]?.updatedAt ?? 0;

        return ub - ua;
      });

      const priorityThreadIds = sortedThreadIds.slice(0, PRIORITY_THREAD_COUNT);
      const backgroundThreadIds = sortedThreadIds.slice(PRIORITY_THREAD_COUNT);

      const eagerPrefixes = EAGER_BLOB_PREFIXES.map(p => `${p}/`);
      const eagerBlobKeys: string[] = [];
      const backgroundBlobKeys: string[] = [];
      const blobSizes: Record<string, number> = {};

      for (const key of diff.blobKeys) {
        blobSizes[key] = localManifest.blobs[key]?.size ?? 0;

        if (eagerPrefixes.some(p => key.startsWith(p))) {
          eagerBlobKeys.push(key);
        } else {
          backgroundBlobKeys.push(key);
        }
      }

      // Step 1: upload small eager config blobs (themes, skills, bots).
      if (eagerBlobKeys.length > 0) {
        const eagerBytes = eagerBlobKeys.reduce(
          (sum, k) => sum + (blobSizes[k] ?? 0),
          0,
        );

        let eagerDone = 0;
        let eagerBytesDone = 0;

        this.deps.setSyncProgress({
          direction: 'upload',
          stage: 'blobs',
          label: `Syncing workspace assets (0 / ${eagerBlobKeys.length})…`,
          done: 0,
          total: eagerBlobKeys.length,
          bytesDone: 0,
          bytesTotal: eagerBytes,
          alreadySynced: diff.alreadySyncedThreads,
        });

        await this.uploadBlobsBatched(
          session,
          dir,
          eagerBlobKeys,
          blobSizes,
          signal,
          (count, bytes) => {
            eagerDone += count;
            eagerBytesDone += bytes;
            this.deps.setSyncProgress({
              direction: 'upload',
              stage: 'blobs',
              label: `Syncing workspace assets (${eagerDone} / ${eagerBlobKeys.length})…`,
              done: eagerDone,
              total: eagerBlobKeys.length,
              bytesDone: eagerBytesDone,
              bytesTotal: eagerBytes,
              alreadySynced: diff.alreadySyncedThreads,
            });
          },
        );
      }

      // Step 2: upload the 25 most recent threads in parallel ~2 MiB gzipped batches.
      if (priorityThreadIds.length > 0 && !signal?.aborted) {
        let priorityDone = 0;

        this.deps.setSyncProgress({
          direction: 'upload',
          stage: 'threads',
          label: `Syncing recent threads (0 / ${priorityThreadIds.length})…`,
          done: 0,
          total: priorityThreadIds.length,
          bytesDone: 0,
          bytesTotal: 0,
          alreadySynced: diff.alreadySyncedThreads,
        });

        await this.uploadThreadIdsInParallel(
          session,
          opened.storage.threadLog,
          priorityThreadIds,
          signal,
          sentIds => {
            priorityDone += sentIds.length;
            this.deps.setSyncProgress({
              direction: 'upload',
              stage: 'threads',
              label: `Syncing recent threads (${priorityDone} / ${priorityThreadIds.length})…`,
              done: priorityDone,
              total: priorityThreadIds.length,
              bytesDone: 0,
              bytesTotal: 0,
              alreadySynced: diff.alreadySyncedThreads,
            });
          },
        );
      }

      if (signal?.aborted) return false;

      // Step 3: commit workspace metadata so the user can enter signed-in mode immediately.
      this.deps.setSyncProgress({
        direction: 'upload',
        stage: 'meta',
        label: 'Finishing upload…',
        done: 1,
        total: 1,
        bytesDone: 0,
        bytesTotal: 0,
        alreadySynced: diff.alreadySyncedThreads,
      });

      // The account's server gets the secrets as they are, over its authenticated channel, and encrypts them itself.
      const meta = await exportSyncMeta(opened.storage, localSecretCipher(dir));
      await withRetry(
        () =>
          this.postGzipJson(
            session,
            API_ROUTES.syncMeta,
            {...meta, mode: 'merge', hostId: hostId(dir)},
            signal,
          ),
        3,
        signal,
      );

      // Step 4: persist remaining older threads & blobs for silent background sync.
      if (signal?.aborted) return false;

      const hasPending =
        backgroundThreadIds.length > 0 || backgroundBlobKeys.length > 0;

      if (hasPending) {
        const bgSizes: Record<string, number> = {};
        for (const k of backgroundBlobKeys) bgSizes[k] = blobSizes[k] ?? 0;

        this.deps.writePendingSync({
          version: 1,
          accountId: session.accountId,
          serverUrl: session.serverUrl,
          threadIds: backgroundThreadIds,
          blobKeys: backgroundBlobKeys,
          totalThreads,
          alreadySyncedThreads:
            diff.alreadySyncedThreads + priorityThreadIds.length,
          blobSizes: bgSizes,
        });
      } else {
        this.deps.clearPendingSync();
      }

      return hasPending;
    } finally {
      await opened.storage.close?.();
    }
  }

  /**
   * Unified cutover gate for transitioning the desktop from local storage to the remote cloud host.
   * Used by both `signIn()` (when `autoSync` is enabled) and `runManualUpload()` (when `!isSessionSynced(session)`).
   *
   * Guarantees:

  /** Reads `threadIds` into ~2 MiB batches and uploads up to `THREAD_BATCH_CONCURRENCY` batches in parallel. */
  async uploadThreadIdsInParallel(
    session: StoredAccountSession,
    threadLog: {read(id: string): Promise<unknown>},
    threadIds: readonly string[],
    signal: AbortSignal | undefined,
    onBatchDone: (sentIds: string[]) => void,
  ): Promise<void> {
    interface ThreadChunk {
      ids: string[];
      threads: Record<string, unknown>;
    }

    const inFlight = new Set<Promise<void>>();

    const enqueue = async (chunk: ThreadChunk) => {
      const p = (async () => {
        if (signal?.aborted) return;

        await withRetry(
          () =>
            this.postGzipJson(
              session,
              API_ROUTES.syncThreads,
              {
                version: 1 as const,
                mode: 'merge' as const,
                threads: chunk.threads,
              },
              signal,
            ),
          3,
          signal,
        );

        if (!signal?.aborted) onBatchDone(chunk.ids);
      })();

      inFlight.add(p);
      void p.finally(() => inFlight.delete(p));

      if (inFlight.size >= THREAD_BATCH_CONCURRENCY) {
        await Promise.race(inFlight);
      }
    };

    let currentIds: string[] = [];
    let currentThreads: Record<string, unknown> = {};
    let currentBytes = 0;

    try {
      for (const id of threadIds) {
        if (signal?.aborted) break;
        const data = await threadLog.read(id);
        const est = Buffer.byteLength(JSON.stringify(data), 'utf8');

        if (
          currentIds.length > 0 &&
          currentBytes + est > SYNC_THREAD_BATCH_BYTES
        ) {
          await enqueue({ids: currentIds, threads: currentThreads});
          currentIds = [];
          currentThreads = {};
          currentBytes = 0;
        }

        currentIds.push(id);
        currentThreads[id] = data;
        currentBytes += est;

        if (currentBytes >= SYNC_THREAD_BATCH_BYTES) {
          await enqueue({ids: currentIds, threads: currentThreads});
          currentIds = [];
          currentThreads = {};
          currentBytes = 0;
        }
      }

      if (currentIds.length > 0 && !signal?.aborted) {
        await enqueue({ids: currentIds, threads: currentThreads});
      }

      await Promise.all(inFlight);
    } finally {
      await Promise.allSettled(inFlight);
    }
  }

  /**
   * Uploads blobs efficiently: packs small files (<256 KiB) into ~2 MiB gzipped batches (`POST /api/sync/blobs-batch`,
   * with automatic fallback to `PUT /api/sync/blob` on older servers) and streams large files individually in parallel.
   */
  async uploadBlobsBatched(
    session: StoredAccountSession,
    dir: string,
    keys: readonly string[],
    sizes: Record<string, number>,
    signal: AbortSignal | undefined,
    onProgress: (count: number, bytes: number, uploadedKeys: string[]) => void,
  ): Promise<void> {
    const smallKeys: string[] = [];
    const largeKeys: string[] = [];

    for (const key of keys) {
      const sz = sizes[key] ?? 0;

      if (sz < SYNC_SMALL_BLOB_BYTES) {
        smallKeys.push(key);
      } else {
        largeKeys.push(key);
      }
    }

    const uploadSingle = async (key: string, bytes: Uint8Array) => {
      await withRetry(
        async () => {
          const res = await fetch(
            `${session.serverUrl}${API_ROUTES.syncBlob}?key=${encodeURIComponent(key)}`,
            {
              method: 'PUT',
              headers: {
                authorization: `Bearer ${session.token}`,
                'content-type': 'application/octet-stream',
              },
              body: Buffer.from(bytes),
              signal,
            },
          );

          if (!res.ok) {
            const text = await res.text().catch(() => '');
            throw new Error(
              `Upload blob ${key} failed (${res.status})${text ? `: ${text}` : ''}.`,
            );
          }
        },
        3,
        signal,
      );
    };

    // Pack small blobs into ~2 MiB batches by estimated size.
    const smallBatches: string[][] = [];
    let currentBatch: string[] = [];
    let currentBatchBytes = 0;

    for (const key of smallKeys) {
      const sz = Math.max(sizes[key] ?? 1024, 1);

      if (
        currentBatch.length > 0 &&
        currentBatchBytes + sz > SYNC_BLOB_BATCH_BYTES
      ) {
        smallBatches.push(currentBatch);
        currentBatch = [];
        currentBatchBytes = 0;
      }

      currentBatch.push(key);
      currentBatchBytes += sz;
    }

    if (currentBatch.length > 0) smallBatches.push(currentBatch);

    await runWithConcurrency(
      smallBatches,
      SMALL_BLOB_BATCH_CONCURRENCY,
      async batchKeys => {
        if (signal?.aborted) return;

        const loaded: {key: string; bytes: Uint8Array}[] = [];
        let rawBytes = 0;

        for (const key of batchKeys) {
          const bytes = await readSyncBlob(key, {dataDir: dir});
          if (!bytes) continue;
          loaded.push({key, bytes});
          rawBytes += bytes.byteLength;
        }

        if (loaded.length === 0) {
          if (!signal?.aborted) {
            onProgress(batchKeys.length, 0, batchKeys);
          }

          return;
        }

        if (this.blobBatchSupported) {
          const blobs: Record<string, string> = {};

          for (const {key, bytes} of loaded) {
            blobs[key] = Buffer.from(
              bytes.buffer,
              bytes.byteOffset,
              bytes.byteLength,
            ).toString('base64');
          }

          const payload: SyncBlobBatch = {version: 1, blobs};

          try {
            await withRetry(
              async () => {
                const res = await fetch(
                  `${session.serverUrl}${API_ROUTES.syncBlobsBatch}`,
                  {
                    method: 'POST',
                    headers: {
                      authorization: `Bearer ${session.token}`,
                      'content-type': 'application/json',
                      'content-encoding': 'gzip',
                    },
                    body: await gzipAsync(
                      Buffer.from(JSON.stringify(payload), 'utf8'),
                    ),
                    signal,
                  },
                );

                if (res.status === 404) {
                  this.blobBatchSupported = false;
                  throw new Error('BLOB_BATCH_UNSUPPORTED');
                }

                if (!res.ok) {
                  const text = await res.text().catch(() => '');
                  throw new Error(
                    `Upload blob batch failed (${res.status})${text ? `: ${text}` : ''}.`,
                  );
                }
              },
              3,
              signal,
            );

            if (!signal?.aborted) {
              onProgress(batchKeys.length, rawBytes, batchKeys);
            }

            return;
          } catch (err) {
            if (
              !(err instanceof Error) ||
              err.message !== 'BLOB_BATCH_UNSUPPORTED'
            ) {
              throw err;
            }
            // Fall through to individual PUTs for older servers without `/api/sync/blobs-batch`.
          }
        }

        await runWithConcurrency(
          loaded,
          LARGE_BLOB_CONCURRENCY,
          async ({key, bytes}) => {
            if (signal?.aborted) return;
            await uploadSingle(key, bytes);
          },
        );

        if (!signal?.aborted) {
          onProgress(batchKeys.length, rawBytes, batchKeys);
        }
      },
    );

    await runWithConcurrency(largeKeys, LARGE_BLOB_CONCURRENCY, async key => {
      if (signal?.aborted) return;
      const bytes = await readSyncBlob(key, {dataDir: dir});

      if (!bytes) {
        if (!signal?.aborted) {
          onProgress(1, 0, [key]);
        }

        return;
      }

      await uploadSingle(key, bytes);

      if (!signal?.aborted) {
        onProgress(1, bytes.byteLength, [key]);
      }
    });
  }

  /**
   * Incremental, chunked copy-down of the remote account into local Postgres + blobs (merge mode so local-only
   * threads and projects are never wiped when sign-in upload was skipped or disabled).
   */
  async copyAccountToLocal(
    session: StoredAccountSession,
    signal?: AbortSignal,
  ): Promise<void> {
    if (signal?.aborted) return;

    const dir = this.deps.dataDir();
    const opened = await openStorage(dir, serverFlag(dir));

    try {
      if (signal?.aborted) return;

      this.deps.setSyncProgress({
        direction: 'download',
        stage: 'preparing',
        label: 'Checking cloud data to copy down…',
        done: 0,
        total: 0,
        bytesDone: 0,
        bytesTotal: 0,
      });

      const [remoteManifest, localManifest] = await Promise.all([
        this.fetchJson<SyncManifest>(session, API_ROUTES.syncManifest, signal),
        buildSyncManifest(opened.storage, {dataDir: dir}),
      ]);

      if (signal?.aborted) return;

      const diff = diffSyncManifests(remoteManifest, localManifest, 'merge');
      const totalThreads = Object.keys(remoteManifest.threads).length;
      let bytesDone = 0;
      const bytesTotal = diff.blobBytes;

      // Step 1: download missing/changed blobs (up to 4 in flight).
      if (diff.blobKeys.length > 0 && !signal?.aborted) {
        let blobsDone = 0;

        this.deps.setSyncProgress({
          direction: 'download',
          stage: 'blobs',
          label: `Downloading attachments (0 / ${diff.blobKeys.length})…`,
          done: 0,
          total: diff.blobKeys.length,
          bytesDone,
          bytesTotal,
          alreadySynced: diff.alreadySyncedThreads,
        });

        await runWithConcurrency(diff.blobKeys, 4, async key => {
          if (signal?.aborted) return;

          const bytes = await withRetry(
            async () => {
              const res = await fetch(
                `${session.serverUrl}${API_ROUTES.syncBlob}?key=${encodeURIComponent(key)}`,
                {
                  headers: {authorization: `Bearer ${session.token}`},
                  signal,
                },
              );

              if (!res.ok) {
                const text = await res.text().catch(() => '');
                throw new Error(
                  `Download blob ${key} failed (${res.status})${text ? `: ${text}` : ''}.`,
                );
              }

              return new Uint8Array(await res.arrayBuffer());
            },
            3,
            signal,
          );

          if (signal?.aborted) return;

          await writeSyncBlob(key, bytes, {dataDir: dir});
          blobsDone++;
          bytesDone += bytes.byteLength;

          if (!signal?.aborted) {
            this.deps.setSyncProgress({
              direction: 'download',
              stage: 'blobs',
              label: `Downloading attachments (${blobsDone} / ${diff.blobKeys.length})…`,
              done: blobsDone,
              total: diff.blobKeys.length,
              bytesDone,
              bytesTotal,
              alreadySynced: diff.alreadySyncedThreads,
            });
          }
        });
      }

      // Step 2: download threads in batches of 40 ids (each response gzipped).
      if (diff.threadIds.length > 0 && !signal?.aborted) {
        const FETCH_BATCH = 40;
        let threadsDone = 0;

        this.deps.setSyncProgress({
          direction: 'download',
          stage: 'threads',
          label: `Downloading threads (${diff.alreadySyncedThreads} / ${totalThreads})…`,
          done: 0,
          total: diff.threadIds.length,
          bytesDone,
          bytesTotal,
          alreadySynced: diff.alreadySyncedThreads,
        });

        for (let i = 0; i < diff.threadIds.length; i += FETCH_BATCH) {
          if (signal?.aborted) return;

          const chunkIds = diff.threadIds.slice(i, i + FETCH_BATCH);
          const body = await withRetry(
            () =>
              this.postJson<{version: 1; threads: Record<string, unknown>}>(
                session,
                API_ROUTES.syncThreadsFetch,
                {ids: chunkIds},
                signal,
              ),
            3,
            signal,
          );

          if (signal?.aborted) return;

          await importSyncThreadBatch(opened.storage, {
            version: 1,
            mode: 'merge',
            threads: body.threads as Record<string, never>,
          });

          threadsDone += chunkIds.length;

          if (!signal?.aborted) {
            this.deps.setSyncProgress({
              direction: 'download',
              stage: 'threads',
              label: `Downloading threads (${threadsDone + diff.alreadySyncedThreads} / ${totalThreads})…`,
              done: threadsDone,
              total: diff.threadIds.length,
              bytesDone,
              bytesTotal,
              alreadySynced: diff.alreadySyncedThreads,
            });
          }
        }
      }

      if (signal?.aborted) return;

      // Step 3: apply workspace metadata last.
      this.deps.setSyncProgress({
        direction: 'download',
        stage: 'meta',
        label: 'Finishing local workspace…',
        done: 1,
        total: 1,
        bytesDone,
        bytesTotal,
        alreadySynced: diff.alreadySyncedThreads,
      });

      const meta = await withRetry(
        () => this.fetchJson<SyncMeta>(session, API_ROUTES.syncMeta, signal),
        3,
        signal,
      );

      if (signal?.aborted) return;

      await importSyncMeta(
        opened.storage,
        meta,
        'merge',
        localSecretCipher(dir),
      );
    } finally {
      await opened.storage.close?.();
    }
  }

  private async fetchJson<T>(
    session: StoredAccountSession,
    path: string,
    signal?: AbortSignal,
  ): Promise<T> {
    const res = await fetch(`${session.serverUrl}${path}`, {
      headers: {
        authorization: `Bearer ${session.token}`,
        'accept-encoding': 'gzip',
      },
      signal,
    });

    if (!res.ok) {
      const text = await res.text().catch(() => '');
      throw new Error(
        `Sync request ${path} failed (${res.status})${text ? `: ${text}` : ''}.`,
      );
    }

    return (await res.json()) as T;
  }

  private async postJson<T>(
    session: StoredAccountSession,
    path: string,
    body: unknown,
    signal?: AbortSignal,
  ): Promise<T> {
    const res = await fetch(`${session.serverUrl}${path}`, {
      method: 'POST',
      headers: {
        authorization: `Bearer ${session.token}`,
        'content-type': 'application/json',
        'accept-encoding': 'gzip',
      },
      body: JSON.stringify(body),
      signal,
    });

    if (!res.ok) {
      const text = await res.text().catch(() => '');
      throw new Error(
        `Sync request ${path} failed (${res.status})${text ? `: ${text}` : ''}.`,
      );
    }

    return (await res.json()) as T;
  }

  private async postGzipJson(
    session: StoredAccountSession,
    path: string,
    body: unknown,
    signal?: AbortSignal,
  ): Promise<unknown> {
    const compressed = await gzipAsync(
      Buffer.from(JSON.stringify(body), 'utf8'),
      {level: 6},
    );

    const res = await fetch(`${session.serverUrl}${path}`, {
      method: 'POST',
      headers: {
        authorization: `Bearer ${session.token}`,
        'content-type': 'application/json',
        'content-encoding': 'gzip',
        'accept-encoding': 'gzip',
      },
      body: compressed,
      signal,
    });

    if (!res.ok) {
      const text = await res.text().catch(() => '');
      throw new Error(
        `Sync upload ${path} failed (${res.status})${text ? `: ${text}` : ''}.`,
      );
    }

    return res.json().catch(() => ({}));
  }
}
