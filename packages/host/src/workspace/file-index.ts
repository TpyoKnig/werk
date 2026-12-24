import {spawn} from 'node:child_process';
import {lstat, readdir} from 'node:fs/promises';
import {
  basename,
  dirname,
  isAbsolute,
  join,
  relative,
  resolve,
  sep,
} from 'node:path';

import {acquireWatch} from '../file-watch';

/** Upper bound per root, matching workspace-fs.ts. */
export const MAX_FILES_LISTED = 200_000;
/** Default number of top file matches returned. */
export const MAX_FILE_MATCHES = 100;

/**
 * Memory and handle budgets:
 * - At most 8 local roots and 8 cloud roots indexed at once.
 * - At most 300,000 total indexed file entries across all cached roots (~35–60 MB ceiling).
 * - Unused roots evict after 5 minutes, releasing both memory and their watcher handle.
 */
const DEFAULT_MAX_CACHED_ROOTS = 8;
const DEFAULT_MAX_TOTAL_FILES = 300_000;
const DEFAULT_IDLE_TTL_MS = 5 * 60_000;
const DEFAULT_UNWATCHED_TTL_MS = 15_000;
const DEFAULT_CLOUD_TTL_MS = 60_000;
const DEFAULT_SWEEP_INTERVAL_MS = 60_000;
const WATCH_BATCH_MS = 150;
/** Above this many changed paths in one burst (e.g. git checkout, codegen), mark dirty lazily instead of stat-ing each. */
const INCREMENTAL_BATCH_LIMIT = 200;

const ENV_EXCLUDED_SEGMENTS = new Set([
  '.git',
  'node_modules',
  'dist',
  'build',
  '.turbo',
]);

/** Fast char-code word-boundary check matching `/[\s/._-]/`. */
function isWordSep(code: number): boolean {
  return (
    code === 47 || // /
    code === 46 || // .
    code === 95 || // _
    code === 45 || // -
    code === 32 || // space
    code === 9 || //
    code === 10 || //
    code === 13 //
  );
}

/** Normalizes a user file-search query once per search. */
export function normalizeFileQuery(query: string): string {
  return query.toLowerCase().replace(/\s+/g, '');
}

/**
 * Zero-allocation subsequence match starting at `start` in `t`, scored identically to `fuzzy(q, t.slice(start))`:
 * prefix and word-start hits rank first; -1 for no match.
 */
function fuzzyFrom(q: string, t: string, start: number): number {
  const at = t.indexOf(q, start);
  if (at === start) return 1000;
  if (at > start)
    return (isWordSep(t.charCodeAt(at - 1)) ? 800 : 500) - (at - start);

  let i = 0;
  let s = 0;
  const qLen = q.length;
  const tLen = t.length;

  for (let j = start; j < tLen && i < qLen; j++) {
    if (t.charCodeAt(j) === q.charCodeAt(i)) {
      s += j === start || isWordSep(t.charCodeAt(j - 1)) ? 10 : 1;
      i++;
    }
  }

  return i === qLen ? s : -1;
}

/**
 * Scores a pre-lowercased path with its precomputed `nameOffset` (index after last `/`) against a normalized query.
 * Equivalent to `pathScore(query, path)` without per-file allocations or regexes.
 */
export function scoreIndexedPath(
  q: string,
  lowerPath: string,
  nameOffset: number,
  pathStart = 0,
): number {
  const nameLen = lowerPath.length - nameOffset;
  const inName = fuzzyFrom(q, lowerPath, nameOffset);
  if (inName >= 0) return 10_000 + inName - nameLen;
  const inPath = fuzzyFrom(q, lowerPath, pathStart);

  return inPath < 0 ? -1 : inPath - (lowerPath.length - pathStart) / 100;
}

/** Bounded min-heap keeping only the highest-scoring `limit` paths. */
export class TopKMatches {
  private readonly paths: string[] = [];
  private readonly scores: number[] = [];

  constructor(private readonly limit: number = MAX_FILE_MATCHES) {}

  push(path: string, score: number): void {
    const n = this.scores.length;

    if (n < this.limit) {
      this.paths.push(path);
      this.scores.push(score);
      this.siftUp(n);

      return;
    }

    if (score <= this.scores[0]!) return;
    this.paths[0] = path;
    this.scores[0] = score;
    this.siftDown(0);
  }

  /** Returns winning paths sorted best-first. */
  toSortedPaths(): string[] {
    const pairs = this.paths.map((path, i) => ({
      path,
      score: this.scores[i]!,
    }));

    pairs.sort((a, b) => b.score - a.score);

    return pairs.map(p => p.path);
  }

  private siftUp(idx: number): void {
    let i = idx;

    while (i > 0) {
      const parent = (i - 1) >> 1;
      if (this.scores[parent]! <= this.scores[i]!) break;
      this.swap(i, parent);
      i = parent;
    }
  }

  private siftDown(idx: number): void {
    let i = idx;
    const n = this.scores.length;

    while (true) {
      const left = (i << 1) + 1;
      const right = left + 1;
      let smallest = i;

      if (left < n && this.scores[left]! < this.scores[smallest]!)
        smallest = left;
      if (right < n && this.scores[right]! < this.scores[smallest]!)
        smallest = right;
      if (smallest === i) break;
      this.swap(i, smallest);
      i = smallest;
    }
  }

  private swap(a: number, b: number): void {
    const tmpP = this.paths[a]!;
    this.paths[a] = this.paths[b]!;
    this.paths[b] = tmpP;
    const tmpS = this.scores[a]!;
    this.scores[a] = this.scores[b]!;
    this.scores[b] = tmpS;
  }
}

