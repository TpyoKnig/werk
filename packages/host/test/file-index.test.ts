import assert from 'node:assert/strict';
import {mkdir, mkdtemp, rename, rm, writeFile} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import test from 'node:test';

import type {WatchEventType} from '../src/dir-watch';
import {
  normalizeFileQuery,
  scoreIndexedPath,
  scorePathCaseInsensitive,
  TopKMatches,
  WorkspaceFileIndex,
} from '../src/workspace/file-index';

interface FakeWatcherHandle {
  abs: string;
  ignore: readonly string[] | undefined;
  emit(rel: string | null, eventType?: WatchEventType): void;
  fail(): void;
  released: boolean;
}

function makeFakeWatch() {
  const handles: FakeWatcherHandle[] = [];

  const watch = (
    abs: string,
    _recursive: boolean,
    ignore: readonly string[] | undefined,
    listener: {
      onEvent(rel: string | null, eventType?: WatchEventType): void;
      onError(): void;
    },
  ) => {
    const handle: FakeWatcherHandle = {
      abs,
      ignore,
      released: false,
      emit: (rel, eventType) => {
        if (!handle.released) listener.onEvent(rel, eventType);
      },
      fail: () => {
        if (!handle.released) listener.onError();
      },
    };

    handles.push(handle);

    return () => {
      handle.released = true;
    };
  };

  return {watch, handles};
}

async function search(
  index: WorkspaceFileIndex,
  abs: string,
  mount: string,
  query: string,
  hidden = true,
  signal?: AbortSignal,
): Promise<string[]> {
  const topK = new TopKMatches(100);
  await index.searchLocalDir(
    abs,
    mount,
    hidden,
    normalizeFileQuery(query),
    topK,
    signal,
  );

  return topK.toSortedPaths();
}

test('scoreIndexedPath and TopKMatches preserve filename-over-path ranking', () => {
  const q = normalizeFileQuery('app');
  const candidates = [
    'app/src/index.ts',
    'src/my-app.ts',
    'src/app.ts',
    'src/application.ts',
    'README.md',
  ];

  const topK = new TopKMatches(3);

  for (const p of candidates) {
    const lower = p.toLowerCase();
    const score = scoreIndexedPath(q, lower, lower.lastIndexOf('/') + 1);
    if (score >= 0) topK.push(p, score);
  }

  assert.deepEqual(topK.toSortedPaths(), [
    'src/app.ts',
    'src/application.ts',
    'src/my-app.ts',
  ]);
});

test('WorkspaceFileIndex caches scans and coalesces concurrent in-flight scans', async () => {
  let scanCount = 0;
  let releaseScan!: () => void;
  const gate = new Promise<void>(resolve => {
    releaseScan = resolve;
  });

  const {watch, handles} = makeFakeWatch();
  const index = new WorkspaceFileIndex({
    sweepIntervalMs: 0,
    watch,
    listLocal: async () => {
      scanCount++;
      await gate;

      return ['src/alpha.ts', 'src/beta.ts', 'README.md'];
    },
  });

  try {
    const p1 = search(index, '/repo', 'repo', 'alpha');
    const p2 = search(index, '/repo', 'repo', 'beta');
    index.warmLocal('/repo', true);

    releaseScan();
    const [r1, r2] = await Promise.all([p1, p2]);

    assert.equal(scanCount, 1);
    assert.deepEqual(r1, ['repo/src/alpha.ts']);
    assert.deepEqual(r2, ['repo/src/beta.ts']);

    // Subsequent searches hit the in-memory cache with zero additional scans.
    const r3 = await search(index, '/repo', 'repo', 'readme');
    assert.deepEqual(r3, ['repo/README.md']);
    assert.equal(scanCount, 1);

    // Watcher excludes only .git so changes in any ripgrep-searchable directory mark dirty.
    assert.equal(handles.length, 1);
    assert.deepEqual(handles[0]!.ignore, ['.git']);
  } finally {
    index.dispose();
  }
});

