import {randomUUID} from 'node:crypto';

import {API_ROUTES} from '@n8n-werk/protocol/constants';

import type {DirEntry, FileStat} from '../types.ts';
import {isDaytonaBoxStoppedError} from './daytona.ts';
import {
  type BoxExecOptions,
  type BoxExecResult,
  type BoxPty,
  type BoxPtyOptions,
  type CloudProvider,
  connectionLost,
  notFound,
  SandboxError,
} from './provider.ts';

/** Authenticated JSON RPC endpoint on the cloud account server that proxies managed cloud sandboxes. */
export const CLOUD_PROVIDER_RPC_PATH = API_ROUTES.cloudProvider;

/** NDJSON streaming exec endpoint supporting live `onChunk` output and `AbortSignal` cancellation. */
export const CLOUD_PROVIDER_EXEC_STREAM_PATH =
  API_ROUTES.cloudProviderExecStream;

/** NDJSON streaming PTY endpoints for interactive remote terminals. */
export const CLOUD_PROVIDER_PTY_OPEN_PATH = API_ROUTES.cloudProviderPtyOpen;
export const CLOUD_PROVIDER_PTY_WRITE_PATH = API_ROUTES.cloudProviderPtyWrite;
export const CLOUD_PROVIDER_PTY_RESIZE_PATH = API_ROUTES.cloudProviderPtyResize;
export const CLOUD_PROVIDER_PTY_KILL_PATH = API_ROUTES.cloudProviderPtyKill;

/** Default workspace root inside server-managed Daytona boxes. */
const DEFAULT_WORKDIR = '/home/daytona/workspace';

export interface RemoteCloudProviderOptions {
  /** Base URL of the cloud account server (e.g. `https://loop.example.com`). */
  serverUrl: string;
  /** Bearer session token for the signed-in account. */
  token: string;
  /** Override workspace root when the server uses a non-Daytona provider (e.g. local boxes in dev). */
  workdir?: string;
  /** Custom `fetch` implementation for tests. */
  fetch?: typeof globalThis.fetch;
  /** Called if the server rejects the session token with HTTP 401. */
  onUnauthorized?: () => void;
}

interface CloudProviderRpcOk {
  ok: true;
  value: unknown;
}

export interface CloudProviderRpcErr {
  ok: false;
  error: string;
  code?: string;
  sandboxError?: boolean;
  status?: number;
}

type CloudProviderRpcResponse = CloudProviderRpcOk | CloudProviderRpcErr;

export type ExecStreamFrame =
  | {type: 'chunk'; data: string}
  | {type: 'ping'}
  | {type: 'result'; value: BoxExecResult}
  | ({type: 'error'} & CloudProviderRpcErr);

export type PtyStreamFrame =
  | {type: 'opened'; ptyId: string}
  | {type: 'data'; data: string}
  | {type: 'ping'}
  | {type: 'exit'; exitCode: number}
  | ({type: 'error'} & CloudProviderRpcErr);

export function serializeCloudProviderError(err: unknown): CloudProviderRpcErr {
  if (err instanceof SandboxError) {
    return {
      ok: false,
      error: err.message,
      sandboxError: true,
      ...(err.status !== undefined && {status: err.status}),
    };
  }

  const code =
    typeof err === 'object' && err !== null && 'code' in err
      ? String((err as {code?: unknown}).code)
      : undefined;

  return {
    ok: false,
    error: err instanceof Error ? err.message : String(err),
    ...(code && {code}),
  };
}

function deserializeCloudProviderError(body: CloudProviderRpcErr): Error {
  if (body.sandboxError) return new SandboxError(body.error, body.status);
  if (body.code === 'ENOENT') return notFound(body.error);
  const err = new Error(body.error) as Error & {code?: string};
  if (body.code) err.code = body.code;

  return err;
}

/** Default maximum concurrent interactive PTY sessions per account. */
const DEFAULT_MAX_PTYS_PER_ACCOUNT = 16;

/**
 * Server-side registry of live remote PTY sessions opened via `/api/cloud-provider/pty/open`.
 * Scoped by `accountId` so one account can never write to or kill another account's terminal,
 * and bounded per account to prevent unbounded process/socket leaks.
 */
export class RemotePtyRegistry {
  private readonly sessions = new Map<
    string,
    {accountId: string; pty: BoxPty}
  >();