/** Compact Structure-of-Arrays file table for one indexed root. */
interface IndexedTable {
  paths: string[];
  lowerPaths: string[];
  nameOffsets: Int32Array;
  count: number;
  /** Built lazily on first incremental mutation so read-only repos pay zero Map overhead. */
  pathToIdx?: Map<string, number>;
}

function buildTable(files: string[]): IndexedTable {
  const count = files.length;
  const paths: string[] = [];
  const lowerPaths: string[] = [];
  const nameOffsets = new Int32Array(Math.max(count, 16));

  for (let i = 0; i < count; i++) {
    const p = files[i]!;
    const lower = p.toLowerCase();
    paths.push(p);
    // Share the string reference when already all-lowercase to cut heap usage.
    lowerPaths.push(lower === p ? p : lower);
    nameOffsets[i] = lower.lastIndexOf('/') + 1;
  }

  return {paths, lowerPaths, nameOffsets, count};
}

function ensurePathMap(table: IndexedTable): Map<string, number> {
  if (!table.pathToIdx) {
    const map = new Map<string, number>();
    for (let i = 0; i < table.count; i++) map.set(table.paths[i]!, i);
    table.pathToIdx = map;
  }

  return table.pathToIdx;
}

function addToTable(table: IndexedTable, rel: string): boolean {
  if (table.count >= MAX_FILES_LISTED) return false;
  const map = ensurePathMap(table);
  if (map.has(rel)) return false;

  const idx = table.count;

  if (idx >= table.nameOffsets.length) {
    const grown = new Int32Array(Math.max(table.nameOffsets.length * 2, 32));
    grown.set(table.nameOffsets);
    table.nameOffsets = grown;
  }

  const lower = rel.toLowerCase();
  table.paths.push(rel);
  table.lowerPaths.push(lower === rel ? rel : lower);
  table.nameOffsets[idx] = lower.lastIndexOf('/') + 1;
  table.count = idx + 1;
  map.set(rel, idx);

  return true;
}

function removeFileFromTable(table: IndexedTable, rel: string): boolean {
  const map = ensurePathMap(table);
  const idx = map.get(rel);
  if (idx === undefined) return false;

  const last = table.count - 1;

  if (idx !== last) {
    const movedPath = table.paths[last]!;
    table.paths[idx] = movedPath;
    table.lowerPaths[idx] = table.lowerPaths[last]!;
    table.nameOffsets[idx] = table.nameOffsets[last]!;
    map.set(movedPath, idx);
  }

  table.paths.pop();
  table.lowerPaths.pop();
  table.count = last;
  map.delete(rel);

  return true;
}

function removePrefixFromTable(table: IndexedTable, dirPrefix: string): number {
  const prefix = `${dirPrefix}/`;
  let removed = 0;
  let write = 0;

  for (let read = 0; read < table.count; read++) {
    const p = table.paths[read]!;

    if (p.startsWith(prefix)) {
      removed++;
      continue;
    }

    if (write !== read) {
      table.paths[write] = p;
      table.lowerPaths[write] = table.lowerPaths[read]!;
      table.nameOffsets[write] = table.nameOffsets[read]!;
    }

    write++;
  }

  if (removed > 0) {
    table.paths.length = write;
    table.lowerPaths.length = write;
    table.count = write;
    table.pathToIdx = undefined;
  }

  return removed;
}

/**
 * Returns the POSIX relative path from `rootAbs` to `targetAbs` when `targetAbs` is strictly inside `rootAbs`,
 * or `null` when outside, equal, or on a different Windows drive (where `path.relative` returns an absolute path).
 */
function relativeInside(rootAbs: string, targetAbs: string): string | null {
  const rel = relative(rootAbs, targetAbs);

  if (
    !rel ||
    rel === '..' ||
    rel.startsWith(`..${sep}`) ||
    rel.startsWith('../') ||
    isAbsolute(rel)
  )
    return null;

  return rel.split('\\').join('/');
}

/** Runs `rg --files`; entries in `globs` are -g globs, except '--no-ignore'. */
function rgFiles(
  cwd: string,
  globs: string[],
  hidden = true,
  signal?: AbortSignal,
  extraArgs: string[] = [],
  target = '.',
): Promise<string[]> {
  if (signal?.aborted) return Promise.resolve([]);

  const args = [
    '--files',
    ...(hidden ? ['--hidden'] : []),
    '--color=never',
    ...extraArgs,
  ];

  for (const g of globs)
    if (g === '--no-ignore') args.push(g);
    else args.push('-g', g);

  return new Promise((resolvePromise, reject) => {
    const rg = spawn('rg', [...args, '--', target], {
      cwd,
      stdio: ['ignore', 'pipe', 'pipe'],
    });

    const files: string[] = [];
    let rest = '';
    let stderr = '';
    let aborted = false;

    const onAbort = () => {
      aborted = true;
      rg.kill();
    };

    signal?.addEventListener('abort', onAbort, {once: true});

    rg.stdout.setEncoding('utf8').on('data', (chunk: string) => {
      if (aborted || files.length >= MAX_FILES_LISTED) return;
      const lines = (rest + chunk).split('\n');
      rest = lines.pop() ?? '';

      for (const l of lines) {
        if (l)
          files.push(
            l
              .replace(/^\.[\\/]/, '')
              .split('\\')
              .join('/'),
          );

        if (files.length >= MAX_FILES_LISTED) {
          rg.kill();
          break;
        }
      }
    });

    rg.stderr.setEncoding('utf8').on('data', (c: string) => (stderr += c));
    rg.on('error', err => {
      signal?.removeEventListener('abort', onAbort);
      reject(
        (err as NodeJS.ErrnoException).code === 'ENOENT'
          ? new Error('File search needs ripgrep (rg) installed.')
          : err,
      );
    });

    // 0: files, 1: none, 2: some unreadable (still a list), a signal: we had enough or aborted.
    rg.on('close', (code, sig) => {
      signal?.removeEventListener('abort', onAbort);
      if (aborted) return resolvePromise([]);

      if (rest && files.length < MAX_FILES_LISTED) {
        files.push(
          rest
            .replace(/^\.[\\/]/, '')
            .split('\\')
            .join('/'),
        );
      }

      if (code === 0 || code === 1 || code === 2 || sig) resolvePromise(files);
      else reject(new Error(stderr.trim() || `ripgrep exited with ${code}`));
    });
  });
}