test('WorkspaceFileIndex ignores .git watcher events and marks other changes dirty lazily without rescanning while idle', async () => {
  let scanCount = 0;
  const {watch, handles} = makeFakeWatch();
  const index = new WorkspaceFileIndex({
    sweepIntervalMs: 0,
    watch,
    listLocal: async () => {
      scanCount++;

      return ['src/index.ts'];
    },
  });

  try {
    await search(index, '/repo', 'repo', 'index');
    assert.equal(scanCount, 1);

    // .git internal events must not mark the root dirty or trigger any rescan.
    handles[0]!.emit('.git/index.lock');
    handles[0]!.emit('.git/HEAD');
    await search(index, '/repo', 'repo', 'index');
    assert.equal(scanCount, 1);

    // Build/non-.git directory events mark dirty lazily without rescanning while idle (matching ripgrep's exclusions).
    handles[0]!.emit('dist/bundle.js');
    handles[0]!.emit('node_modules/pkg/index.js');
    assert.equal(scanCount, 1);

    // The next search triggers a single coalesced refresh.
    await search(index, '/repo', 'repo', 'index');
    assert.equal(scanCount, 2);

    // A source change also marks dirty lazily without rescanning while idle.
    handles[0]!.emit('src/new-file.ts');
    assert.equal(scanCount, 2);

    // Next search refreshes on demand.
    await search(index, '/repo', 'repo', 'index');
    assert.equal(scanCount, 3);
  } finally {
    index.dispose();
  }
});

test('WorkspaceFileIndex finds recently created, renamed, deleted files and honours .gitignore/.ignore changes on real disk', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'werk-file-index-'));
  const {watch, handles} = makeFakeWatch();
  const index = new WorkspaceFileIndex({
    sweepIntervalMs: 0,
    watch,
  });

  try {
    await mkdir(join(dir, '.git'));
    await mkdir(join(dir, 'src'), {recursive: true});
    await writeFile(join(dir, '.gitignore'), 'ignored.log\n');
    await writeFile(join(dir, 'src/existing.ts'), 'export const a = 1;\n');
    await writeFile(join(dir, 'ignored.log'), 'secret\n');
    await writeFile(join(dir, '.env.local'), 'KEY=1\n');

    // Initial scan: existing + .env.local present, ignored.log excluded.
    assert.deepEqual(await search(index, dir, 'proj', 'existing'), [
      'proj/src/existing.ts',
    ]);

    assert.deepEqual(await search(index, dir, 'proj', 'env.local'), [
      'proj/.env.local',
    ]);

    assert.deepEqual(await search(index, dir, 'proj', 'ignored.log'), []);

    // Create a brand new file and notify via UI hook: immediately searchable.
    const createdAbs = join(dir, 'src/fresh-feature.ts');
    await writeFile(createdAbs, 'export const b = 2;\n');
    index.notifyLocalChange(createdAbs);
    assert.deepEqual(await search(index, dir, 'proj', 'fresh-feature'), [
      'proj/src/fresh-feature.ts',
    ]);

    // Rename a file and notify: old name gone, new name found.
    const renamedAbs = join(dir, 'src/renamed-feature.ts');
    await rename(createdAbs, renamedAbs);
    index.notifyLocalRename(createdAbs, renamedAbs);
    assert.deepEqual(await search(index, dir, 'proj', 'fresh-feature'), []);
    assert.deepEqual(await search(index, dir, 'proj', 'renamed-feature'), [
      'proj/src/renamed-feature.ts',
    ]);

    // External file creation + .ignore rule via watcher event.
    await writeFile(
      join(dir, 'src/external-added.ts'),
      'export const c = 3;\n',
    );

    await writeFile(join(dir, '.ignore'), 'src/existing.ts\n');
    handles[0]!.emit('.ignore');

    assert.deepEqual(await search(index, dir, 'proj', 'external-added'), [
      'proj/src/external-added.ts',
    ]);

    assert.deepEqual(await search(index, dir, 'proj', 'existing'), []);

    // Delete a file via watcher event.
    await rm(renamedAbs);
    handles[0]!.emit('src/renamed-feature.ts');
    assert.deepEqual(await search(index, dir, 'proj', 'renamed-feature'), []);
  } finally {
    index.dispose();
    await rm(dir, {recursive: true, force: true});
  }
});