  constructor(private readonly maxPerAccount = DEFAULT_MAX_PTYS_PER_ACCOUNT) {}

  get size(): number {
    return this.sessions.size;
  }

  countForAccount(accountId: string): number {
    let count = 0;

    for (const entry of this.sessions.values()) {
      if (entry.accountId === accountId) count++;
    }

    return count;
  }

  async open(
    accountId: string,
    provider: CloudProvider,
    boxId: string,
    opts: BoxPtyOptions,
  ): Promise<{ptyId: string; pty: BoxPty}> {
    if (!provider.openPty) {
      throw new SandboxError(
        'Interactive terminals are not supported by this cloud provider.',
        501,
      );
    }

    if (this.countForAccount(accountId) >= this.maxPerAccount) {
      throw new SandboxError(
        `Too many open cloud terminals (limit ${this.maxPerAccount}). Close an existing terminal first.`,
        429,
      );
    }

    const ptyId = randomUUID();
    const pty = await provider.openPty(boxId, {
      ...opts,
      onExit: exitCode => {
        this.sessions.delete(ptyId);
        opts.onExit(exitCode);
      },
    });

    this.sessions.set(ptyId, {accountId, pty});

    return {ptyId, pty};
  }

  write(accountId: string, ptyId: string, data: string): boolean {
    const entry = this.sessions.get(ptyId);
    if (!entry || entry.accountId !== accountId) return false;
    entry.pty.write(data);

    return true;
  }

  resize(
    accountId: string,
    ptyId: string,
    cols: number,
    rows: number,
  ): boolean {
    const entry = this.sessions.get(ptyId);
    if (!entry || entry.accountId !== accountId) return false;
    entry.pty.resize(cols, rows);

    return true;
  }

  kill(accountId: string, ptyId: string): boolean {
    const entry = this.sessions.get(ptyId);
    if (!entry || entry.accountId !== accountId) return false;
    this.sessions.delete(ptyId);
    entry.pty.kill();

    return true;
  }

  closeAccount(accountId: string): void {
    for (const [ptyId, entry] of this.sessions) {
      if (entry.accountId === accountId) {
        this.sessions.delete(ptyId);
        entry.pty.kill();
      }
    }
  }

  closeAll(): void {
    for (const [ptyId, entry] of this.sessions) {
      this.sessions.delete(ptyId);
      entry.pty.kill();
    }
  }
}

/**
 * Server-side dispatcher for `POST /api/cloud-provider` RPC calls from a signed-in desktop host.
 */
export async function dispatchCloudProviderRpc(
  provider: CloudProvider,
  op: string,
  args: unknown[],
): Promise<unknown> {
  switch (op) {
    case 'create': {
      const opts = (args[0] ?? {}) as {
        labels: Record<string, string>;
        size?: 'small' | 'medium' | 'large';
      };

      return provider.create(opts);
    }

    case 'start':
      await provider.start(args[0] as string);

      return null;
    case 'stop':
      await provider.stop(args[0] as string);

      return null;
    case 'delete':
      await provider.delete(args[0] as string);

      return null;

    case 'exec': {
      const [id, command, opts] = args as [
        string,
        string,
        Pick<
          BoxExecOptions,
          'cwd' | 'env' | 'timeoutMs' | 'shell' | 'maxOutputBytes'
        >?,
      ];

      // No options arrive as JSON's `null`, which providers' own default doesn't cover.
      return provider.exec(id, command, opts ?? {});
    }

    case 'readFile':
      return provider.readFile(args[0] as string, args[1] as string);

    case 'readBytes': {
      const bytes = await provider.readBytes(
        args[0] as string,
        args[1] as string,
      );

      return Buffer.from(bytes).toString('base64');
    }

    case 'writeFile':
      await provider.writeFile(
        args[0] as string,
        args[1] as string,
        args[2] as string,
      );

      return null;
    case 'list':
      return provider.list(args[0] as string, args[1] as string);
    case 'stat':
      return (
        (await provider.stat(args[0] as string, args[1] as string)) ?? null
      );

    case 'previewUrl': {
      if (!provider.previewUrl) {
        throw new SandboxError(
          'Cloud previews are not supported on this server.',
        );
      }

      return provider.previewUrl(args[0] as string, args[1] as number);
    }

    default:
      throw new Error(`Unknown cloud provider op: ${op}`);
  }
}

const frameTooLong = () =>
  new SandboxError('The sandbox sent more than can be kept.');