/**
 * Every file in a local folder, as ripgrep sees them (honouring .gitignore, .ignore, .rgignore, .git out). Git folders
 * include hidden files plus gitignored `.env*` files (scanned in parallel); gitless folders skip dotfiles/dotfolders
 * so internal state like `.n8n-loop` stays hidden.
 */
export async function listLocalFiles(
  cwd: string,
  hidden = true,
  signal?: AbortSignal,
): Promise<string[]> {
  if (!hidden) return rgFiles(cwd, ['!.git'], false, signal);

  const [files, env] = await Promise.all([
    rgFiles(cwd, ['!.git'], true, signal),
    rgFiles(
      cwd,
      [
        '--no-ignore',
        '.env*',
        '!**/.git',
        '!**/node_modules',
        '!**/dist',
        '!**/build',
        '!**/.turbo',
      ],
      true,
      signal,
    ).catch(() => []),
  ]);

  if (env.length === 0) return files;
  const seen = new Set(files);
  for (const f of env) if (!seen.has(f)) files.push(f);

  return files;
}

const MAX_PRUNE_GLOBS = 500;

/** Escapes ripgrep glob metacharacters in a literal directory name. */
function escapeRgGlob(segment: string): string {
  return segment.replace(/[*?[\]{}!]/g, m => `[${m}]`);
}

/**
 * Builds negative globs excluding every sibling directory along `dirParts` so `rg --files -- .` walks ONLY
 * `dirParts` while evaluating ripgrep's exact ignore rules (`.gitignore`, `.ignore`, `.rgignore`, and hidden
 * policy) on every ancestor directory. Returns `null` if the directory vanished or has too many siblings for argv.
 */
async function ancestorPruneGlobs(
  rootAbs: string,
  dirParts: string[],
): Promise<string[] | null> {
  const globs = ['!.git'];
  let curDir = rootAbs;
  let prefix = '';

  for (const keep of dirParts) {
    let entries;

    try {
      entries = await readdir(curDir, {withFileTypes: true});
    } catch {
      return null;
    }

    for (const entry of entries) {
      if (entry.name === keep || entry.name === '.git') continue;

      if (entry.isDirectory() || entry.isSymbolicLink()) {
        const escaped = escapeRgGlob(entry.name);
        globs.push(`!/${prefix ? `${prefix}/` : ''}${escaped}/`);
        if (globs.length > MAX_PRUNE_GLOBS) return null;
      }
    }

    curDir = join(curDir, keep);
    prefix = prefix ? `${prefix}/${escapeRgGlob(keep)}` : escapeRgGlob(keep);
  }

  return globs;
}

/**
 * Filters newly added candidate paths using ripgrep's exact ignore rules from `rootAbs` (evaluating ancestor
 * directory ignores like `generated/` as well as file rules like `*.log`). Returns `null` if pruning exceeds the
 * argv cap so the caller can mark the root dirty instead.
 */
async function filterAllowedByRipgrep(
  rootAbs: string,
  candidates: string[],
  hidden: boolean,
): Promise<Set<string> | null> {
  const byParent = new Map<string, string[]>();

  for (const rel of candidates) {
    const parent = dirname(rel);
    const key = parent === '.' ? '.' : parent;
    const list = byParent.get(key);
    if (list) list.push(rel);
    else byParent.set(key, [rel]);
  }

  const allowed = new Set<string>();
  let overflowed = false;

  await Promise.all(
    [...byParent.keys()].map(async parent => {
      const dirParts = parent === '.' ? [] : parent.split('/');
      const globs = await ancestorPruneGlobs(rootAbs, dirParts);

      if (!globs) {
        overflowed = true;

        return;
      }

      // Exclude child subdirectories of `parent` itself so only direct children of `parent` are walked.
      const parentAbs = parent === '.' ? rootAbs : join(rootAbs, parent);
      const prefix = dirParts.map(escapeRgGlob).join('/');

      try {
        for (const entry of await readdir(parentAbs, {withFileTypes: true})) {
          if (entry.name === '.git') continue;

          if (entry.isDirectory() || entry.isSymbolicLink()) {
            const escaped = escapeRgGlob(entry.name);
            globs.push(`!/${prefix ? `${prefix}/` : ''}${escaped}/`);

            if (globs.length > MAX_PRUNE_GLOBS) {
              overflowed = true;

              return;
            }
          }
        }
      } catch {
        return;
      }

      try {
        const listed = await rgFiles(
          rootAbs,
          globs,
          hidden,
          undefined,
          ['--max-depth', String(dirParts.length + 1)],
          '.',
        );

        for (const f of listed) allowed.add(f);
      } catch {
        // Parent vanished or unreadable; omit its candidates.
      }
    }),
  );

  return overflowed ? null : allowed;
}

/**
 * Lists files under a newly added subdirectory `dirRel` while evaluating ripgrep's ignore rules from `rootAbs`
 * (so an ignored directory like `generated/` yields no files). Returns `null` if sibling pruning exceeds the cap.
 */
