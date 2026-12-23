import {execFile, spawn} from 'node:child_process';
import {existsSync, realpathSync, statSync} from 'node:fs';
import {mkdir, readdir, readFile, stat, writeFile} from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

import {
  type BubblewrapFolders,
  LINUX_HELP,
  spawnBubblewrap,
} from './bubblewrap.ts';
import {CappedBuffer} from './capped-buffer.ts';
import {commandEnv} from './env.ts';
import {
  type NetworkMode,
  SEATBELT_BIN,
  seatbeltArgs,
  seatbeltAvailable,
} from './seatbelt.ts';
import type {
  DirEntry,
  ExecOptions,
  ExecResult,
  FileStat,
  LocalSandboxOptions,
  Location,
  Mount,
  Platform,
  RunOptions,
  RunResult,
  Sandbox,
} from './types.ts';

const DEFAULT_TIMEOUT_MS = 120_000;
const DEFAULT_MAX_OUTPUT = 64 * 1024;

export class LocalSandbox implements Sandbox {
  /** Read live on every call, so `retarget` moves everything that uses the sandbox at once. */
  mounts: readonly Mount[];
  readonly description: string;
  readonly platform: Platform;
  private readonly backend: 'seatbelt' | 'bubblewrap' | 'none';
  readonly canEscalate: boolean;
  readonly longRunning = true;
  private readonly network: NetworkMode;
  private readonly maxOutputBytes: number;
  /** Folders outside the mounts the user allowed, absolute and symlink-resolved. */
  private readonly allowed = new Set<string>();
  /** Extra folders mounted read-only inside the Linux sandbox. */
  private readonly readOnly: readonly string[];
  /** See `LocalSandboxOptions.readOnlyMounts`. */
  private readonly readOnlyMounts: boolean;
  /** Host-created outputs for this sandbox only, never the shared temp directory. */
  readonly toolOutputFiles?: Set<string>;
  readonly hidden: readonly string[];
  /** Folders a retarget moved away from, each with the folder that took its place. */
  private moved: {from: string; to: string}[] = [];

  constructor(opts: LocalSandboxOptions) {
    const mounts =
      opts.mounts ??
      (opts.root
        ? [{name: path.basename(path.resolve(opts.root)), path: opts.root}]
        : []);

    this.mounts = checkMounts(mounts);

    const net = opts.allowNetwork ?? 'off';
    this.network = typeof net === 'boolean' ? (net ? 'full' : 'off') : net;
    this.maxOutputBytes = opts.maxOutputBytes ?? DEFAULT_MAX_OUTPUT;

    const isolation = opts.isolation ?? 'auto';

    if (isolation === 'seatbelt' && !seatbeltAvailable()) {
      throw new Error(
        'Seatbelt isolation requested but sandbox-exec is not available',
      );
    }

    if (isolation === 'none') this.backend = 'none';
    else if (isolation === 'bubblewrap') this.backend = 'bubblewrap';
    else this.backend = seatbeltAvailable() ? 'seatbelt' : 'none';
    this.readOnlyMounts = Boolean(opts.readOnlyMounts);
    // A read-only sandbox has no way out: an unsandboxed command could write anywhere.
    this.canEscalate = this.backend !== 'none' && !this.readOnlyMounts;
    this.readOnly = (opts.readOnly ?? []).map(resolveRealPath);
    // Both spellings: a legacy folder can be a symlink to the current one, and the real path is what Seatbelt checks.
    this.hidden = [
      ...new Set(
        (opts.hidden ?? []).flatMap(p => [path.resolve(p), resolveRealPath(p)]),
      ),
    ];

    this.platform = {
      os: process.platform,
      release: os.release(),
      shell:
        process.platform === 'win32'
          ? 'cmd.exe'
          : this.backend === 'bubblewrap'
            ? '/bin/bash'
            : (process.env.SHELL ?? '/bin/sh'),
    };

    if (this.backend === 'bubblewrap') {
      this.toolOutputFiles = opts.toolOutputFiles ?? new Set();
      const network = {
        full: 'allowed',
        git: 'blocked (Git-only filtering unavailable)',
        off: 'blocked',
      }[this.network];

      this.description = `Linux Bubblewrap required: ${this.readOnlyMounts ? 'workspace read-only' : 'workspace and approved folders writable'}, private home and temp dirs, network ${network}`;
    } else if (this.backend === 'seatbelt') {
      this.description = `macOS seatbelt: ${this.readOnlyMounts ? 'workspace read-only, writes limited to temp dirs' : 'writes limited to workspace and temp dirs'}, network ${{off: 'blocked', git: 'limited to SSH, HTTP(S) and git ports', full: 'allowed'}[this.network]}`;
    } else {
      this.description = this.readOnlyMounts
        ? 'read-only: files can be read, but nothing written and no commands run (no OS isolation to keep them read-only)'
        : "no OS isolation: commands run with your user's full permissions";
    }
  }

