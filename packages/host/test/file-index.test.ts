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