async function listSubdirFromRoot(
  rootAbs: string,
  dirRel: string,
  hidden: boolean,
): Promise<string[] | null> {
  const dirParts = dirRel.split('/');
  const globs = await ancestorPruneGlobs(rootAbs, dirParts);
  if (!globs) return null;

  const prefix = `${dirRel}/`;
  const listed = await rgFiles(rootAbs, globs, hidden, undefined, [], '.');
  const out = listed.filter(f => f.startsWith(prefix));

  if (hidden) {
    const env = await rgFiles(
      join(rootAbs, dirRel),
      [
        '--no-ignore',
        '.env*',
        '!**/.git',
        '!**/node_modules',
        '!**/dist',
        '!**/build',
        '!**/.turbo',
      ],
      true,
    ).catch(() => []);

    if (env.length > 0) {
      const seen = new Set(out);

      for (const f of env) {
        const full = `${dirRel}/${f}`;
        if (!seen.has(full) && isAllowedEnvFile(full)) out.push(full);
      }
    }
  }

  return out;
}

function isAllowedEnvFile(rel: string): boolean {
  const parts = rel.split('/');
  const base = parts[parts.length - 1] ?? '';
  if (!base.startsWith('.env')) return false;

  return !parts.some(p => ENV_EXCLUDED_SEGMENTS.has(p));
}

function isGitInternalPath(rel: string): boolean {
  return rel.split('/').includes('.git');
}

function hasDotSegment(rel: string): boolean {
  return rel.split('/').some(s => s.startsWith('.'));
}

function isIgnoreRulesFile(rel: string): boolean {
  const base = basename(rel);

  return base === '.gitignore' || base === '.ignore' || base === '.rgignore';
}

interface ScanBuffer {
  changes: Set<string>;
  removals: Set<string>;
  overflow: boolean;
}

interface LocalRootEntry {
  readonly key: string;
  readonly abs: string;
  readonly hidden: boolean;
  table: IndexedTable;
  dirty: boolean;
  watched: boolean;
  indexedAt: number;
  lastUsedAt: number;
  watchRelease?: () => void;
  pendingChanges: Set<string>;
  flushTimer?: NodeJS.Timeout;
  applyInFlight?: Promise<void>;
  /** Active scan buffer: captures watcher events that arrive while a full scan is in flight. */
  scanBuffer?: ScanBuffer;
}

interface CloudRootEntry {
  readonly key: string;
  table: IndexedTable;
  indexedAt: number;
  lastUsedAt: number;
}

export interface WorkspaceFileIndexOptions {
  maxCachedRoots?: number;
  maxTotalFiles?: number;
  idleTtlMs?: number;
  unwatchedTtlMs?: number;
  cloudTtlMs?: number;
  watch?: typeof acquireWatch;
  listLocal?: typeof listLocalFiles;
  now?: () => number;
}

/**
 * Lightweight, bounded in-memory filename index shared across all `LocalWorkspaceFS` and `CloudWorkspaceFS`
 * instances in one host.
 *
 * Design goals:
 * - Zero startup or idle CPU/memory cost: roots are indexed lazily on demand or when Quick Open / mentions open.
 * - Watcher starts before the scan and buffers in-flight events so files created mid-scan are never missed.
 * - Storm-safe: large bursts (git checkout, codegen, builds) mark the root dirty in O(1) without spawning background
 *   scans; small edits update the index incrementally using ripgrep's exact ignore rules.
 * - Strict LRU + idle TTL + global file-count ceiling so many large monorepos cannot bloat memory.
 */
export class WorkspaceFileIndex {
  private readonly local = new Map<string, LocalRootEntry>();
  private readonly cloud = new Map<string, CloudRootEntry>();
  private readonly localInFlight = new Map<
    string,
    {promise: Promise<LocalRootEntry>; controller: AbortController}
  >();

  private readonly cloudInFlight = new Map<string, Promise<CloudRootEntry>>();
  private cloudInvalidationGen = 0;
  private totalFiles = 0;
  private disposed = false;
  private readonly sweepTimer: NodeJS.Timeout;

  private readonly maxCachedRoots: number;
  private readonly maxTotalFiles: number;
  private readonly idleTtlMs: number;
  private readonly unwatchedTtlMs: number;
  private readonly cloudTtlMs: number;
  private readonly watchFn: typeof acquireWatch;
  private readonly listLocalFn: typeof listLocalFiles;
  private readonly now: () => number;

  constructor(opts: WorkspaceFileIndexOptions = {}) {
    this.maxCachedRoots = opts.maxCachedRoots ?? DEFAULT_MAX_CACHED_ROOTS;
    this.maxTotalFiles = opts.maxTotalFiles ?? DEFAULT_MAX_TOTAL_FILES;
    this.idleTtlMs = opts.idleTtlMs ?? DEFAULT_IDLE_TTL_MS;
    this.unwatchedTtlMs = opts.unwatchedTtlMs ?? DEFAULT_UNWATCHED_TTL_MS;
    this.cloudTtlMs = opts.cloudTtlMs ?? DEFAULT_CLOUD_TTL_MS;
    this.watchFn = opts.watch ?? acquireWatch;
    this.listLocalFn = opts.listLocal ?? listLocalFiles;
    this.now = opts.now ?? Date.now;

    this.sweepTimer = setInterval(
      () => this.evictExpired(),
      DEFAULT_SWEEP_INTERVAL_MS,
    );

    this.sweepTimer.unref();
  }

  /** Current cache stats for telemetry, benchmarks, and tests. */
  stats(): {localRoots: number; cloudRoots: number; totalFiles: number} {
    return {
      localRoots: this.local.size,
      cloudRoots: this.cloud.size,
      totalFiles: this.totalFiles,
    };
  }

  /**
   * Warms a local root in the background (coalesced with any in-flight scan). Safe to call fire-and-forget when
   * Quick Open or mention search opens.
   */
  warmLocal(absDir: string, hidden: boolean): void {
    if (this.disposed) return;
    const abs = resolve(absDir);
    const key = this.localKey(abs, hidden);
    const existing = this.local.get(key);

    if (existing && !this.isLocalStale(existing)) {
      existing.lastUsedAt = this.now();

      return;
    }

    void this.ensureLocal(abs, hidden).catch(() => {});
  }

