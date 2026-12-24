import assert from 'node:assert/strict';
import {execFileSync} from 'node:child_process';
import {
  mkdirSync,
  mkdtempSync,
  renameSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import test from 'node:test';

import {
  normalizeFileQuery,
  scoreIndexedPath,
  TopKMatches,
  WorkspaceFileIndex,
} from '../src/workspace/file-index';

function makeTempDir(prefix: string): string {
  return mkdtempSync(join(tmpdir(), prefix));
}

function initGitRepo(dir: string): void {
  execFileSync('git', ['init', '-q'], {cwd: dir});
}

test('WorkspaceFileIndex caches scans and coalesces concurrent in-flight scans', async () => {
  const dir = makeTempDir('file-index-coalesce-');
  let scanCalls = 0;

  try {
    const index = new WorkspaceFileIndex({
      watch: () => () => {},
      listLocal: async () => {
        scanCalls++;
        await new Promise(r => setTimeout(r, 20));

        return [
          'src/app.ts',
          'src/components/Button.tsx',
          'packages/cli/Server.ts',
        ];
      },
    });

    try {
      const run = async (q: string) => {
        const topK = new TopKMatches(10);
        await index.searchLocalDir(
          dir,
          'repo',
          true,
          normalizeFileQuery(q),
          topK,
        );

        return topK.toSortedPaths();
      };

      // Three concurrent cold searches share one in-flight scan.
      const [a, b, c] = await Promise.all([
        run('server'),
        run('button'),
        run('app'),
      ]);

      assert.equal(scanCalls, 1);
      assert.deepEqual(a, ['repo/packages/cli/Server.ts']);
      assert.deepEqual(b, ['repo/src/components/Button.tsx']);
      assert.deepEqual(c, ['repo/src/app.ts']);

      // Warm repeat search does not rescan.
      const d = await run('btn');
      assert.equal(scanCalls, 1);
      assert.deepEqual(d, ['repo/src/components/Button.tsx']);
    } finally {
      index.dispose();
    }
  } finally {
    rmSync(dir, {recursive: true, force: true});
  }
});

test('WorkspaceFileIndex applies incremental file create, rename, delete, and ignore rules', async () => {
  const dir = makeTempDir('file-index-incremental-');
  let onEvent: ((rel: string | null) => void) | undefined;

  try {
    initGitRepo(dir);
    writeFileSync(join(dir, '.gitignore'), 'ignored.log\nsecret-dir/\n');
    writeFileSync(join(dir, 'alpha.ts'), 'export const a = 1;\n');
    writeFileSync(join(dir, 'beta.ts'), 'export const b = 2;\n');

    const index = new WorkspaceFileIndex({
      watch: (_abs, _rec, _ignore, listener) => {
        onEvent = listener.onEvent;

        return () => {};
      },
    });

    const search = async (q: string) => {
      const topK = new TopKMatches(20);
      await index.searchLocalDir(
        dir,
        'repo',
        true,
        normalizeFileQuery(q),
        topK,
      );

      return topK.toSortedPaths();
    };

    try {
      assert.deepEqual(await search('alpha'), ['repo/alpha.ts']);

      // 1. Create a normal file, a gitignored file, and a gitignored .env.local file.
      writeFileSync(join(dir, 'gamma.ts'), 'export const g = 3;\n');
      writeFileSync(join(dir, 'ignored.log'), 'noise\n');
      writeFileSync(join(dir, '.env.local'), 'SECRET=1\n');
      onEvent?.('gamma.ts');
      onEvent?.('ignored.log');
      onEvent?.('.env.local');

      assert.deepEqual(await search('gamma'), ['repo/gamma.ts']);
      assert.deepEqual(await search('ignored.log'), []);
      assert.deepEqual(await search('.env.local'), ['repo/.env.local']);

      // 2. Rename beta.ts -> delta.ts
      renameSync(join(dir, 'beta.ts'), join(dir, 'delta.ts'));
      onEvent?.('beta.ts');
      onEvent?.('delta.ts');

      assert.deepEqual(await search('beta'), []);
      assert.deepEqual(await search('delta'), ['repo/delta.ts']);

      // 3. Delete alpha.ts
      rmSync(join(dir, 'alpha.ts'));
      onEvent?.('alpha.ts');

      assert.deepEqual(await search('alpha'), []);

      // 4. Create and delete a nested directory.
      mkdirSync(join(dir, 'nested'), {recursive: true});
      writeFileSync(join(dir, 'nested/inside.ts'), 'export {};\n');
      onEvent?.('nested');
      assert.deepEqual(await search('inside'), ['repo/nested/inside.ts']);

      rmSync(join(dir, 'nested'), {recursive: true, force: true});
      onEvent?.('nested');
      assert.deepEqual(await search('inside'), []);
    } finally {
      index.dispose();
    }
  } finally {
    rmSync(dir, {recursive: true, force: true});
  }
});

test('WorkspaceFileIndex marks dirty lazily on watcher overflow or .gitignore change', async () => {
  const dir = makeTempDir('file-index-dirty-');
  let onEvent: ((rel: string | null) => void) | undefined;
  let scans = 0;

  try {
    const index = new WorkspaceFileIndex({
      watch: (_abs, _rec, _ignore, listener) => {
        onEvent = listener.onEvent;

        return () => {};
      },
      listLocal: async () => {
        scans++;

        return scans === 1 ? ['first.ts'] : ['first.ts', 'second.ts'];
      },
    });

    const search = async (q: string) => {
      const topK = new TopKMatches(10);
      await index.searchLocalDir(
        dir,
        'repo',
        true,
        normalizeFileQuery(q),
        topK,
      );

      return topK.toSortedPaths();
    };

    try {
      assert.deepEqual(await search('first'), ['repo/first.ts']);
      assert.equal(scans, 1);

      // Overflow event marks dirty without immediately spawning a background scan.
      onEvent?.(null);
      assert.equal(scans, 1);

      // Next search triggers the lazy rescan.
      assert.deepEqual(await search('second'), ['repo/second.ts']);
      assert.equal(scans, 2);

      // .gitignore change also marks dirty lazily.
      onEvent?.('.gitignore');
      assert.equal(scans, 2);
      await search('first');
      assert.equal(scans, 3);
    } finally {
      index.dispose();
    }
  } finally {
    rmSync(dir, {recursive: true, force: true});
  }
});

test('WorkspaceFileIndex enforces LRU root/file budgets and releases watchers on eviction', async () => {
  const dirs = [
    makeTempDir('file-index-lru-1-'),
    makeTempDir('file-index-lru-2-'),
    makeTempDir('file-index-lru-3-'),
  ];

  const released: string[] = [];
  let clock = 1000;

  try {
    const index = new WorkspaceFileIndex({
      maxCachedRoots: 2,
      now: () => clock,
      watch: abs => () => {
        released.push(abs);
      },
      listLocal: async abs => [`file-${abs.slice(-4)}.ts`],
    });

    try {
      for (const d of dirs) {
        clock += 100;
        const topK = new TopKMatches(10);
        await index.searchLocalDir(
          d,
          'r',
          true,
          normalizeFileQuery('file'),
          topK,
        );
      }

      assert.equal(index.stats().localRoots, 2);
      assert.equal(released.length, 1);
    } finally {
      index.dispose();
    }

    assert.equal(released.length, 3);
  } finally {
    for (const d of dirs) rmSync(d, {recursive: true, force: true});
  }
});

test('WorkspaceFileIndex reuses parent root index for subdirectory searches and supports AbortSignal', async () => {
  const dir = makeTempDir('file-index-sub-');
  let scans = 0;

  try {
    const index = new WorkspaceFileIndex({
      watch: () => () => {},
      listLocal: async () => {
        scans++;

        return [
          'packages/cli/src/Server.ts',
          'packages/core/src/Engine.ts',
          'README.md',
        ];
      },
    });

    try {
      const rootTopK = new TopKMatches(10);
      await index.searchLocalDir(
        dir,
        'n8n',
        true,
        normalizeFileQuery('server'),
        rootTopK,
      );

      assert.equal(scans, 1);

      // Subdirectory search reuses the indexed root without a second scan.
      const subTopK = new TopKMatches(10);
      await index.searchLocalDir(
        join(dir, 'packages/cli'),
        'n8n/packages/cli',
        true,
        normalizeFileQuery('server'),
        subTopK,
      );

      assert.equal(scans, 1);
      assert.deepEqual(subTopK.toSortedPaths(), [
        'n8n/packages/cli/src/Server.ts',
      ]);

      // Aborted signal returns immediately with no results.
      const ac = new AbortController();
      ac.abort();
      const abortedTopK = new TopKMatches(10);
      await index.searchLocalDir(
        dir,
        'n8n',
        true,
        normalizeFileQuery('engine'),
        abortedTopK,
        ac.signal,
      );

      assert.deepEqual(abortedTopK.toSortedPaths(), []);
    } finally {
      index.dispose();
    }
  } finally {
    rmSync(dir, {recursive: true, force: true});
  }
});

test('WorkspaceFileIndex caches cloud directory listings with TTL and invalidation', async () => {
  let clock = 10_000;
  let calls = 0;
  const index = new WorkspaceFileIndex({
    cloudTtlMs: 30_000,
    now: () => clock,
  });

  try {
    const listFiles = async () => {
      calls++;

      return ['src/hello.ts', 'src/world.ts'];
    };

    const run = async (q: string) => {
      const topK = new TopKMatches(10);
      await index.searchCloudDir(
        'cloud:p1:t1:/workspace',
        listFiles,
        'repo',
        normalizeFileQuery(q),
        topK,
      );

      return topK.toSortedPaths();
    };

    assert.deepEqual(await run('hello'), ['repo/src/hello.ts']);
    assert.deepEqual(await run('world'), ['repo/src/world.ts']);
    assert.equal(calls, 1);

    // Explicit invalidation forces fresh fetch.
    index.invalidateCloud('cloud:p1:t1');
    assert.deepEqual(await run('hello'), ['repo/src/hello.ts']);
    assert.equal(calls, 2);

    // TTL expiration forces fresh fetch.
    clock += 31_000;
    assert.deepEqual(await run('world'), ['repo/src/world.ts']);
    assert.equal(calls, 3);
  } finally {
    index.dispose();
  }
});

test('scoreIndexedPath and TopKMatches preserve filename-over-path ranking', () => {
  const q = normalizeFileQuery('server');
  const candidates = [
    'packages/server/src/index.ts',
    'packages/cli/src/server.ts',
    'packages/cli/src/my-server-handler.ts',
    'README.md',
  ];

  const topK = new TopKMatches(2);

  for (const p of candidates) {
    const lower = p.toLowerCase();
    const s = scoreIndexedPath(q, lower, lower.lastIndexOf('/') + 1);
    if (s >= 0) topK.push(p, s);
  }

  assert.deepEqual(topK.toSortedPaths(), [
    'packages/cli/src/server.ts',
    'packages/cli/src/my-server-handler.ts',
  ]);
});

test('WorkspaceFileIndex buffers mid-scan watcher events and applies them after scan finishes', async () => {
  const dir = makeTempDir('file-index-midscan-');
  let onEvent: ((rel: string | null) => void) | undefined;
  let finishScan!: () => void;

  try {
    writeFileSync(join(dir, 'initial.ts'), 'export const i = 1;\n');

    const index = new WorkspaceFileIndex({
      watch: (_abs, _rec, _ignore, listener) => {
        onEvent = listener.onEvent;

        return () => {};
      },
      listLocal: async () => {
        await new Promise<void>(resolve => {
          finishScan = resolve;
        });

        return ['initial.ts'];
      },
    });

    try {
      const topK = new TopKMatches(10);
      const searchPromise = index.searchLocalDir(
        dir,
        'repo',
        true,
        normalizeFileQuery('midscan'),
        topK,
      );

      // Watcher is attached before listLocal resolves; create a file mid-scan.
      writeFileSync(join(dir, 'midscan.ts'), 'export const m = 2;\n');
      assert.ok(onEvent, 'watcher should be attached before scan finishes');
      onEvent('midscan.ts');

      finishScan();
      await searchPromise;

      assert.deepEqual(topK.toSortedPaths(), ['repo/midscan.ts']);
    } finally {
      index.dispose();
    }
  } finally {
    rmSync(dir, {recursive: true, force: true});
  }
});

test('WorkspaceFileIndex tracks deletions in non-ignored dist/ and honours .ignore on incremental adds', async () => {
  const dir = makeTempDir('file-index-ignore-');
  let onEvent: ((rel: string | null) => void) | undefined;

  try {
    writeFileSync(join(dir, '.ignore'), '*.log\n');
    mkdirSync(join(dir, 'dist'), {recursive: true});
    writeFileSync(join(dir, 'dist/main.js'), 'console.log(1);\n');
    writeFileSync(join(dir, 'app.ts'), 'export const x = 1;\n');

    const index = new WorkspaceFileIndex({
      watch: (_abs, _rec, _ignore, listener) => {
        onEvent = listener.onEvent;

        return () => {};
      },
    });

    const search = async (q: string) => {
      const topK = new TopKMatches(20);
      await index.searchLocalDir(
        dir,
        'repo',
        false,
        normalizeFileQuery(q),
        topK,
      );

      return topK.toSortedPaths();
    };

    try {
      assert.deepEqual(await search('main.js'), ['repo/dist/main.js']);

      // Deleting dist/main.js removes it from the index even though dist is in FileWatch's IGNORED_SEGMENTS.
      rmSync(join(dir, 'dist/main.js'));
      onEvent?.('dist/main.js');
      assert.deepEqual(await search('main.js'), []);

      // Creating a file matching .ignore outside a git repo is excluded.
      writeFileSync(join(dir, 'debug.log'), 'ignored\n');
      writeFileSync(join(dir, 'keep.ts'), 'kept\n');
      onEvent?.('debug.log');
      onEvent?.('keep.ts');
      assert.deepEqual(await search('debug.log'), []);
      assert.deepEqual(await search('keep.ts'), ['repo/keep.ts']);
    } finally {
      index.dispose();
    }
  } finally {
    rmSync(dir, {recursive: true, force: true});
  }
});

test('WorkspaceFileIndex enforces global file limit on incremental additions and preserves prefix case', async () => {
  const dir1 = makeTempDir('file-index-cap-1-');
  const dir2 = makeTempDir('file-index-cap-2-');
  let onEvent2: ((rel: string | null) => void) | undefined;
  let clock = 1000;

  try {
    writeFileSync(join(dir2, 'a.ts'), '1');
    writeFileSync(join(dir2, 'b.ts'), '2');

    const index = new WorkspaceFileIndex({
      maxTotalFiles: 3,
      now: () => clock,
      watch: (abs, _rec, _ignore, listener) => {
        if (abs === dir2) onEvent2 = listener.onEvent;

        return () => {};
      },
      listLocal: async abs =>
        abs === dir1 ? ['src/a.ts', 'SRC/b.ts'] : ['a.ts'],
    });

    try {
      // Index dir1 (2 files) and verify case-sensitive folder prefix filtering.
      const tk1 = new TopKMatches(10);
      await index.searchLocalDir(
        dir1,
        'r1',
        true,
        normalizeFileQuery('a'),
        tk1,
      );

      const subTk = new TopKMatches(10);
      await index.searchLocalDir(
        join(dir1, 'src'),
        'r1/src',
        true,
        normalizeFileQuery('b.ts'),
        subTk,
      );

      // SRC/b.ts must not match src/ prefix.
      assert.deepEqual(subTk.toSortedPaths(), []);

      // Index dir2 (1 file -> total 3).
      clock += 100;
      const tk2 = new TopKMatches(10);
      await index.searchLocalDir(
        dir2,
        'r2',
        true,
        normalizeFileQuery('a'),
        tk2,
      );

      assert.equal(index.stats().totalFiles, 3);

      // Incrementally add b.ts to dir2 (total would be 4 > 3) -> evicts older dir1.
      clock += 100;
      onEvent2?.('b.ts');
      const tk3 = new TopKMatches(10);
      await index.searchLocalDir(
        dir2,
        'r2',
        true,
        normalizeFileQuery('b'),
        tk3,
      );

      assert.deepEqual(tk3.toSortedPaths(), ['r2/b.ts']);
      assert.ok(index.stats().totalFiles <= 3);
    } finally {
      index.dispose();
    }
  } finally {
    rmSync(dir1, {recursive: true, force: true});
    rmSync(dir2, {recursive: true, force: true});
  }
});

test('WorkspaceFileIndex notifyLocalRename removes old spelling and cloud invalidation wins over in-flight fetch', async () => {
  const dir = makeTempDir('file-index-rename-');

  try {
    writeFileSync(join(dir, 'foo.ts'), 'export const f = 1;\n');
    const index = new WorkspaceFileIndex({
      watch: () => () => {},
    });

    try {
      const tk1 = new TopKMatches(10);
      await index.searchLocalDir(
        dir,
        'repo',
        false,
        normalizeFileQuery('foo'),
        tk1,
      );

      assert.deepEqual(tk1.toSortedPaths(), ['repo/foo.ts']);

      // Simulate rename foo.ts -> Foo.ts via explicit rename hint.
      renameSync(join(dir, 'foo.ts'), join(dir, 'Foo.ts'));
      index.notifyLocalRename(join(dir, 'foo.ts'), join(dir, 'Foo.ts'));

      const tk2 = new TopKMatches(10);
      await index.searchLocalDir(
        dir,
        'repo',
        false,
        normalizeFileQuery('foo'),
        tk2,
      );

      assert.deepEqual(tk2.toSortedPaths(), ['repo/Foo.ts']);

      // Cloud invalidation during an in-flight listing prevents caching the stale pre-save list.
      let releaseFirst!: () => void;
      let calls = 0;

      const listFiles = async () => {
        calls++;

        if (calls === 1) {
          await new Promise<void>(resolve => {
            releaseFirst = resolve;
          });

          return ['old.ts'];
        }

        return ['old.ts', 'saved.ts'];
      };

      const firstTk = new TopKMatches(10);
      const firstSearch = index.searchCloudDir(
        'cloud:p1:t1:/ws',
        listFiles,
        'repo',
        normalizeFileQuery('old'),
        firstTk,
      );

      // Invalidate while the first listing is still in flight.
      index.invalidateCloud('cloud:p1:t1');
      releaseFirst();
      await firstSearch;

      // Next search must re-fetch rather than serving the stale pre-invalidation result.
      const secondTk = new TopKMatches(10);
      await index.searchCloudDir(
        'cloud:p1:t1:/ws',
        listFiles,
        'repo',
        normalizeFileQuery('saved'),
        secondTk,
      );

      assert.equal(calls, 2);
      assert.deepEqual(secondTk.toSortedPaths(), ['repo/saved.ts']);
    } finally {
      index.dispose();
    }
  } finally {
    rmSync(dir, {recursive: true, force: true});
  }
});

test('WorkspaceFileIndex ignores files inside ignored directories and handles leading-dash directories', async () => {
  const dir = makeTempDir('file-index-ignored-dir-');
  let onEvent: ((rel: string | null) => void) | undefined;

  try {
    writeFileSync(join(dir, '.ignore'), 'generated/\n');
    mkdirSync(join(dir, 'generated'), {recursive: true});
    mkdirSync(join(dir, '--example'), {recursive: true});
    writeFileSync(join(dir, 'app.ts'), 'export const a = 1;\n');

    const index = new WorkspaceFileIndex({
      watch: (_abs, _rec, _ignore, listener) => {
        onEvent = listener.onEvent;

        return () => {};
      },
    });

    const search = async (q: string) => {
      const topK = new TopKMatches(20);
      await index.searchLocalDir(
        dir,
        'repo',
        false,
        normalizeFileQuery(q),
        topK,
      );

      return topK.toSortedPaths();
    };

    try {
      assert.deepEqual(await search('app'), ['repo/app.ts']);

      // New file inside an ignored directory must stay excluded.
      writeFileSync(join(dir, 'generated/out.ts'), 'export const g = 1;\n');
      onEvent?.('generated/out.ts');
      assert.deepEqual(await search('out.ts'), []);

      // New file inside a directory starting with '-' must be included.
      writeFileSync(join(dir, '--example/new.ts'), 'export const e = 1;\n');
      onEvent?.('--example/new.ts');
      assert.deepEqual(await search('new.ts'), ['repo/--example/new.ts']);
    } finally {
      index.dispose();
    }
  } finally {
    rmSync(dir, {recursive: true, force: true});
  }
});

test('WorkspaceFileIndex marks entry dirty on failed refresh and preserves case-only rename removals mid-refresh', async () => {
  const dir = makeTempDir('file-index-failed-refresh-');
  let clock = 1000;
  let watchAttempt = 0;
  let listAttempt = 0;
  let releaseRefresh!: () => void;

  try {
    writeFileSync(join(dir, 'foo.ts'), 'export const f = 1;\n');

    const index = new WorkspaceFileIndex({
      unwatchedTtlMs: 500,
      now: () => clock,
      watch: () => {
        watchAttempt++;
        if (watchAttempt === 1) throw new Error('watcher unavailable');

        return () => {};
      },
      listLocal: async () => {
        listAttempt++;
        if (listAttempt === 1) return ['foo.ts'];
        if (listAttempt === 2) throw new Error('transient scan failure');

        if (listAttempt === 3) {
          await new Promise<void>(resolve => {
            releaseRefresh = resolve;
          });

          // Snapshot captured before case-only rename completed.
          return ['foo.ts'];
        }

        return ['Foo.ts'];
      },
    });

    const search = async (q: string) => {
      const topK = new TopKMatches(10);
      await index.searchLocalDir(
        dir,
        'repo',
        false,
        normalizeFileQuery(q),
        topK,
      );

      return topK.toSortedPaths();
    };

    try {
      // Initial scan succeeds without a watcher.
      assert.deepEqual(await search('foo'), ['repo/foo.ts']);

      // Unwatched TTL expires; refresh attaches watcher (attempt 2) but listing fails -> entry must stay dirty.
      clock += 600;
      await assert.rejects(() => search('foo'), /transient scan failure/);

      // Next search MUST trigger attempt 3 (not serve stale clean watched entry).
      const refreshSearch = search('foo');
      renameSync(join(dir, 'foo.ts'), join(dir, 'Foo.ts'));
      index.notifyLocalRename(join(dir, 'foo.ts'), join(dir, 'Foo.ts'));
      releaseRefresh();

      assert.deepEqual(await refreshSearch, ['repo/Foo.ts']);
      assert.equal(listAttempt, 3);
    } finally {
      index.dispose();
    }
  } finally {
    rmSync(dir, {recursive: true, force: true});
  }
});