  /**
   * Points the sandbox at other folders, e.g. a worktree of the same repository, without rebuilding it. Everything
   * checked first: a bad list changes nothing. Commands already running keep the folder they started in.
   */
  retarget(mounts: readonly Mount[], opts: {unrelated?: boolean} = {}): void {
    const next = checkMounts(mounts);
    // Paths the agent already holds into the old folders would otherwise count as "outside the workspace", and an
    // approval would let them write the checkout the thread just left. They're refused, naming the new path. Another
    // project's folders aren't copies of these, whatever their names.
    const moved = (opts.unrelated ? [] : this.mounts)
      .map(m => ({from: m.path, to: next.find(n => n.name === m.name)?.path}))
      .filter(
        (m): m is {from: string; to: string} => !!m.to && m.to !== m.from,
      );

    this.moved = [
      ...this.moved.filter(m => !next.some(n => n.path === m.from)),
      ...moved,
    ];

    this.mounts = next;
  }

  resolve(workspacePath: string): string {
    if (this.mounts.length > 1 && isRootPath(workspacePath)) {
      throw new Error(
        `The workspace root only holds folders. Start the path with one of: ${this.folderList()}`,
      );
    }

    return this.locateOne(workspacePath).abs;
  }

  locate(workspacePath: string): Location[] {
    if (this.mounts.length > 1 && isRootPath(workspacePath)) {
      // Each folder gets the check a path into it would: a folder that is, or sits inside, a hidden path is left out.
      const open = this.mounts.filter(
        m => !this.isHidden(resolveRealPath(m.path)),
      );

      if (!open.length) throw secretsError(workspacePath);

      return open.map(mount => ({mount, abs: mount.path}));
    }

    return [this.locateOne(workspacePath)];
  }

  async readFile(workspacePath: string): Promise<string> {
    return readFile(this.resolve(workspacePath), 'utf8');
  }

  async readBytes(workspacePath: string): Promise<Uint8Array> {
    return readFile(this.resolve(workspacePath));
  }

  async writeFile(workspacePath: string, data: string): Promise<void> {
    if (this.readOnlyMounts)
      throw new Error(
        `This sandbox is read-only: ${workspacePath} was not written.`,
      );
    const abs = this.resolve(workspacePath);
    await mkdir(path.dirname(abs), {recursive: true});
    await writeFile(abs, data, 'utf8');
  }

  run(
    file: string,
    args: readonly string[],
    opts: RunOptions,
  ): Promise<RunResult> {
    const signal = opts.signal;
    if (signal?.aborted) return Promise.reject(abortError(signal));

    return new Promise((resolve, reject) => {
      // Abort is handled here rather than via execFile's `signal` option: when the binary is missing (ENOENT),
      // Node's abort path kills pid 0 and sends SIGTERM to this process's whole group, ending the turn.
      const child = execFile(
        file,
        [...args],
        {
          cwd: opts.cwd,
          timeout: opts.timeoutMs,
          maxBuffer: opts.maxBuffer ?? 16 * 1024 * 1024,
          encoding: 'utf8',
        },
        (err, stdout, stderr) => {
          signal?.removeEventListener('abort', onAbort);
          if (signal?.aborted)
            return reject(Object.assign(abortError(signal), {stderr}));
          if (!err) return resolve({exitCode: 0, stdout, stderr});
          const code = (err as {code?: unknown}).code;
          if (typeof code === 'number')
            return resolve({exitCode: code, stdout, stderr});
          reject(Object.assign(err, {stderr}));
        },
      );

      function onAbort() {
        if (child.pid !== undefined && child.exitCode === null) child.kill();
      }

      signal?.addEventListener('abort', onAbort, {once: true});
    });
  }