  /**
   * Searches one local directory (either a mount root or a subdirectory of an already-indexed root) and pushes
   * matches into `topK`.
   */
  async searchLocalDir(
    absDir: string,
    mountName: string,
    hidden: boolean,
    normalizedQuery: string,
    topK: TopKMatches,
    signal?: AbortSignal,
  ): Promise<void> {
    if (this.disposed || signal?.aborted) return;
    const abs = resolve(absDir);

    // If a parent mount root is already indexed and clean, filter it directly instead of scanning the subdir.
    const parentMatch = this.findIndexedAncestor(abs, hidden);

    if (parentMatch) {
      const {entry, subPrefix} = parentMatch;
      entry.lastUsedAt = this.now();
      await this.flushPending(entry);
      if (signal?.aborted) return;

      if (
        this.local.get(entry.key) === entry &&
        !entry.dirty &&
        !this.isLocalStale(entry)
      ) {
        this.scoreTable(
          entry.table,
          mountName,
          normalizedQuery,
          topK,
          subPrefix,
        );

        return;
      }
    }

    const entry = await this.ensureLocal(abs, hidden, signal);
    if (!entry || signal?.aborted) return;
    await this.flushPending(entry);
    if (signal?.aborted) return;

    if (entry.dirty) {
      const refreshed = await this.ensureLocal(abs, hidden, signal);
      if (!refreshed || signal?.aborted) return;
      await this.flushPending(refreshed);
      if (signal?.aborted) return;
      this.scoreTable(refreshed.table, mountName, normalizedQuery, topK);

      return;
    }

    this.scoreTable(entry.table, mountName, normalizedQuery, topK);
  }

  /** Searches one cloud workspace directory using a TTL-cached, coalesced file list. */
  async searchCloudDir(
    cacheKey: string,
    listFiles: () => Promise<string[]>,
    mountName: string,
    normalizedQuery: string,
    topK: TopKMatches,
    signal?: AbortSignal,
  ): Promise<void> {
    if (this.disposed || signal?.aborted) return;
    const entry = await this.ensureCloud(cacheKey, listFiles);
    if (!entry || signal?.aborted) return;
    this.scoreTable(entry.table, mountName, normalizedQuery, topK);
  }

  /**
   * Hints that a local file or directory changed (e.g. from UI create/delete/save). Queues it on every
   * indexed root that contains `absPath` so the next search flushes it immediately without waiting for FSEvents.
   */
  notifyLocalChange(absPath: string): void {
    const resolved = resolve(absPath);

    for (const entry of this.local.values()) {
      const rel = relativeInside(entry.abs, resolved);
      if (!rel) continue;
      this.queueWatcherPath(entry, rel, true);
    }
  }

  /**
   * Hints an explicit rename/move from `oldAbs` to `newAbs`. Removing `oldRel` explicitly prevents duplicate entries
   * on case-insensitive filesystems (e.g. `foo.ts` -> `Foo.ts`), where `lstat` still succeeds on the old spelling.
   */
  notifyLocalRename(oldAbs: string, newAbs: string): void {
    const oldResolved = resolve(oldAbs);
    const newResolved = resolve(newAbs);

    for (const entry of this.local.values()) {
      const oldRel = relativeInside(entry.abs, oldResolved);
      const newRel = relativeInside(entry.abs, newResolved);

      if (oldRel && oldRel !== newRel) {
        if (entry.scanBuffer) {
          entry.scanBuffer.removals.add(oldRel);
        } else if (!entry.dirty) {
          if (removeFileFromTable(entry.table, oldRel)) {
            this.totalFiles--;
          } else {
            this.totalFiles -= removePrefixFromTable(entry.table, oldRel);
          }
        }
      }

      if (newRel) this.queueWatcherPath(entry, newRel, true);
    }
  }

  /** Marks all cloud cache entries matching `prefix` invalid (e.g. after `saveFile` in a cloud sandbox). */
  invalidateCloud(prefix: string): void {
    this.cloudInvalidationGen++;

    for (const [key, entry] of this.cloud) {
      if (key.startsWith(prefix)) {
        this.totalFiles -= entry.table.count;
        this.cloud.delete(key);
      }
    }
  }

  /** Clears all cached entries, stops timers, kills in-flight scans, and releases all watcher handles. */
  dispose(): void {
    this.disposed = true;
    clearInterval(this.sweepTimer);

    for (const {controller} of this.localInFlight.values()) controller.abort();
    this.localInFlight.clear();
    this.cloudInFlight.clear();

    for (const entry of this.local.values()) this.teardownLocalEntry(entry);
    this.local.clear();
    this.cloud.clear();
    this.totalFiles = 0;
  }

  private localKey(abs: string, hidden: boolean): string {
    return `${abs}\0${hidden ? '1' : '0'}`;
  }

  private isLocalStale(entry: LocalRootEntry): boolean {
    if (entry.dirty) return true;
    const age = this.now() - entry.indexedAt;
    if (!entry.watched && age >= this.unwatchedTtlMs) return true;

    return false;
  }

  private findIndexedAncestor(
    abs: string,
    hidden: boolean,
  ): {entry: LocalRootEntry; subPrefix: string} | null {
    for (const entry of this.local.values()) {
      if (entry.hidden !== hidden || entry.dirty) continue;
      if (entry.abs === abs) continue;
      const rel = relativeInside(entry.abs, abs);
      if (!rel) continue;

      return {entry, subPrefix: `${rel}/`};
    }

    return null;
  }

