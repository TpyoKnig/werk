import {AsyncLocalStorage} from 'node:async_hooks';
import {execFile, spawn} from 'node:child_process';
import {randomUUID} from 'node:crypto';
import {
  constants,
  copyFileSync,
  existsSync,
  mkdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import {tmpdir} from 'node:os';
import {dirname, join, resolve, sep} from 'node:path';
import {promisify} from 'node:util';

const run = promisify(execFile);

/**
 * Prevents read-only git commands (diff, ls-files, log, rev-parse, etc.) from taking optional locks or rewriting
 * `.git/index`. Calls that opt into git's untracked cache (`core.untrackedCache=true`, i.e. `CACHED_STATUS`) are
 * allowed optional locks so git can persist the untracked cache in `.git/index` and avoid full directory walks.
 */
const gitEnv = (
  args: readonly string[],
  env?: Record<string, string>,
): NodeJS.ProcessEnv =>
  args.includes('core.untrackedCache=true')
    ? {...process.env, ...env}
    : {...process.env, GIT_OPTIONAL_LOCKS: '0', ...env};

/**
 * The config every git in a PR review's checkout runs with, so nothing the PR ships makes git run it: a relative
 * `core.hooksPath` (husky's `.husky/_`, say) finds hooks in the checkout itself, and `reference-transaction`,
 * `post-index-change` and the like fire on everyday commands, even `git status`. Also off there: an fsmonitor (whose
 * path may be relative too), submodules, the user's attributes file and Git LFS's filters.
 *
 * Still in effect: filter, textconv and merge drivers the user's own config defines, which the PR's in-tree
 * `.gitattributes` can name (git has no switch for in-tree attributes).
 */
export const REVIEW_SAFE_GIT: readonly string[] = [
  '-c',
  'core.hooksPath=/dev/null',
  '-c',
  'core.fsmonitor=false',
  '-c',
  'submodule.recurse=false',
  '-c',
  'core.attributesFile=/dev/null',
  '-c',
  'filter.lfs.smudge=',
  '-c',
  'filter.lfs.process=',
  '-c',
  'filter.lfs.required=false',
];

/** {@link REVIEW_SAFE_GIT} for commands that touch only this computer: no transport to a local repository either. */
export const REVIEW_LOCAL_GIT: readonly string[] = [
  ...REVIEW_SAFE_GIT,
  '-c',
  'protocol.file.allow=never',
];

/** The folders of PR review checkouts, as the app's records have them now (see `setReviewCheckouts`). */
let reviewCheckouts: () => Iterable<string> = () => [];

/**
 * Says where PR review checkouts are: every local git run in one, whoever runs it, gets {@link REVIEW_LOCAL_GIT} and no
 * optional locks. Asked on each run, so a checkout made or removed since counts at once.
 */
export function setReviewCheckouts(source: () => Iterable<string>): void {
  reviewCheckouts = source;
}

const realPaths = new Map<string, string>();

/** A folder with its links resolved, once it exists; kept, as checkouts don't move. */
function realOf(path: string): string {
  const known = realPaths.get(path);
  if (known) return known;

  try {
    const real = realpathSync(path);
    realPaths.set(path, real);

    return real;
  } catch {
    return path;
  }
}

const within = (path: string, folder: string) =>
  path === folder || path.startsWith(folder + sep);

/** Whether `cwd` is in a PR review checkout. */
export function inReviewCheckout(cwd: string): boolean {
  const asGiven = resolve(cwd);
  const real = realOf(asGiven);

  for (const folder of reviewCheckouts()) {
    const f = resolve(folder);
    const fReal = realOf(f);
    if ([asGiven, real].some(p => within(p, f) || within(p, fReal)))
      return true;
  }

  return false;
}

/**
 * The config the agent harness's own git lookups (its status and HEAD reads) run with in a session on `dirs`:
 * {@link REVIEW_LOCAL_GIT} when any is a PR review checkout, or the session is a PR review's run; none otherwise, so a
 * chat thread's status keeps its fsmonitor.
 */
export function harnessGitConfig(
  dirs: readonly string[],
  prRun = false,
): readonly string[] | undefined {
  return prRun || dirs.some(inReviewCheckout) ? REVIEW_LOCAL_GIT : undefined;
}

/**
 * How git runs in `cwd`: its arguments with `config` put first, and its environment. In a PR review checkout the
 * config is {@link REVIEW_LOCAL_GIT} and optional locks are off, so a status writes no index that would fire a hook.
 */
export function localGitCall(
  cwd: string,
  args: readonly string[],
  env?: Record<string, string>,
): {config: readonly string[]; env: NodeJS.ProcessEnv} {
  if (!inReviewCheckout(cwd)) return {config: [], env: gitEnv(args, env)};

  return {
    config: REVIEW_LOCAL_GIT,
    env: {...process.env, ...env, GIT_OPTIONAL_LOCKS: '0'},
  };
}

/** Caps concurrent local `git` child processes so a multi-hook refresh burst cannot saturate CPU/I/O on large repos. */
export const MAX_CONCURRENT_GIT = 8;
/** Extra slots reserved for user-initiated git operations so background status/commit polling cannot starve them. */
const HIGH_PRIORITY_EXTRA = 2;
const gitPriority = new AsyncLocalStorage<'high' | 'normal'>();

/** Runs `work` with interactive git priority (reserved slots + queued ahead of background git calls). */
export function withGitPriority<T>(
  priority: 'high' | 'normal',
  work: () => Promise<T>,
): Promise<T> {
  return gitPriority.run(priority, work);
}

let activeGit = 0;
const highGitWaiters: (() => void)[] = [];
const normalGitWaiters: (() => void)[] = [];

export async function withGitSlot<T>(work: () => Promise<T>): Promise<T> {
  const high = gitPriority.getStore() === 'high';
  const limit = high
    ? MAX_CONCURRENT_GIT + HIGH_PRIORITY_EXTRA
    : MAX_CONCURRENT_GIT;

  if (activeGit < limit) {
    activeGit++;
  } else {
    await new Promise<void>(resolve =>
      (high ? highGitWaiters : normalGitWaiters).push(resolve),
    );
  }

  try {
    return await work();
  } finally {
    // High-priority waiters can take any freed slot; normal waiters only take slots within MAX_CONCURRENT_GIT.
    const next =
      highGitWaiters.shift() ??
      (activeGit <= MAX_CONCURRENT_GIT ? normalGitWaiters.shift() : undefined);

    if (next) {
      // Hand the slot directly to the next waiter without decrementing `activeGit`, so a synchronous
      // caller arriving in the microtask gap cannot steal the slot and exceed the cap.
      next();
    } else {
      activeGit--;
    }
  }
}

/**
 * The machine a repository lives on, as far as snapshots, turn diffs and rebuilds need it: git, file sizes and scratch
 * files. The laptop's is `localGit`; a cloud sandbox supplies its own, so the same code snapshots and rebuilds there.
 */
export interface GitHost {
  /** Runs git in `cwd` and returns its trimmed stdout; rejects when git exits non-zero. */
  git(
    cwd: string,
    args: readonly string[],
    env?: Record<string, string>,
  ): Promise<string>;
  /**
   * Like `git`, but stdout comes back untouched (porcelain output can start with a space), and a failure's message is
   * git's own stderr.
   */
  gitRaw(
    cwd: string,
    args: readonly string[],
    env?: Record<string, string>,
  ): Promise<string>;
  exists(abs: string): Promise<boolean>;
  /** The path with symlinks resolved, or the path itself when it can't be. */
  realpath(abs: string): Promise<string>;
  mkdir(abs: string): Promise<void>;
  /** A file's text, as UTF-8. */
  readFile(abs: string): Promise<string>;
  /** The size in bytes of a file, or undefined when nothing is there. */
  size(abs: string): Promise<number | undefined>;
  /** A path for a scratch file that nothing else uses. */
  tempPath(): string;
  writeFile(abs: string, data: string): Promise<void>;
  /** Copies a file byte for byte, making the folders it goes in; one already at `to` is left alone. */
  copyFile(from: string, to: string): Promise<void>;
  remove(abs: string): Promise<void>;
}

/**
 * Short read-only git subcommands that are safe to bound with a timeout.
 * Commands that run user hooks (commit, push, rebase, merge, checkout) or transfer large
 * amounts of data (fetch, pull, clone) are intentionally left unbounded.
 */
const READONLY_GIT_CMDS = new Set([
  'status',
  'rev-parse',
  'symbolic-ref',
  'show-ref',
  'for-each-ref',
  'diff',
  'diff-index',
  'diff-tree',
  'log',
  'show',
  'ls-files',
  'ls-tree',
  'branch',
  'tag',
  'config',
  'merge-base',
  'rev-list',
  'cat-file',
  'check-ignore',
  'remote',
  'describe',
  'shortlog',
]);

export const READONLY_GIT_TIMEOUT_MS = 60_000;

function gitTimeoutMs(args: readonly string[]): number | undefined {
  for (let i = 0; i < args.length; i++) {
    const a = args[i]!;

    if (a === '-c' || a === '-C' || a === '--git-dir' || a === '--work-tree') {
      i++;
      continue;
    }

    if (!a.startsWith('-')) {
      if (a === 'worktree') {
        return args[i + 1] === 'list' ? READONLY_GIT_TIMEOUT_MS : undefined;
      }

      return READONLY_GIT_CMDS.has(a) ? READONLY_GIT_TIMEOUT_MS : undefined;
    }
  }

  return undefined;
}

export const localGit: GitHost = {
  async git(cwd, args, env = {}) {
    return withGitSlot(async () => {
      const call = localGitCall(cwd, args, env);
      const {stdout} = await run('git', ['-C', cwd, ...call.config, ...args], {
        env: call.env,
        maxBuffer: 256 * 1024 * 1024,
        timeout: gitTimeoutMs(args),
      });

      return stdout.trim();
    });
  },
  async gitRaw(cwd, args, env) {
    return withGitSlot(async () => {
      try {
        const call = localGitCall(cwd, args, env);
        const {stdout} = await run('git', [...call.config, ...args], {
          cwd,
          maxBuffer: 20 * 1024 * 1024,
          env: call.env,
          timeout: gitTimeoutMs(args),
        });

        return stdout;
      } catch (err) {
        const e = err as {
          stderr?: string;
          stdout?: string;
          code?: number | string;
          signal?: string;
        };

        // Some git failures print nothing, so say which command failed and how rather than repeating Node's own wording.
        const how = e.signal
          ? `was stopped by ${e.signal}`
          : `failed (exit ${e.code ?? 'unknown'})`;

        throw new Error(
          e.stderr?.trim() ||
            e.stdout?.trim() ||
            `git ${args.slice(0, 2).join(' ')} ${how} without saying why.`,
        );
      }
    });
  },
  exists: async abs => existsSync(abs),
  async realpath(abs) {
    try {
      return realpathSync(abs);
    } catch {
      return abs;
    }
  },
  async mkdir(abs) {
    mkdirSync(abs, {recursive: true});
  },
  readFile: async abs => readFileSync(abs, 'utf8'),
  async size(abs) {
    try {
      return statSync(abs).size;
    } catch {
      return undefined;
    }
  },
  tempPath: () => join(tmpdir(), `n8n-werk-${randomUUID()}`),
  async writeFile(abs, data) {
    mkdirSync(dirname(abs), {recursive: true});
    writeFileSync(abs, data);
  },
  async copyFile(from, to) {
    mkdirSync(dirname(to), {recursive: true});

    try {
      copyFileSync(from, to, constants.COPYFILE_EXCL);
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== 'EEXIST') throw err;
    }
  },
  async remove(abs) {
    rmSync(abs, {recursive: true, force: true});
  },
};