  async readDir(abs: string): Promise<DirEntry[]> {
    const entries = await readdir(abs, {withFileTypes: true});

    return entries.map(e => ({name: e.name, dir: e.isDirectory()}));
  }

  async stat(abs: string): Promise<FileStat | undefined> {
    return stat(abs).then(
      s => ({size: s.size, mtimeMs: s.mtimeMs}),
      () => undefined,
    );
  }

  readAbsolute(abs: string): Promise<string> {
    return readFile(abs, 'utf8');
  }

  outsideFolder(workspacePath: string): string | undefined {
    let target: {real: string; candidates: readonly Mount[]};

    try {
      target = this.target(workspacePath);
    } catch {
      // Paths that are wrong for other reasons fail with their own error when the tool runs.
      return undefined;
    }

    if (
      target.candidates.some(m => inside(m.path, target.real)) ||
      this.allowedMount(target.real)
    )
      return undefined;

    return folderFor(target.real);
  }

  allowFolder(dir: string): void {
    this.allowed.add(resolveRealPath(dir));
  }

  private isHidden(real: string): boolean {
    return this.hidden.some(h => hides(h, real));
  }

  private allowedMount(real: string): Mount | undefined {
    for (const dir of this.allowed)
      if (inside(dir, real)) return {name: dir, path: dir};

    return undefined;
  }

  private locateOne(workspacePath: string): Location {
    const {real, candidates} = this.target(workspacePath);
    const mount =
      candidates.find(m => inside(m.path, real)) ?? this.allowedMount(real);

    if (!mount)
      throw new Error(`Path is outside the workspace: ${workspacePath}`);

    return {mount, abs: real};
  }

  /** Where a workspace path points, symlinks resolved, and the mounts it may be in. */
  private target(workspacePath: string): {
    real: string;
    candidates: readonly Mount[];
  } {
    workspacePath = expandHome(workspacePath);
    let abs: string;
    let candidates: readonly Mount[];

    if (this.mounts.length === 1) {
      candidates = this.mounts;
      abs = path.resolve(this.mounts[0]!.path, workspacePath);
    } else if (path.isAbsolute(workspacePath)) {
      candidates = this.mounts;
      abs = path.resolve(workspacePath);
    } else {
      const norm = path.normalize(workspacePath);
      const cut = norm.indexOf(path.sep);
      const head = cut === -1 ? norm : norm.slice(0, cut);
      const mount = this.mounts.find(m => m.name === head);
      if (head === '..')
        throw new Error(`Path is outside the workspace: ${workspacePath}`);
      if (!mount)
        throw new Error(
          `Path must start with a workspace folder (${this.folderList()}): ${workspacePath}`,
        );
      candidates = [mount];
      abs = path.resolve(mount.path, cut === -1 ? '.' : norm.slice(cut + 1));
    }

    // Resolve symlinks on the deepest existing ancestor so links can't point outside the mount.
    let existing = abs;
    while (!existsSync(existing)) existing = path.dirname(existing);
    const real = path.join(
      realpathSync(existing),
      path.relative(existing, abs),
    );

    if (this.isHidden(real)) throw secretsError(workspacePath);

    const left = this.moved.find(
      m => inside(m.from, real) && !this.mounts.some(n => inside(n.path, real)),
    );

    if (left)
      throw new Error(
        `This thread moved out of ${left.from}. Use ${path.join(left.to, path.relative(left.from, real))} instead.`,
      );

    return {real, candidates};
  }

  private folderList(): string {
    return this.mounts.map(m => `${m.name}/`).join(', ');
  }