test('WorkspaceFileIndex stale-while-revalidate returns fast stale hits and awaits refresh on 0 stale matches', async () => {
  let scanCount = 0;
  let releaseRefresh!: () => void;
  const refreshGate = new Promise<void>(resolve => {
    releaseRefresh = resolve;
  });

  const {watch, handles} = makeFakeWatch();
  const index = new WorkspaceFileIndex({
    sweepIntervalMs: 0,
    refreshWaitMs: 20,
    watch,
    listLocal: async () => {
      scanCount++;
      if (scanCount === 1) return ['src/alpha.ts', 'src/beta.ts'];
      await refreshGate;

      return ['src/alpha.ts', 'src/beta.ts', 'src/brand-new.ts'];
    },
  });

  try {
    // Warm initial cache.
    assert.deepEqual(await search(index, '/repo', 'repo', 'alpha'), [
      'repo/src/alpha.ts',
    ]);

    assert.equal(scanCount, 1);

    // Mark dirty; refresh is slow (blocked on refreshGate).
    handles[0]!.emit('src/brand-new.ts');

    // Searching for an existing file returns stale results after refreshWaitMs without blocking on the slow scan.
    const staleResult = await search(index, '/repo', 'repo', 'beta');
    assert.deepEqual(staleResult, ['repo/src/beta.ts']);
    assert.equal(scanCount, 2);

    // Searching for the brand-new file gets 0 stale matches, so it awaits the in-flight refresh and finds it.
    const newFileSearch = search(index, '/repo', 'repo', 'brand-new');
    releaseRefresh();
    assert.deepEqual(await newFileSearch, ['repo/src/brand-new.ts']);
    assert.equal(scanCount, 2);
  } finally {
    index.dispose();
  }
});

test('WorkspaceFileIndex detects mid-scan changes and preserves stale table on failed refresh', async () => {
  let scanCount = 0;
  let releaseCold!: () => void;
  const coldGate = new Promise<void>(resolve => {
    releaseCold = resolve;
  });

  const {watch, handles} = makeFakeWatch();
  const index = new WorkspaceFileIndex({
    sweepIntervalMs: 0,
    watch,
    listLocal: async () => {
      scanCount++;

      if (scanCount === 1) {
        await coldGate;

        return ['src/one.ts'];
      }

      if (scanCount === 2) {
        return ['src/one.ts', 'src/mid-scan.ts'];
      }

      if (scanCount === 3) {
        throw new Error('transient scan failure');
      }

      return ['src/one.ts', 'src/mid-scan.ts', 'src/recovered.ts'];
    },
  });

  try {
    // Trigger cold scan, then emit a watcher event BEFORE the cold scan finishes.
    const coldPromise = search(index, '/repo', 'repo', 'one');
    await Promise.resolve();
    handles[0]!.emit('src/mid-scan.ts');
    releaseCold();

    // First search returns results (and because dirty was set mid-scan, immediately refreshes).
    assert.deepEqual(await coldPromise, ['repo/src/one.ts']);
    assert.deepEqual(await search(index, '/repo', 'repo', 'mid-scan'), [
      'repo/src/mid-scan.ts',
    ]);

    assert.equal(scanCount, 2);

    // Mark dirty; scan #3 fails -> previous table is kept and entry stays dirty for scan #4.
    handles[0]!.emit('src/recovered.ts');
    assert.deepEqual(await search(index, '/repo', 'repo', 'mid-scan'), [
      'repo/src/mid-scan.ts',
    ]);

    assert.equal(scanCount, 3);

    // Next search retries and succeeds.
    assert.deepEqual(await search(index, '/repo', 'repo', 'recovered'), [
      'repo/src/recovered.ts',
    ]);

    assert.equal(scanCount, 4);
  } finally {
    index.dispose();
  }
});