/** Reads newline-delimited JSON frames from a Fetch Response body. A frame longer than `maxFrameChars` ends it. */
export async function readNdjsonStream<T>(
  body: ReadableStream<Uint8Array>,
  onFrame: (frame: T) => void,
  maxFrameChars = Infinity,
): Promise<void> {
  const reader = body.getReader();
  const decoder = new TextDecoder();
  let buf = '';

  try {
    while (true) {
      // A reset connection reads as a stopped box, which would run the command again.
      const {done, value} = await reader.read().catch(() => {
        throw connectionLost();
      });

      if (value) {
        // What's already here has no newline, so a long frame isn't searched again with each piece of it.
        const searched = buf.length;
        buf += decoder.decode(value, {stream: !done});
        let nl = buf.indexOf('\n', searched);

        while (nl !== -1) {
          // A frame can arrive whole, newline and all, in one piece: it's measured before it's read too.
          if (nl > maxFrameChars) throw frameTooLong();
          const line = buf.slice(0, nl).trim();
          buf = buf.slice(nl + 1);

          if (line) {
            onFrame(JSON.parse(line) as T);
          }

          nl = buf.indexOf('\n');
        }

        if (buf.length > maxFrameChars) throw frameTooLong();
      }

      if (done) {
        const tail = (buf + decoder.decode()).trim();

        if (tail) {
          let frame: T;

          // A last line with no newline may have been cut off with the connection.
          try {
            frame = JSON.parse(tail) as T;
          } catch {
            throw connectionLost();
          }

          onFrame(frame);
        }

        break;
      }
    }
  } finally {
    reader.releaseLock();
  }
}

/**
 * A `CloudProvider` that delegates sandbox lifecycle, file I/O, streaming exec, and interactive PTYs
 * to the signed-in account server's managed provider, keeping server-side credentials off the desktop.
 */