  private async ensureLocal(
    abs: string,
    hidden: boolean,
    signal?: AbortSignal,
  ): Promise<LocalRootEntry | null> {
    const key = this.localKey(abs, hidden);
    const existing = this.local.get(key);

    if (existing && !this.isLocalStale(existing)) {
      existing.lastUsedAt = this.now();

      return existing;
    }

    const active = this.localInFlight.get(key);

    if (active) {
      return this.awaitWithSignal(active.promise, signal);
    }

    const controller = new AbortController();
    const scanPromise = this.scanLocal(key, abs, hidden, controller.signal);
    this.localInFlight.set(key, {promise: scanPromise, controller});

    try {
      return await this.awaitWithSignal(scanPromise, signal);
    } finally {
      if (this.localInFlight.get(key)?.promise === scanPromise)
        this.localInFlight.delete(key);
    }
  }

  private async scanLocal(
    key: string,
    abs: string,
    hidden: boolean,
    signal: AbortSignal,
  ): Promise<LocalRootEntry> {
    const scanBuffer: ScanBuffer = {
      changes: new Set(),
      removals: new Set(),
      overflow: false,
    };

    const existing = this.local.get(key);

    // Start watching BEFORE enumerating so files created/deleted mid-scan are buffered and applied after the scan.
    const watchState: {
      entry?: LocalRootEntry;
      release?: () => void;
      watched: boolean;
    } = {watched: false};

    if (existing) {
      existing.scanBuffer = scanBuffer;
      if (!existing.watched) this.attachWatcher(existing);
    } else {
      try {
        watchState.release = this.watchFn(abs, true, ['.git'], {
          onEvent: rel => {
            if (this.disposed) return;

            if (watchState.entry) {
              this.handleWatchEvent(watchState.entry, rel);

              return;
            }

            if (!rel) {
              scanBuffer.overflow = true;
              scanBuffer.changes.clear();

              return;
            }

            const norm = rel.split('\\').join('/');
            if (isGitInternalPath(norm)) return;
            this.recordScanChange(scanBuffer, norm);
          },
          onError: () => {
            watchState.watched = false;
            watchState.release = undefined;

            if (watchState.entry) {
              watchState.entry.watched = false;
              watchState.entry.watchRelease = undefined;
            }
          },
        });

        watchState.watched = true;
      } catch {
        watchState.watched = false;
        watchState.release = undefined;
      }
    }

    let files: string[];

    try {
      files = await this.listLocalFn(abs, hidden, signal);
    } catch (err) {
      if (existing) {
        if (existing.scanBuffer === scanBuffer) existing.scanBuffer = undefined;
        this.markDirty(existing);
      }

      watchState.release?.();
      throw err;
    }

    if (this.disposed || signal.aborted) {
      if (existing) {
        if (existing.scanBuffer === scanBuffer) existing.scanBuffer = undefined;
        this.markDirty(existing);
      }

      watchState.release?.();
      throw new Error('File index scan aborted.');
    }

    const now = this.now();
    const table = buildTable(files);
    const prev = this.local.get(key);

    if (prev) {
      if (prev.scanBuffer === scanBuffer) prev.scanBuffer = undefined;
      watchState.release?.();
      this.totalFiles -= prev.table.count;
      prev.table = table;
      prev.dirty = scanBuffer.overflow;
      prev.indexedAt = now;
      prev.lastUsedAt = now;
      prev.pendingChanges.clear();
      clearTimeout(prev.flushTimer);
      prev.flushTimer = undefined;

      if (!scanBuffer.overflow) {
        for (const oldRel of scanBuffer.removals) {
          if (!removeFileFromTable(table, oldRel))
            removePrefixFromTable(table, oldRel);
        }

        for (const rel of scanBuffer.changes) prev.pendingChanges.add(rel);
      }

      this.totalFiles += table.count;
      if (!prev.watched) this.attachWatcher(prev);
      this.enforceBudgets(key);

      return prev;
    }

    if (!scanBuffer.overflow) {
      for (const oldRel of scanBuffer.removals) {
        if (!removeFileFromTable(table, oldRel))
          removePrefixFromTable(table, oldRel);
      }
    }

    const entry: LocalRootEntry = {
      key,
      abs,
      hidden,
      table,
      dirty: scanBuffer.overflow,
      watched: watchState.watched,
      watchRelease: watchState.release,
      indexedAt: now,
      lastUsedAt: now,
      pendingChanges: new Set(scanBuffer.overflow ? [] : scanBuffer.changes),
    };

    watchState.entry = entry;
    this.local.set(key, entry);
    this.totalFiles += table.count;
    this.enforceBudgets(key);

    return entry;
  }

  private recordScanChange(buffer: ScanBuffer, rel: string): void {
    if (buffer.overflow) return;

    if (isIgnoreRulesFile(rel)) {
      buffer.overflow = true;
      buffer.changes.clear();

      return;
    }

    buffer.changes.add(rel);

    if (buffer.changes.size > INCREMENTAL_BATCH_LIMIT) {
      buffer.overflow = true;
      buffer.changes.clear();
    }
  }

  private handleWatchEvent(entry: LocalRootEntry, rel: string | null): void {
    if (this.disposed || this.local.get(entry.key) !== entry) return;

    if (!rel) {
      if (entry.scanBuffer) {
        entry.scanBuffer.overflow = true;
        entry.scanBuffer.changes.clear();
      } else {
        this.markDirty(entry);
      }

      return;
    }

    const norm = rel.split('\\').join('/');
    if (isGitInternalPath(norm)) return;
    this.queueWatcherPath(entry, norm, false);
  }