test('WorkspaceFileIndex finds files created during an in-flight refresh and refreshes watched roots after watchedTtlMs', async () => {
  let clock = 1_000;
  let scanCount = 0;
  let releaseRefresh!: () => void;
  const refreshGate = new Promise<void>(resolve => {
    releaseRefresh = resolve;
  });

  const {watch, handles} = makeFakeWatch();
  const index = new WorkspaceFileIndex({
    sweepIntervalMs: 0,
    watchedTtlMs: 5_000,
    now: () => clock,
    watch,
    listLocal: async () => {
      scanCount++;

      if (scanCount === 1) return ['src/a.ts', 'dist/main.js'];

      if (scanCount === 2) {
        await refreshGate;

        return ['src/a.ts', 'dist/main.js'];
      }

      if (scanCount === 3) {
        return ['src/a.ts', 'src/created-mid-refresh.ts', 'dist/main.js'];
      }

      return ['src/a.ts', 'src/created-mid-refresh.ts'];
    },
  });

  try {
    await search(index, '/repo', 'repo', 'a');
    assert.equal(scanCount, 1);

    // Trigger refresh #2, then emit a mid-refresh creation before refresh #2 resolves.
    handles[0]!.emit('src/other.ts');
    const pendingSearch = search(index, '/repo', 'repo', 'created-mid-refresh');
    await Promise.resolve();
    handles[0]!.emit('src/created-mid-refresh.ts');
    releaseRefresh();

    // Waiting search completes a follow-up refresh (#3) and finds the file immediately.
    assert.deepEqual(await pendingSearch, ['repo/src/created-mid-refresh.ts']);
    assert.equal(scanCount, 3);

    // Even when an external deletion in watcher-ignored dist/ emits no event, watchedTtlMs refreshes lazily on search.
    clock += 6_000;
    assert.deepEqual(await search(index, '/repo', 'repo', 'dist/main'), []);
    assert.equal(scanCount, 4);
  } finally {
    index.dispose();
  }
});

test('WorkspaceFileIndex progressive prefix narrowing matches full scan with and without pre-lowercasing', async () => {
  const files = [
    'src/App.tsx',
    'src/Application.tsx',
    'src/components/ApplePicker.tsx',
    'src/utils/append.ts',
    'packages/core/apply-patch.ts',
    'README.md',
  ];

  for (const preLowerThreshold of [100, 0]) {
    const {watch} = makeFakeWatch();
    const index = new WorkspaceFileIndex({
      sweepIntervalMs: 0,
      preLowerThreshold,
      watch,
      listLocal: async () => files,
    });

    try {
      // Progressive typing: a -> ap -> app -> appl -> apple
      const r1 = await search(index, '/repo', 'repo', 'a');
      const r2 = await search(index, '/repo', 'repo', 'ap');
      const r3 = await search(index, '/repo', 'repo', 'app');
      const r4 = await search(index, '/repo', 'repo', 'appl');
      const r5 = await search(index, '/repo', 'repo', 'apple');
      // Backspace to 'app' (non-prefix -> falls back to full scan)
      const rBack = await search(index, '/repo', 'repo', 'app');

      assert.ok(r1.length >= r2.length);
      assert.deepEqual(r3, rBack);
      assert.deepEqual(r4, [
        'repo/packages/core/apply-patch.ts',
        'repo/src/Application.tsx',
        'repo/src/components/ApplePicker.tsx',
      ]);

      assert.deepEqual(r5, ['repo/src/components/ApplePicker.tsx']);
    } finally {
      index.dispose();
    }
  }
});

