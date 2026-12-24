import {join, resolve} from 'node:path';

import {dirExists, type DirWatch, watchDir} from './dir-watch';
import {git} from './git/git';

/** How long changes are gathered before the folders they touched are pushed. */
const WATCH_DEBOUNCE_MS = 100;

/**
 * Churn nobody browses and build/test caches that flood FSEvents during builds and test runs without changing
 * tracked source files.
 */
const IGNORED_SEGMENTS = new Set([
  '.git',
  'node_modules',
  '.DS_Store',
  '.turbo',
  'dist',
  '.next',
  '.nuxt',
  '.vite',
  '.cache',
  '.vitest',
  'coverage',
  '.pnpm-store',
  '.parcel-cache',
  '.svelte-kit',
  '__pycache__',
  '.pytest_cache',
  '.mypy_cache',
  '.ruff_cache',
]);

/** Shared ignore list passed to `acquireWatch` so `FileWatch` and `WorkspaceFileIndex` share one FSEvents stream. */
export const WATCH_IGNORED_SEGMENTS: readonly string[] = [...IGNORED_SEGMENTS];

export const isIgnoredChange = (rel: string): boolean =>
  rel.split(/[\\/]/).some(s => IGNORED_SEGMENTS.has(s));

/** The folder holding `rel` in tree paths ("folder-name/rest"): `name` itself for something at a folder's top. */
export const parentDir = (name: string, rel: string): string => {
  const parts = rel.split(/[\\/]/).filter(Boolean);

  return [name, ...parts.slice(0, -1)].join('/');
};

/** Gathers folders for `ms` after the first one, then calls `flush` once with each of them a single time. */
export function coalesce(ms: number, flush: (dirs: string[]) => void) {
  const pending = new Set<string>();
  let timer: NodeJS.Timeout | undefined;

  return {
    add(dir: string) {
      pending.add(dir);
      timer ??= setTimeout(() => {
        timer = undefined;
        const dirs = [...pending];
        pending.clear();
        flush(dirs);
      }, ms);
    },
    cancel() {
      clearTimeout(timer);
      timer = undefined;
      pending.clear();
    },
  };
}

/**
 * Calls `fn` `delay` ms after the first call, then at most once every `gap` ms however often it's called. When
 * `maxGap` is greater than `gap`, sustained churn that keeps arriving during the cooldown backs off exponentially
 * up to `maxGap`, resetting to `gap` once a window passes quietly.
 */
export function throttle(
  delay: number,
  gap: number,
  fn: () => void,
  maxGap = gap,
) {
  let timer: NodeJS.Timeout | undefined;
  let last = -Infinity;
  let currentGap = gap;

  return {
    call() {
      if (timer) return;
      const now = Date.now();
      const remaining = last + currentGap - now;
      const sustained = remaining > 0;

      if (!sustained) currentGap = gap;

      timer = setTimeout(
        () => {
          timer = undefined;
          last = Date.now();
          if (sustained) currentGap = Math.min(maxGap, currentGap * 2);
          fn();
        },
        Math.max(delay, remaining),
      );
    },
    cancel() {
      clearTimeout(timer);
      timer = undefined;
      currentGap = gap;
    },
  };
}

/**
 * How long a folder stays watched after its last user let go of it. Opening a thread, and hiding and showing the
 * window, stop the watches and start them again, on the same folders more often than not; each time for real would
 * have the system set its watching up again (see `watchDir`), which adds up while its file events service is busy.
 */
const RELEASE_DELAY_MS = 10_000;

interface SharedListener {
  onEvent(rel: string | null): void;
  onError(): void;
}

interface SharedEntry {
  watcher: DirWatch;
  listeners: Set<SharedListener>;
  /** Closes it, once nobody has used it for `RELEASE_DELAY_MS`. */
  closing?: NodeJS.Timeout;
}

/**
 * One watch per folder, shared by the `FileWatch` and `CheckoutWatch` instances that want it, so the host opens one
 * FSEvents stream per repo root instead of two.
 */
const shared = new Map<string, SharedEntry>();

/**
 * Watches `abs`, with what's under it when `recursive`; with `ignore`, without changes inside folders so named.
 * Returns what lets go of it. `watch` is `watchDir` everywhere but in tests.
 */
export function acquireWatch(
  abs: string,
  recursive: boolean,
  ignore: readonly string[] | undefined,
  listener: SharedListener,
  watch: typeof watchDir = watchDir,
): () => void {
  const dir = resolve(abs);
  const key = [dir, recursive, ...(ignore ?? [])].join('\n');
  let entry = shared.get(key);

  if (!entry) {
    const listeners = new Set<SharedListener>();
    const created: SharedEntry = {
      listeners,
      watcher: watch(
        dir,
        {recursive, ignore},
        rel => {
          for (const l of Array.from(listeners)) l.onEvent(rel);
        },
        () => {
          if (shared.get(key) === created) shared.delete(key);
          clearTimeout(created.closing);
          for (const l of Array.from(listeners)) l.onError();
          listeners.clear();
        },
      ),
    };

    entry = created;
    shared.set(key, entry);
  }

  const held = entry;
  clearTimeout(held.closing);
  held.closing = undefined;
  held.listeners.add(listener);
  let released = false;

  return () => {
    if (released) return;
    released = true;
    held.listeners.delete(listener);
    if (held.listeners.size > 0 || shared.get(key) !== held) return;

    held.closing = setTimeout(() => {
      shared.delete(key);
      held.watcher.close();
    }, RELEASE_DELAY_MS);

    held.closing.unref();
  };
}

