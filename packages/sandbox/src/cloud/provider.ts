import type {ScriptWorkerPort} from '@n8n-werk/protocol';

import type {DirEntry, FileStat} from '../types.ts';

/** What a command run in a cloud box gave back. */
export interface BoxExecResult {
  exitCode: number;
  stdout: string;
  stderr: string;
  /** The command was ended because it ran past `timeoutMs`. */
  timedOut?: boolean;
}

export interface BoxExecOptions {
  /** Absolute directory inside the box. */
  cwd?: string;
  env?: Record<string, string>;
  /** 0 means no time limit (used by background jobs). */
  timeoutMs?: number;
  /** Shell binary to run the command under (`sh` by default). */
  shell?: string;
  /** Streamed output chunks as the command prints them. */
  onChunk?: (chunk: string) => void;
  /** Ends the running command early when aborted. */
  signal?: AbortSignal;
  /** Maximum bytes of stdout kept in the returned result (streaming defaults to 256 KiB tail). */
  maxOutputBytes?: number;
}

/** The connection broke with a command under way. No status, so `CloudSandbox` doesn't run it again. */
export function connectionLost(): SandboxError {
  return new SandboxError(
    'The connection to the sandbox was lost; the command may not have finished.',
  );
}

/** An interactive shell to open on a box, at its terminal's size. */
export interface BoxPtyOptions {
  /** Absolute directory inside the box the shell starts in. */
  cwd: string;
  cols: number;
  rows: number;
  /** The whole environment beyond the box's own login defaults; nothing of the host's is passed on unasked. */
  env?: Record<string, string>;
  onData(data: string): void;
  /** Once, when the shell ends by itself or its connection is lost for good. */
  onExit(exitCode: number): void;
}

/** A shell running on a box. Its calls don't throw: a shell that's gone ignores them. */
export interface BoxPty {
  write(data: string): void;
  resize(cols: number, rows: number): void;
  /** Ends the shell; `onExit` isn't called for it. */
  kill(): void;
}

/**
 * A structured step reported while a cloud sandbox is being created, woken, cloned, or prepared.
 * Provider-agnostic so any `CloudProvider` (Daytona, Modal, E2B, managed, …) drives the same progress UI.
 */
export type CloudProgressStage =
  | 'waking'
  | 'creating'
  | 'connecting'
  | 'configuring'
  | 'cloning'
  | 'worktrees'
  | 'secrets';

export interface CloudProgress {
  /** Which phase of sandbox startup is currently running. */
  stage: CloudProgressStage;
  /** Short, user-facing description of the current activity (e.g. "Waking cloud sandbox…"). */
  message: string;
  /** Optional secondary detail (e.g. current repo name, retry/poll status). */
  detail?: string;
  /** 1-based step index when the total number of steps is known. */
  step?: number;
  /** Total steps in the current startup sequence when known. */
  totalSteps?: number;
}

/** Optional progress callback passed into provider lifecycle methods (`create`, `start`). */
export interface BoxLifecycleOptions {
  onProgress?: (progress: CloudProgress) => void;
}

/**
 * A company that rents out Linux boxes to run a thread in (Daytona first). `CloudSandbox` builds the agent's sandbox and
 * git on these few calls, so another provider only implements this. Paths are absolute paths inside the box.
 */
export interface CloudProvider {
  /** Shown nowhere user-facing; for logs. */
  readonly name: string;
  /** `exec` supports `timeoutMs: 0`, streaming `onChunk`, and `signal` cancellation for background jobs. */
  readonly longRunning?: boolean;
  /** Makes a running, reachable box and returns its id. */
  create(
    opts: {
      labels: Record<string, string>;
      size?: 'small' | 'medium' | 'large';
    } & BoxLifecycleOptions,
  ): Promise<string>;
  /** Starts the box if it was stopped and waits until it is reachable. Rejects when it no longer exists. */
  start(id: string, opts?: BoxLifecycleOptions): Promise<void>;
  stop(id: string): Promise<void>;
  /** Deletes the box; nothing when it's already gone. */
  delete(id: string): Promise<void>;
  /** The folder in every box that workspaces go under. */
  readonly workdir: string;
  /**
   * The provider to use for one workspace, where boxes share a disk and so need a `workdir` each. Absent, every box has
   * a disk of its own.
   */
  forWorkspace?(workspaceId: string): CloudProvider;
  /**
   * Whether an error from a provider call means the box is stopped, asleep, unreachable or mid-start
   * and should be woken/restarted and retried by `CloudSandbox`.
   * Each provider can classify its own error codes/messages; `CloudSandbox` also checks generic network/5xx errors.
   */
  isBoxStoppedError?(err: unknown): boolean;
  /** Runs a shell command (`sh -c`), ending it after `timeoutMs`. A non-zero exit is a result, not an error. */
  exec(
    id: string,
    command: string,
    opts?: BoxExecOptions,
  ): Promise<BoxExecResult>;
  /** Rejects with an error whose `code` is "ENOENT" when nothing is there. */
  readFile(id: string, abs: string): Promise<string>;
  /** Like `readFile`, but the bytes as they are. */
  readBytes(id: string, abs: string): Promise<Uint8Array>;
  /** Makes missing parent folders. */
  writeFile(id: string, abs: string, data: string): Promise<void>;
  list(id: string, abs: string): Promise<DirEntry[]>;
  stat(id: string, abs: string): Promise<FileStat | undefined>;
  /** A URL that reaches `port` on the box, for previews; absent when the provider can't forward ports. */
  previewUrl?(id: string, port: number): Promise<string>;
  /** Opens a shell on a running box, for a terminal; absent when the provider has none. */
  openPty?(id: string, opts: BoxPtyOptions): Promise<BoxPty>;
  /**
   * Starts the worker for a `run_script` program on the provider's side, for a provider whose host may run none of an
   * agent's code itself (a server's sandbox box). Absent, such programs run in a thread of the host.
   */
  scriptWorker?(opts: {maxOldGenerationSizeMb?: number}): ScriptWorkerPort;
}

/** Quotes a value for a POSIX shell. */
export function shq(value: string): string {
  return `'${value.replace(/'/g, `'\\''`)}'`;
}

/**
 * A failure of the sandbox itself (its provider refused a key, a box wouldn't start), not of the agent's work in it.
 * `source` lets a turn that fails on one say so, so clients don't blame the model's key. `status` is the provider's
 * HTTP status, when it answered.
 */
export class SandboxError extends Error {
  readonly source = 'sandbox';

  constructor(
    message: string,
    readonly status?: number,
  ) {
    super(message);
    this.name = 'SandboxError';
  }

  /** The provider refused the saved key. */
  get unauthorized(): boolean {
    return this.status === 401 || this.status === 403;
  }
}

export function notFound(abs: string): Error {
  return Object.assign(new Error(`No such file: ${abs}`), {code: 'ENOENT'});
}