test('WorkspaceFileIndex enforces LRU root/file budgets, unwatched TTL, and releases watchers on eviction', async () => {
  let clock = 1_000;
  let scanCount = 0;
  const {watch, handles} = makeFakeWatch();
  const index = new WorkspaceFileIndex({
    maxCachedRoots: 2,
    maxTotalFiles: 5,
    unwatchedTtlMs: 1_000,
    sweepIntervalMs: 0,
    now: () => clock,
    watch,
    listLocal: async cwd => {
      scanCount++;

      if (cwd.endsWith('/a')) return ['a1.ts', 'a2.ts'];
      if (cwd.endsWith('/b')) return ['b1.ts', 'b2.ts'];

      return ['c1.ts', 'c2.ts'];
    },
  });

  try {
    await search(index, '/root/a', 'a', 'a');
    clock += 100;
    await search(index, '/root/b', 'b', 'b');
    assert.deepEqual(index.stats(), {
      localRoots: 2,
      cloudRoots: 0,
      totalFiles: 4,
    });

    // Adding /root/c exceeds maxCachedRoots (2) and maxTotalFiles (5) -> evicts oldest (/root/a) and releases its watcher.
    clock += 100;
    await search(index, '/root/c', 'c', 'c');
    assert.equal(handles[0]!.released, true);
    assert.deepEqual(index.stats(), {
      localRoots: 2,
      cloudRoots: 0,
      totalFiles: 4,
    });

    // Simulate watcher error on /root/c -> unwatched TTL triggers refresh after 1,000ms.
    const scansBefore = scanCount;
    handles[2]!.fail();
    clock += 500;
    await search(index, '/root/c', 'c', 'c');
    assert.equal(scanCount, scansBefore);

    clock += 600;
    await search(index, '/root/c', 'c', 'c');
    assert.equal(scanCount, scansBefore + 1);
  } finally {
    index.dispose();
  }
});

test('WorkspaceFileIndex reuses parent root index for subdirectory searches and supports AbortSignal', async () => {
  let scanCount = 0;
  const {watch} = makeFakeWatch();
  const index = new WorkspaceFileIndex({
    sweepIntervalMs: 0,
    watch,
    listLocal: async () => {
      scanCount++;

      return [
        'packages/host/src/app.ts',
        'packages/host/src/index.ts',
        'packages/core/src/app.ts',
      ];
    },
  });

  try {
    await search(index, '/repo', 'repo', 'app');
    assert.equal(scanCount, 1);

    // Searching a subdirectory reuses the parent root without triggering another scan.
    const subResults = await search(
      index,
      '/repo/packages/host',
      'host',
      'app',
    );

    assert.deepEqual(subResults, ['host/src/app.ts']);
    assert.equal(scanCount, 1);

    // Pre-aborted signal returns empty without scanning.
    const ac = new AbortController();
    ac.abort();
    const aborted = await search(
      index,
      '/other',
      'other',
      'app',
      true,
      ac.signal,
    );

    assert.deepEqual(aborted, []);
    assert.equal(scanCount, 1);
  } finally {
    index.dispose();
  }
});

test('WorkspaceFileIndex caches cloud directory listings with TTL and invalidation winning over in-flight fetch', async () => {
  let clock = 1_000;
  let fetchCount = 0;
  let releaseFetch!: () => void;
  const fetchGate = new Promise<void>(resolve => {
    releaseFetch = resolve;
  });

  const index = new WorkspaceFileIndex({
    cloudTtlMs: 10_000,
    sweepIntervalMs: 0,
    now: () => clock,
  });

  try {
    const searchCloud = async (
      query: string,
      listFiles: () => Promise<string[]>,
    ) => {
      const topK = new TopKMatches(100);
      await index.searchCloudDir(
        'cloud:p1:main:/workspace',
        listFiles,
        'ws',
        normalizeFileQuery(query),
        topK,
      );

      return topK.toSortedPaths();
    };

    // Start an in-flight cloud fetch, then invalidate before it resolves.
    const p1 = searchCloud('old', async () => {
      fetchCount++;
      await fetchGate;

      return ['src/old.ts'];
    });

    index.invalidateCloud('cloud:p1:main');
    releaseFetch();
    assert.deepEqual(await p1, ['ws/src/old.ts']);
    assert.equal(index.stats().cloudRoots, 0);

    // Next fetch caches fresh data for cloudTtlMs.
    const freshFetcher = async () => {
      fetchCount++;

      return ['src/fresh.ts'];
    };

    assert.deepEqual(await searchCloud('fresh', freshFetcher), [
      'ws/src/fresh.ts',
    ]);

    assert.equal(fetchCount, 2);
    assert.equal(index.stats().cloudRoots, 1);

    // Within TTL: cached.
    clock += 5_000;
    assert.deepEqual(await searchCloud('fresh', freshFetcher), [
      'ws/src/fresh.ts',
    ]);

    assert.equal(fetchCount, 2);

    // Past TTL: re-fetches.
    clock += 6_000;
    assert.deepEqual(await searchCloud('fresh', freshFetcher), [
      'ws/src/fresh.ts',
    ]);

    assert.equal(fetchCount, 3);
  } finally {
    index.dispose();
  }
});