  async exec(command: string, opts: ExecOptions = {}): Promise<ExecResult> {
    if (opts.signal?.aborted) throw abortError(opts.signal);
    if (this.readOnlyMounts && this.backend === 'none')
      throw new Error(
        'Commands are unavailable here: this sandbox is read-only, and the OS sandbox that would keep commands from writing is turned off or missing on this computer. Files can still be read.',
      );

    // Read-only never runs outside isolation, whatever the caller asks.
    const sandboxed =
      this.backend !== 'none' && (this.readOnlyMounts || !opts.unsandboxed);

    const cwd =
      opts.cwd === undefined ? this.mounts[0]!.path : this.resolve(opts.cwd);

    const linux = sandboxed && this.backend === 'bubblewrap';
    const child = linux
      ? spawnBubblewrap(command, this.bubblewrapFolders(), cwd, this.network)
      : (() => {
          const [file, args] = this.buildCommand(
            command,
            sandboxed && this.backend === 'seatbelt',
          );

          return spawn(file, args, {
            cwd,
            env: commandEnv(process.env),
            stdio: ['ignore', 'pipe', 'pipe'],
            detached: process.platform !== 'win32',
          });
        })();

    const output = new CappedBuffer(this.maxOutputBytes);
    let timedOut = false;

    const kill = () => {
      if (child.exitCode !== null) return;

      if (process.platform !== 'win32' && child.pid) {
        try {
          process.kill(-child.pid, 'SIGKILL');

          return;
        } catch {}
      }

      child.kill('SIGKILL');
    };

    const limit = opts.timeoutMs ?? DEFAULT_TIMEOUT_MS;
    const timer =
      limit > 0
        ? setTimeout(() => {
            timedOut = true;
            kill();
          }, limit)
        : undefined;

    opts.signal?.addEventListener('abort', kill, {once: true});

    const onData = (buf: Buffer) => {
      const text = buf.toString('utf8');
      output.append(text);
      opts.onChunk?.(text);
    };

    child.stdout?.on('data', onData);
    child.stderr?.on('data', onData);

    return new Promise((resolve, reject) => {
      child.on('error', err => {
        clearTimeout(timer);
        reject(err);
      });

      child.on('close', (code, signal) => {
        clearTimeout(timer);
        opts.signal?.removeEventListener('abort', kill);
        const raw = output.toString();
        const text =
          linux && code !== 0 && raw.startsWith('bwrap:')
            ? LINUX_HELP + '\n' + raw
            : raw;

        resolve({
          exitCode: code,
          output: text,
          timedOut,
          truncated: output.truncated,
          ...(sandboxed &&
            !timedOut &&
            (isSandboxDenied(code, signal, text) ||
              (linux &&
                code !== 0 &&
                /Permission denied|EACCES|Network is unreachable/i.test(
                  text,
                ))) && {sandboxDenied: true}),
        });
      });
    });
  }

  /** What Bubblewrap binds: read-only, the mounts and approved folders join the folders that already are. */
  private bubblewrapFolders(): BubblewrapFolders {
    const mounts = this.mounts.map(m => m.path);
    const readOnlyFiles = [...(this.toolOutputFiles ?? [])];

    return this.readOnlyMounts
      ? {
          mounts: [],
          readOnly: [...this.readOnly, ...mounts, ...this.allowed],
          readOnlyFiles,
        }
      : {
          mounts,
          allowed: [...this.allowed],
          readOnly: this.readOnly,
          readOnlyFiles,
        };
  }

  private buildCommand(
    command: string,
    sandboxed: boolean,
  ): [string, string[]] {
    if (process.platform === 'win32') {
      return [process.env.ComSpec ?? 'cmd.exe', ['/d', '/s', '/c', command]];
    }

    const shell =
      process.env.SHELL && existsSync(process.env.SHELL)
        ? process.env.SHELL
        : '/bin/sh';

    if (!sandboxed) return [shell, ['-c', command]];

    return [
      SEATBELT_BIN,
      seatbeltArgs(
        shell,
        command,
        [...this.mounts, ...[...this.allowed].map(d => ({name: d, path: d}))],
        this.network,
        {readOnlyMounts: this.readOnlyMounts, hidden: this.hidden},
      ),
    ];
  }
}