/*
 * The few git calls GitHost's string-in, string-out shape can't carry, all on this computer. With localGit they are
 * the only places n8n Werk starts git, so how it's run (environment, buffers, error wording) is decided here.
 */

/** git's stdout as bytes, for binary output such as bundles and binary diffs. Fails with git's stderr. */
export function localGitBuffer(
  cwd: string,
  args: readonly string[],
): Promise<Buffer> {
  return withGitSlot(
    () =>
      new Promise((resolve, reject) =>
        execFile(
          'git',
          [...localGitCall(cwd, args).config, ...args],
          {
            cwd,
            encoding: 'buffer',
            maxBuffer: 512 * 1024 * 1024,
            env: localGitCall(cwd, args).env,
          },
          (err, stdout, stderr) =>
            err
              ? reject(new Error(stderr.toString().trim() || err.message))
              : resolve(stdout),
        ),
      ),
  );
}

/** git with `input` on its stdin, e.g. `cat-file --batch`; resolves with its stdout as bytes once it exits cleanly. */
export function localGitWithInput(
  cwd: string,
  args: readonly string[],
  input: string,
): Promise<Buffer> {
  return withGitSlot(
    () =>
      new Promise((resolve, reject) => {
        const call = localGitCall(cwd, args);
        const child = spawn('git', [...call.config, ...args], {
          cwd,
          env: call.env,
        });

        const chunks: Buffer[] = [];

        child.stdout.on('data', (chunk: Buffer) => chunks.push(chunk));
        // Outside a repository git exits before reading its input; the exit code reports that, not the broken pipe.
        child.stdin.on('error', () => {});
        child.on('error', reject);
        child.on('close', code =>
          code === 0
            ? resolve(Buffer.concat(chunks))
            : reject(new Error(`git ${args[0]} exited with ${code}`)),
        );

        child.stdin.end(input);
      }),
  );
}

/**
 * git run for its exit code as well as its output, for commands where a non-zero exit is an answer (git grep's 1 is
 * "no match"). `code` is null when git couldn't be run or didn't finish in time.
 */
export function localGitProbe(
  cwd: string,
  args: readonly string[],
  timeoutMs: number,
): Promise<{code: number | null; stdout: string}> {
  return withGitSlot(
    () =>
      new Promise(done =>
        execFile(
          'git',
          ['-C', cwd, ...localGitCall(cwd, args).config, ...args],
          {timeout: timeoutMs, env: localGitCall(cwd, args).env},
          (error, stdout) => {
            if (!error) return done({code: 0, stdout});
            const code = typeof error.code === 'number' ? error.code : null;

            done({code: error.killed ? null : code, stdout});
          },
        ),
      ),
  );
}

export async function tryGit(
  host: GitHost,
  cwd: string,
  args: readonly string[],
): Promise<string | null> {
  try {
    return await host.git(cwd, args);
  } catch {
    return null;
  }
}