/**
 * Watches the folders a file tree shows, one tree at a time, and says which of the tree's folders changed. Needs
 * recursive fs.watch: native on macOS and Windows, and on Linux since Node 20.
 */
export class FileWatch {
  private releases: (() => void)[] = [];
  private batch: ReturnType<typeof coalesce> | undefined;

  constructor(
    private readonly onChange: (dirs: string[]) => void,
    /** A watcher failed after it started; the tree should poll instead. */
    private readonly onFailed: () => void,
  ) {}

  /** Replaces any watch with one on `roots`; throws when one can't start (nothing stays watched then). */
  start(roots: {name: string; abs: string}[]): void {
    this.stop();
    const batch = coalesce(WATCH_DEBOUNCE_MS, this.onChange);
    this.batch = batch;

    try {
      for (const {name, abs} of roots)
        this.releases.push(
          acquireWatch(abs, true, WATCH_IGNORED_SEGMENTS, {
            onEvent: rel => {
              if (rel && isIgnoredChange(rel)) return;
              batch.add(parentDir(name, rel ?? ''));
            },
            onError: () => {
              this.stop();
              this.onFailed();
            },
          }),
        );
    } catch (err) {
      this.stop();
      throw err;
    }
  }

  stop(): void {
    this.batch?.cancel();
    this.batch = undefined;
    for (const release of this.releases) release();
    this.releases = [];
  }
}

/** git's files that say what's staged, which branch is out and where branches point; `refs/` holds the rest. */
const GIT_STATE_FILES = new Set(['HEAD', 'index', 'packed-refs', 'config']);

/** How long after a change the checkout is said to have changed, and the min/max time between two sayings. */
const CHECKOUT_DELAY_MS = 125;
const CHECKOUT_GAP_MS = 3000;
const CHECKOUT_MAX_GAP_MS = 10_000;

/**
 * Watches a checkout for anything that changes what git status says: its files, and git's own record of the index,
 * HEAD and branches, so a `git add` or a commit made in a terminal shows too. Calls `onChange` 125ms after a change,
 * then at most every 3s, backing off to 10s during sustained churn so a build asks git rarely.
 * shortcut: one checkout per host, the last `start` wins; count watchers per checkout if two panels ever need one each.
 */
export class CheckoutWatch {
  private readonly changed = throttle(
    CHECKOUT_DELAY_MS,
    CHECKOUT_GAP_MS,
    () => this.onChange(),
    CHECKOUT_MAX_GAP_MS,
  );

  // A working-tree watch that fails stops quietly; the panel's own timer still refreshes.
  private readonly files = new FileWatch(
    () => this.changed.call(),
    () => {},
  );

  private releases: (() => void)[] = [];
  /** Bumped by stop, so a start still finding its git folders watches nothing after it. */
  private generation = 0;

  constructor(private readonly onChange: () => void) {}

  /** Replaces any watch with one on `roots`; folders missing on disk are skipped quietly. */
  async start(roots: {name: string; abs: string}[]): Promise<void> {
    this.stop();
    const generation = this.generation;
    const existing = roots.filter(r => dirExists(r.abs));
    if (existing.length === 0) return;

    try {
      this.files.start(existing);
    } catch (err) {
      if (!isMissingDirError(err)) throw err;
    }

    const repos = (await Promise.all(existing.map(r => gitDirs(r.abs)))).filter(
      r => r !== null,
    );

    if (generation !== this.generation) return;
    for (const dir of new Set(repos.flatMap(r => [r.git, r.common])))
      this.watch(dir, false, name => !name || GIT_STATE_FILES.has(name));
    for (const common of new Set(repos.map(r => r.common)))
      this.watch(join(common, 'refs'), true, () => true);
  }

  stop(): void {
    this.generation++;
    this.files.stop();
    this.changed.cancel();
    for (const release of this.releases) release();
    this.releases = [];
  }

  private watch(
    dir: string,
    recursive: boolean,
    wanted: (name: string | null) => boolean,
  ): void {
    try {
      this.releases.push(
        acquireWatch(dir, recursive, undefined, {
          onEvent: name => {
            if (wanted(name)) this.changed.call();
          },
          // A git folder that goes away, e.g. a removed worktree's, just stops being watched.
          onError: () => {},
        }),
      );
    } catch (err) {
      if (!isMissingDirError(err)) throw err;
    }
  }
}

function isMissingDirError(err: unknown): boolean {
  const code = (err as NodeJS.ErrnoException | null | undefined)?.code;

  return code === 'ENOENT' || code === 'ENOTDIR';
}

/** Where git keeps a checkout's index and HEAD, and its branches: the same folder except in a linked worktree. Null outside git. */
async function gitDirs(
  cwd: string,
): Promise<{git: string; common: string} | null> {
  try {
    const [dir, common] = (
      await git(cwd, ['rev-parse', '--absolute-git-dir', '--git-common-dir'])
    )
      .trim()
      .split('\n');

    return dir && common ? {git: dir, common: resolve(cwd, common)} : null;
  } catch {
    return null;
  }
}