  private attachWatcher(entry: LocalRootEntry): void {
    try {
      entry.watchRelease = this.watchFn(entry.abs, true, ['.git'], {
        onEvent: rel => this.handleWatchEvent(entry, rel),
        onError: () => {
          entry.watched = false;
          entry.watchRelease = undefined;
        },
      });

      entry.watched = true;
    } catch {
      entry.watched = false;
      entry.watchRelease = undefined;
    }
  }

  private markDirty(entry: LocalRootEntry): void {
    entry.dirty = true;
    entry.pendingChanges.clear();
    clearTimeout(entry.flushTimer);
    entry.flushTimer = undefined;
  }

  private queueWatcherPath(
    entry: LocalRootEntry,
    rel: string,
    immediate: boolean,
  ): void {
    if (entry.scanBuffer) {
      this.recordScanChange(entry.scanBuffer, rel);

      return;
    }

    if (entry.dirty) return;

    if (isIgnoreRulesFile(rel)) {
      this.markDirty(entry);

      return;
    }

    entry.pendingChanges.add(rel);

    if (entry.pendingChanges.size > INCREMENTAL_BATCH_LIMIT) {
      this.markDirty(entry);

      return;
    }

    if (immediate) return;

    entry.flushTimer ??= setTimeout(() => {
      entry.flushTimer = undefined;
      void this.flushPending(entry);
    }, WATCH_BATCH_MS);

    entry.flushTimer.unref();
  }

  private async flushPending(entry: LocalRootEntry): Promise<void> {
    clearTimeout(entry.flushTimer);
    entry.flushTimer = undefined;

    if (entry.applyInFlight) await entry.applyInFlight;

    if (
      this.disposed ||
      this.local.get(entry.key) !== entry ||
      entry.dirty ||
      entry.pendingChanges.size === 0
    )
      return;

    const batch = [...entry.pendingChanges];
    entry.pendingChanges.clear();

    const task = this.applyIncrementalBatch(entry, batch);
    entry.applyInFlight = task;

    try {
      await task;
    } finally {
      if (entry.applyInFlight === task) entry.applyInFlight = undefined;
    }

    // Drain any changes that arrived while the batch was running.
    if (
      !this.disposed &&
      this.local.get(entry.key) === entry &&
      !entry.dirty &&
      entry.pendingChanges.size > 0
    )
      await this.flushPending(entry);
  }

  private isEntryLive(entry: LocalRootEntry): boolean {
    return (
      !this.disposed && this.local.get(entry.key) === entry && !entry.dirty
    );
  }

  private async applyIncrementalBatch(
    entry: LocalRootEntry,
    batch: string[],
  ): Promise<void> {
    const newCandidates: string[] = [];
    const newDirs: string[] = [];
    const missing: string[] = [];

    for (const rel of batch) {
      if (!this.isEntryLive(entry)) return;
      const absPath = join(entry.abs, rel);

      try {
        const info = await lstat(absPath);

        if (info.isDirectory()) {
          newDirs.push(rel);
          continue;
        }

        if (!info.isFile() && !info.isSymbolicLink()) continue;

        if (ensurePathMap(entry.table).has(rel)) continue;
        if (!entry.hidden && hasDotSegment(rel)) continue;
        if (isGitInternalPath(rel)) continue;

        newCandidates.push(rel);
      } catch {
        missing.push(rel);
      }
    }

    if (!this.isEntryLive(entry)) return;

    // Perform all async checks and directory listings BEFORE mutating entry.table / totalFiles, so a mid-batch
    // dirty transition or eviction never leaves partial mutations or skips global budget enforcement.
    const toAdd: string[] = [];

    // 1. Check new candidate files against ripgrep's exact ignore rules from rootAbs.
    if (newCandidates.length > 0) {
      const toCheck: string[] = [];

      for (const rel of newCandidates) {
        if (entry.hidden && isAllowedEnvFile(rel)) toAdd.push(rel);
        else toCheck.push(rel);
      }

      if (toCheck.length > 0) {
        const allowed = await filterAllowedByRipgrep(
          entry.abs,
          toCheck,
          entry.hidden,
        );

        if (!this.isEntryLive(entry)) return;

        if (allowed === null) {
          this.markDirty(entry);

          return;
        }

        for (const rel of toCheck) {
          if (allowed.has(rel)) toAdd.push(rel);
        }
      }
    }

    // 2. For newly created or renamed-in directories, scan each subdirectory respecting root ignore rules.
    for (const dirRel of newDirs) {
      if (!this.isEntryLive(entry)) return;
      if (!entry.hidden && hasDotSegment(dirRel)) continue;

      try {
        if (this.listLocalFn === listLocalFiles) {
          const subFiles = await listSubdirFromRoot(
            entry.abs,
            dirRel,
            entry.hidden,
          );

          if (!this.isEntryLive(entry)) return;

          if (subFiles === null) {
            this.markDirty(entry);

            return;
          }

          for (const fullRel of subFiles) toAdd.push(fullRel);
        } else {
          const subFiles = await this.listLocalFn(
            join(entry.abs, dirRel),
            entry.hidden,
          );

          if (!this.isEntryLive(entry)) return;
          for (const sub of subFiles) toAdd.push(`${dirRel}/${sub}`);
        }
      } catch {
        // Directory vanished before scan completed; ignore.
      }
    }

    // 3. Atomic commit: only mutate table and totalFiles if the entry is still live, then enforce global budgets.
    if (!this.isEntryLive(entry)) return;

    for (const rel of missing) {
      if (removeFileFromTable(entry.table, rel)) {
        this.totalFiles--;
      } else {
        this.totalFiles -= removePrefixFromTable(entry.table, rel);
      }
    }

    let addedCount = 0;

    for (const rel of toAdd) {
      if (addToTable(entry.table, rel)) {
        this.totalFiles++;
        addedCount++;
      }
    }

    if (addedCount > 0) this.enforceBudgets(entry.key);
  }