export function remoteCloudProvider(
  options: RemoteCloudProviderOptions,
): CloudProvider {
  const baseUrl = options.serverUrl.replace(/\/+$/, '');
  const endpoint = `${baseUrl}${CLOUD_PROVIDER_RPC_PATH}`;
  const execStreamEndpoint = `${baseUrl}${CLOUD_PROVIDER_EXEC_STREAM_PATH}`;
  const ptyOpenEndpoint = `${baseUrl}${CLOUD_PROVIDER_PTY_OPEN_PATH}`;
  const ptyWriteEndpoint = `${baseUrl}${CLOUD_PROVIDER_PTY_WRITE_PATH}`;
  const ptyResizeEndpoint = `${baseUrl}${CLOUD_PROVIDER_PTY_RESIZE_PATH}`;
  const ptyKillEndpoint = `${baseUrl}${CLOUD_PROVIDER_PTY_KILL_PATH}`;
  const fetchFn = options.fetch ?? globalThis.fetch;

  const authHeaders = {
    'Content-Type': 'application/json',
    Authorization: `Bearer ${options.token}`,
  };

  async function rpc<T>(
    op: string,
    args: unknown[],
    signal?: AbortSignal,
  ): Promise<T> {
    const res = await fetchFn(endpoint, {
      method: 'POST',
      headers: authHeaders,
      body: JSON.stringify({op, args}),
      ...(signal && {signal}),
    });

    if (res.status === 401) {
      options.onUnauthorized?.();
      throw new SandboxError(
        'Your cloud session expired. Sign in again in Settings → Cloud.',
        401,
      );
    }

    if (!res.ok) {
      const detail = await res.text().catch(() => '');
      throw new SandboxError(
        detail || `Cloud sandbox request failed (${res.status}).`,
        res.status,
      );
    }

    const body = (await res.json()) as CloudProviderRpcResponse;

    if (!body.ok) {
      throw deserializeCloudProviderError(body);
    }

    return body.value as T;
  }

  return {
    name: 'remote',
    longRunning: true,
    workdir: options.workdir ?? DEFAULT_WORKDIR,
    isBoxStoppedError: isDaytonaBoxStoppedError,

    async create(opts) {
      opts.onProgress?.({
        stage: 'creating',
        message: 'Creating cloud sandbox…',
      });

      return rpc<string>('create', [
        {labels: opts.labels, ...(opts.size && {size: opts.size})},
      ]);
    },

    async start(id, opts) {
      opts?.onProgress?.({
        stage: 'waking',
        message: 'Waking cloud sandbox…',
      });

      await rpc<null>('start', [id]);
    },

    async stop(id) {
      await rpc<null>('stop', [id]);
    },

    async delete(id) {
      await rpc<null>('delete', [id]);
    },

    async exec(id, command, opts) {
      const serializable = opts
        ? {
            ...(opts.cwd !== undefined && {cwd: opts.cwd}),
            ...(opts.env !== undefined && {env: opts.env}),
            ...(opts.timeoutMs !== undefined && {timeoutMs: opts.timeoutMs}),
            ...(opts.shell !== undefined && {shell: opts.shell}),
            ...(opts.maxOutputBytes !== undefined && {
              maxOutputBytes: opts.maxOutputBytes,
            }),
          }
        : undefined;

      const wantsStream = Boolean(
        opts?.onChunk || opts?.signal || opts?.timeoutMs === 0,
      );

      if (wantsStream) {
        let streamedStdout = '';

        try {
          const res = await fetchFn(execStreamEndpoint, {
            method: 'POST',
            headers: authHeaders,
            body: JSON.stringify({id, command, opts: serializable}),
            ...(opts?.signal && {signal: opts.signal}),
          });

          if (res.status === 401) {
            options.onUnauthorized?.();
            throw new SandboxError(
              'Your cloud session expired. Sign in again in Settings → Cloud.',
              401,
            );
          }

          // Fall back to buffered RPC only when talking to an older server without /exec-stream.
          if (res.status !== 404) {
            if (!res.ok) {
              const detail = await res.text().catch(() => '');
              throw new SandboxError(
                detail || `Cloud sandbox exec failed (${res.status}).`,
                res.status,
              );
            }

            if (!res.body) {
              throw new SandboxError(
                'Cloud sandbox exec stream returned an empty body.',
                502,
              );
            }

            let finalResult: BoxExecResult | undefined;
            let streamErr: Error | undefined;

            await readNdjsonStream<ExecStreamFrame>(res.body, frame => {
              if (frame.type === 'chunk') {
                streamedStdout += frame.data;
                opts?.onChunk?.(frame.data);
              } else if (frame.type === 'ping') {
                // Keepalive heartbeat from server; no action needed.
              } else if (frame.type === 'result') {
                finalResult = frame.value;
              } else if (frame.type === 'error') {
                streamErr = deserializeCloudProviderError(frame);
              }
            }).catch(err => {
              // Once the result is in, nothing after it matters.
              if (!finalResult) throw err;
            });

            if (streamErr) throw streamErr;

            // The command may have run, so this isn't an error to try again.
            if (!finalResult) throw connectionLost();

            return finalResult;
          }
        } catch (err) {
          if (opts?.signal?.aborted) {
            return {exitCode: 137, stdout: streamedStdout, stderr: ''};
          }

          throw err;
        }
      }

      const result = await rpc<BoxExecResult>(
        'exec',
        [id, command, serializable],
        opts?.signal,
      );

      if (opts?.onChunk && result.stdout) opts.onChunk(result.stdout);

      return result;
    },

    readFile(id, abs) {
      return rpc<string>('readFile', [id, abs]);
    },

    async readBytes(id, abs) {
      const b64 = await rpc<string>('readBytes', [id, abs]);

      return new Uint8Array(Buffer.from(b64, 'base64'));
    },

    async writeFile(id, abs, data) {
      await rpc<null>('writeFile', [id, abs, data]);
    },

    list(id, abs) {
      return rpc<DirEntry[]>('list', [id, abs]);
    },

    async stat(id, abs) {
      const res = await rpc<FileStat | null>('stat', [id, abs]);

      return res ?? undefined;
    },

    previewUrl(id, port) {
      return rpc<string>('previewUrl', [id, port]);
    },

    async openPty(id: string, opts: BoxPtyOptions): Promise<BoxPty> {
      const ac = new AbortController();
      const res = await fetchFn(ptyOpenEndpoint, {
        method: 'POST',
        headers: authHeaders,
        body: JSON.stringify({
          id,
          cwd: opts.cwd,
          cols: opts.cols,
          rows: opts.rows,
          ...(opts.env && {env: opts.env}),
        }),
        signal: ac.signal,
      });

      if (res.status === 401) {
        options.onUnauthorized?.();
        throw new SandboxError(
          'Your cloud session expired. Sign in again in Settings → Cloud.',
          401,
        );
      }

      if (!res.ok) {
        const detail = await res.text().catch(() => '');
        throw new SandboxError(
          detail || `Could not open cloud terminal (${res.status}).`,
          res.status,
        );
      }

      if (!res.body) {
        throw new SandboxError(
          'Cloud terminal stream returned an empty body.',
          502,
        );
      }

      let ptyId: string | undefined;
      let killed = false;
      let exited = false;
      let receivedExitFrame = false;
      let pendingOps: Array<() => Promise<void>> = [];
      let chain = Promise.resolve();
      let writeBuffer = '';
      let writeFlushScheduled = false;

      const fireExit = (code: number) => {
        if (killed || exited) return;
        exited = true;
        opts.onExit(code);
      };

      const checkControlResponse = (r: Response) => {
        if (r.status === 401) {
          options.onUnauthorized?.();
          fireExit(1);
        } else if (r.status === 404 || r.status === 410) {
          fireExit(1);
        }
      };

      const enqueue = (fn: () => Promise<void>) => {
        if (killed || exited) return;

        if (!ptyId) {
          pendingOps.push(fn);

          return;
        }

        chain = chain.then(fn).catch(() => {});
      };

      const scheduleWriteFlush = () => {
        if (writeFlushScheduled || killed || exited) return;
        writeFlushScheduled = true;

        enqueue(async () => {
          writeFlushScheduled = false;
          if (killed || exited || !ptyId || !writeBuffer) return;
          const payload = writeBuffer;
          writeBuffer = '';

          const r = await fetchFn(ptyWriteEndpoint, {
            method: 'POST',
            headers: authHeaders,
            body: JSON.stringify({ptyId, data: payload}),
          });

          checkControlResponse(r);

          if (writeBuffer && !killed && !exited) {
            scheduleWriteFlush();
          }
        });
      };

      let resolveOpened!: () => void;
      let rejectOpened!: (err: Error) => void;
      const openedPromise = new Promise<void>((resolve, reject) => {
        resolveOpened = resolve;
        rejectOpened = reject;
      });

      void readNdjsonStream<PtyStreamFrame>(res.body, frame => {
        if (frame.type === 'opened') {
          ptyId = frame.ptyId;
          resolveOpened();

          const queued = pendingOps;
          pendingOps = [];

          for (const op of queued) {
            chain = chain.then(op).catch(() => {});
          }
        } else if (frame.type === 'data') {
          if (!killed && !exited) opts.onData(frame.data);
        } else if (frame.type === 'ping') {
          // Keepalive heartbeat from server.
        } else if (frame.type === 'exit') {
          receivedExitFrame = true;
          fireExit(frame.exitCode);
        } else if (frame.type === 'error') {
          const err = deserializeCloudProviderError(frame);

          if (!ptyId) {
            rejectOpened(err);
          } else {
            fireExit(1);
          }
        }
      })
        .then(() => {
          if (!ptyId) {
            rejectOpened(
              new SandboxError('Cloud terminal closed before opening.', 502),
            );
          } else if (!receivedExitFrame) {
            // Stream closed unexpectedly (e.g. LB/Cloud Run idle drop or server restart) without an exit frame.
            fireExit(1);
          }
        })
        .catch(err => {
          if (!ptyId) {
            rejectOpened(
              err instanceof Error ? err : new SandboxError(String(err)),
            );
          } else {
            fireExit(1);
          }
        });

      await openedPromise;

      return {
        write(data: string) {
          if (killed || exited || !data) return;
          writeBuffer += data;
          scheduleWriteFlush();
        },
        resize(cols: number, rows: number) {
          enqueue(async () => {
            if (killed || exited || !ptyId) return;
            const r = await fetchFn(ptyResizeEndpoint, {
              method: 'POST',
              headers: authHeaders,
              body: JSON.stringify({ptyId, cols, rows}),
            });

            checkControlResponse(r);
          });
        },
        kill() {
          if (killed) return;
          killed = true;
          pendingOps = [];
          writeBuffer = '';
          const idToKill = ptyId;
          ac.abort();

          if (idToKill) {
            void fetchFn(ptyKillEndpoint, {
              method: 'POST',
              headers: authHeaders,
              body: JSON.stringify({ptyId: idToKill}),
            }).catch(() => {});
          }
        },
      };
    },
  };
}