/** How a write or nested-sandbox restriction refused by Seatbelt shows up in a command's output. */
const DENIED =
  /operation not permitted|\bEPERM\b|read-only file system|\bEROFS\b|sandbox-exec|sandbox_init|cannot apply sandbox|deny\(\d+\)|Bootstrap look up|kCGErrorFailure|mach_port|Seatbelt/i;

/** Signals commonly raised when Chromium/Electron or another nested sandbox crashes inside macOS Seatbelt. */
const NESTED_SANDBOX_SIGNALS = new Set<NodeJS.Signals>(['SIGTRAP', 'SIGABRT']);

export function isSandboxDenied(
  exitCode: number | null,
  signal: NodeJS.Signals | null,
  output: string,
): boolean {
  if (exitCode === 0) return false;
  if (DENIED.test(output)) return true;

  // Shell exits with 128 + signo (SIGTRAP=5 -> 133, SIGABRT=6 -> 134) when a child dies from that signal.
  return (
    (signal !== null && NESTED_SANDBOX_SIGNALS.has(signal)) ||
    exitCode === 133 ||
    exitCode === 134
  );
}

function resolveRealPath(p: string): string {
  const abs = path.resolve(p);
  let existing = abs;

  while (!existsSync(existing)) {
    const parent = path.dirname(existing);
    if (parent === existing) break;
    existing = parent;
  }

  try {
    return path.join(realpathSync(existing), path.relative(existing, abs));
  } catch {
    return abs;
  }
}

const inside = (dir: string, p: string) =>
  p === dir || p.startsWith(dir.endsWith(path.sep) ? dir : dir + path.sep);

const secretsError = (workspacePath: string) =>
  new Error(
    `This path holds n8n Werk's own secrets and can't be opened: ${workspacePath}`,
  );

/** Folders on macOS and Windows ignore case by default, so another spelling of a hidden path is still that path. */
const foldCase = process.platform === 'darwin' || process.platform === 'win32';

/** Whether `real` is a hidden path, inside one, or a sibling sharing its name up to `.` or `-` (as the Seatbelt rule). */
function hides(hidden: string, real: string): boolean {
  const [h, p] = foldCase
    ? [hidden.toLowerCase(), real.toLowerCase()]
    : [hidden, real];

  return (
    inside(h, p) ||
    (path.dirname(p) === path.dirname(h) &&
      (p.startsWith(h + '.') || p.startsWith(h + '-')))
  );
}

function expandHome(p: string): string {
  const home = os.homedir();
  if (p === '~') return home;

  return p.startsWith('~/') ? path.join(home, p.slice(2)) : p;
}

/** The folder to allow for a path outside the workspace: the git repository it's in, else the folder that holds it. */
function folderFor(real: string): string {
  let dir = real;
  while (!existsSync(dir)) dir = path.dirname(dir);

  try {
    if (!statSync(dir).isDirectory()) dir = path.dirname(dir);
  } catch {}

  const home = os.homedir();

  for (let d = dir; ; d = path.dirname(d)) {
    if (d === home || d === path.dirname(d)) break;
    if (existsSync(path.join(d, '.git'))) return d;
  }

  return dir;
}

/** Validated, symlink-resolved folders; throws on an empty list, a bad or repeated name, or a missing folder. */
function checkMounts(mounts: readonly Mount[]): Mount[] {
  if (mounts.length === 0)
    throw new Error('A sandbox needs at least one folder');
  const names = new Set<string>();

  return mounts.map(({name, path: dir}) => {
    if (!name || name === '.' || name === '..' || /[\\/]/.test(name))
      throw new Error(`Invalid folder name: "${name}"`);
    if (names.has(name)) throw new Error(`Duplicate folder name: "${name}"`);
    names.add(name);

    return {name, path: realpathSync(path.resolve(dir))};
  });
}

function isRootPath(p: string): boolean {
  const norm = path.normalize(p);

  return norm === '.' || norm === './' || norm === '';
}

function abortError(signal: AbortSignal): Error {
  return Object.assign(
    new Error('The operation was aborted', {cause: signal.reason}),
    {
      name: 'AbortError',
      code: 'ABORT_ERR',
    },
  );
}