test('WorkspaceFileIndex ignores content-only change events except ignore-rules files and skips refresh wait on large repos', async () => {
  let scanCount = 0;
  let releaseRefresh!: () => void;
  const refreshGate = new Promise<void>(resolve => {
    releaseRefresh = resolve;
  });

  const {watch, handles} = makeFakeWatch();
  const index = new WorkspaceFileIndex({
    sweepIntervalMs: 0,
    refreshWaitMs: 5_000,
    largeRepoThreshold: 2,
    watch,
    listLocal: async () => {
      scanCount++;
      if (scanCount === 1) return ['src/a.ts', 'src/b.ts', 'src/c.ts'];
      if (scanCount === 2) return ['src/a.ts', 'src/b.ts', 'src/c.ts'];
      await refreshGate;

      return ['src/a.ts', 'src/b.ts', 'src/c.ts', 'src/brand-new.ts'];
    },
  });

  try {
    await search(index, '/repo', 'repo', 'a');
    assert.equal(scanCount, 1);

    // Content-only edit ('change') on a normal source file does NOT mark dirty or trigger a rescan.
    handles[0]!.emit('src/a.ts', 'change');
    await search(index, '/repo', 'repo', 'a');
    assert.equal(scanCount, 1);

    // Editing .gitignore ('change') DOES mark dirty.
    handles[0]!.emit('.gitignore', 'change');
    await search(index, '/repo', 'repo', 'a');
    assert.equal(scanCount, 2);

    // On a large repo (count > largeRepoThreshold), dirty search returns stale hits immediately (0ms wait)
    // instead of waiting refreshWaitMs (5,000ms), while still awaiting refresh on 0 stale matches.
    handles[0]!.emit('src/brand-new.ts', 'rename');
    const t0 = Date.now();
    const stale = await search(index, '/repo', 'repo', 'b');
    const elapsed = Date.now() - t0;

    assert.deepEqual(stale, ['repo/src/b.ts']);
    assert.ok(elapsed < 500, `expected immediate stale hit, took ${elapsed}ms`);

    const freshSearch = search(index, '/repo', 'repo', 'brand-new');
    releaseRefresh();
    assert.deepEqual(await freshSearch, ['repo/src/brand-new.ts']);
  } finally {
    index.dispose();
  }
});

test('scorePathCaseInsensitive matches scoreIndexedPath across ASCII and Unicode paths', () => {
  const paths = [
    'src/App.tsx',
    'packages/Host/src/File-Index.ts',
    'docs/Café/Übung-Guide.md',
    'src/UPPER_CASE_NAME.ts',
    'a/b/c/index.ts',
  ];

  const queries = ['app', 'fileindex', 'cafe', 'übung', 'upper', 'abci', 'zzz'];

  for (const rawQuery of queries) {
    const q = normalizeFileQuery(rawQuery);

    for (const p of paths) {
      const offset = p.lastIndexOf('/') + 1;
      const expected = scoreIndexedPath(q, p.toLowerCase(), offset, 0);
      const actual = scorePathCaseInsensitive(q, p, offset, 0);
      assert.equal(actual, expected, `mismatch for query="${q}" path="${p}"`);
    }
  }
});