  private async ensureCloud(
    cacheKey: string,
    listFiles: () => Promise<string[]>,
  ): Promise<CloudRootEntry | null> {
    const existing = this.cloud.get(cacheKey);
    const now = this.now();

    if (existing && now - existing.indexedAt < this.cloudTtlMs) {
      existing.lastUsedAt = now;

      return existing;
    }

    const active = this.cloudInFlight.get(cacheKey);
    if (active) return active;

    const startGen = this.cloudInvalidationGen;

    const task = (async () => {
      const files = await listFiles();
      const t = this.now();
      const table = buildTable(files);
      const entry: CloudRootEntry = {
        key: cacheKey,
        table,
        indexedAt: t,
        lastUsedAt: t,
      };

      // Discard from cache if an invalidation occurred while the remote listing was in flight.
      if (!this.disposed && this.cloudInvalidationGen === startGen) {
        const prev = this.cloud.get(cacheKey);
        if (prev) this.totalFiles -= prev.table.count;
        this.cloud.set(cacheKey, entry);
        this.totalFiles += table.count;
        this.enforceBudgets(cacheKey);
      }

      return entry;
    })();

    this.cloudInFlight.set(cacheKey, task);

    try {
      return await task;
    } finally {
      if (this.cloudInFlight.get(cacheKey) === task)
        this.cloudInFlight.delete(cacheKey);
    }
  }

  private scoreTable(
    table: IndexedTable,
    mountName: string,
    q: string,
    topK: TopKMatches,
    subPrefix?: string,
  ): void {
    const {paths, lowerPaths, nameOffsets, count} = table;
    const prefixLen = subPrefix ? subPrefix.length : 0;

    for (let i = 0; i < count; i++) {
      const lower = lowerPaths[i]!;

      if (subPrefix !== undefined) {
        // Compare original path prefix using filesystem case; keep lowercase matching for the search query only.
        const orig = paths[i]!;
        if (!orig.startsWith(subPrefix)) continue;
        const s = scoreIndexedPath(q, lower, nameOffsets[i]!, prefixLen);
        if (s >= 0) topK.push(`${mountName}/${orig.slice(prefixLen)}`, s);
      } else {
        const s = scoreIndexedPath(q, lower, nameOffsets[i]!, 0);
        if (s >= 0) topK.push(`${mountName}/${paths[i]!}`, s);
      }
    }
  }

  private enforceBudgets(keepKey: string): void {
    // 1. Cap local roots count.
    while (this.local.size > this.maxCachedRoots) {
      const victim = this.oldestKey(this.local, keepKey);
      if (!victim) break;
      this.evictLocal(victim);
    }

    // 2. Cap cloud roots count.
    while (this.cloud.size > this.maxCachedRoots) {
      const victim = this.oldestKey(this.cloud, keepKey);
      if (!victim) break;
      this.evictCloud(victim);
    }

    // 3. Cap total indexed files across local + cloud.
    while (this.totalFiles > this.maxTotalFiles) {
      const oldestLocal = this.oldestEntry(this.local, keepKey);
      const oldestCloud = this.oldestEntry(this.cloud, keepKey);
      if (!oldestLocal && !oldestCloud) break;

      if (
        oldestLocal &&
        (!oldestCloud || oldestLocal.lastUsedAt <= oldestCloud.lastUsedAt)
      ) {
        this.evictLocal(oldestLocal.key);
      } else if (oldestCloud) {
        this.evictCloud(oldestCloud.key);
      }
    }
  }

  private evictExpired(): void {
    const cutoff = this.now() - this.idleTtlMs;

    for (const [key, entry] of this.local) {
      if (entry.lastUsedAt < cutoff) this.evictLocal(key);
    }

    const cloudCutoff = this.now() - this.cloudTtlMs;

    for (const [key, entry] of this.cloud) {
      if (entry.indexedAt < cloudCutoff) this.evictCloud(key);
    }
  }

  private oldestKey<T extends {key: string; lastUsedAt: number}>(
    map: Map<string, T>,
    keepKey: string,
  ): string | null {
    return this.oldestEntry(map, keepKey)?.key ?? null;
  }

  private oldestEntry<T extends {key: string; lastUsedAt: number}>(
    map: Map<string, T>,
    keepKey: string,
  ): T | null {
    let best: T | null = null;

    for (const entry of map.values()) {
      if (entry.key === keepKey) continue;
      if (!best || entry.lastUsedAt < best.lastUsedAt) best = entry;
    }

    return best;
  }

  private evictLocal(key: string): void {
    const entry = this.local.get(key);
    if (!entry) return;
    this.local.delete(key);
    this.totalFiles -= entry.table.count;
    this.teardownLocalEntry(entry);
  }

  private evictCloud(key: string): void {
    const entry = this.cloud.get(key);
    if (!entry) return;
    this.cloud.delete(key);
    this.totalFiles -= entry.table.count;
  }

  private teardownLocalEntry(entry: LocalRootEntry): void {
    clearTimeout(entry.flushTimer);
    entry.flushTimer = undefined;
    entry.pendingChanges.clear();
    entry.watchRelease?.();
    entry.watchRelease = undefined;
    entry.watched = false;
  }

  private awaitWithSignal<T>(
    promise: Promise<T>,
    signal?: AbortSignal,
  ): Promise<T | null> {
    if (!signal) return promise;
    if (signal.aborted) return Promise.resolve(null);

    return new Promise((resolvePromise, reject) => {
      const onAbort = () => resolvePromise(null);
      signal.addEventListener('abort', onAbort, {once: true});
      promise.then(
        val => {
          signal.removeEventListener('abort', onAbort);
          resolvePromise(val);
        },
        err => {
          signal.removeEventListener('abort', onAbort);
          reject(err);
        },
      );
    });
  }
}
