import type {IncomingMessage, ServerResponse} from 'node:http';

import {
  type BoxExecOptions,
  type BoxExecResult,
  type BoxPtyOptions,
  CLOUD_PROVIDER_EXEC_STREAM_PATH,
  CLOUD_PROVIDER_PTY_KILL_PATH,
  CLOUD_PROVIDER_PTY_OPEN_PATH,
  CLOUD_PROVIDER_PTY_RESIZE_PATH,
  CLOUD_PROVIDER_PTY_WRITE_PATH,
  CLOUD_PROVIDER_RPC_PATH,
  serializeCloudProviderError,
} from '@n8n-werk/sandbox';

import {HttpError, readJson, send} from './respond';

/** A caller that has shown who it is: its provider and its terminals. */
export interface ProviderCaller {
  rpc(op: string, args: unknown[]): Promise<unknown>;
  exec(
    id: string,
    command: string,
    opts: BoxExecOptions,
  ): Promise<BoxExecResult>;
  openPty(id: string, opts: BoxPtyOptions): Promise<{ptyId: string}>;
  writePty(ptyId: string, data: string): boolean;
  resizePty(ptyId: string, cols: number, rows: number): boolean;
  killPty(ptyId: string): boolean;
  /** Asked while a stream stays open: false ends it. */
  stillAllowed(): Promise<boolean>;
}

type Route = (
  req: IncomingMessage,
  res: ServerResponse,
  caller: ProviderCaller,
) => Promise<void>;

/** How often an open stream says it's alive, and checks that its caller still may use it. */
const PING_MS = 20_000;

const NDJSON = {
  'content-type': 'application/x-ndjson',
  'cache-control': 'no-cache, no-transform',
  'x-accel-buffering': 'no',
};

const ROUTES: Record<string, Route> = {
  async [CLOUD_PROVIDER_RPC_PATH](req, res, caller) {
    const body = (await readJson(req, 10 * 1024 * 1024, 32 * 1024 * 1024)) as {
      op?: unknown;
      args?: unknown;
    };

    if (typeof body?.op !== 'string' || !Array.isArray(body.args)) {
      throw new HttpError(400, 'Expected {op, args}.');
    }

    try {
      const value = await caller.rpc(body.op, body.args);
      send(res, 200, {ok: true, value: value ?? null}, req);
    } catch (err) {
      send(res, 200, serializeCloudProviderError(err), req);
    }
  },

  async [CLOUD_PROVIDER_EXEC_STREAM_PATH](req, res, caller) {
    const body = (await readJson(req, 2 * 1024 * 1024)) as {
      id?: unknown;
      command?: unknown;
      opts?: Pick<
        BoxExecOptions,
        'cwd' | 'env' | 'timeoutMs' | 'shell' | 'maxOutputBytes'
      >;
    };

    if (typeof body?.id !== 'string' || typeof body?.command !== 'string') {
      throw new HttpError(400, 'Expected {id, command, opts?}.');
    }

    res.writeHead(200, NDJSON);

    const ac = new AbortController();
    res.on('close', () => {
      if (!res.writableEnded) ac.abort();
    });

    const writeFrame = (frame: unknown) => {
      if (!res.writableEnded) res.write(`${JSON.stringify(frame)}\n`);
    };

    const beat = setInterval(() => {
      if (res.writableEnded || res.destroyed) return;
      void caller
        .stillAllowed()
        .then(still => {
          if (res.writableEnded || res.destroyed) return;

          if (!still) {
            ac.abort();
            res.end();

            return;
          }

          writeFrame({type: 'ping'});
        })
        .catch(() => {});
    }, PING_MS);

    beat.unref?.();

    try {
      const value = await caller.exec(body.id, body.command, {
        ...body.opts,
        signal: ac.signal,
        onChunk: data => writeFrame({type: 'chunk', data}),
      });

      writeFrame({type: 'result', value});
    } catch (err) {
      if (!ac.signal.aborted) {
        writeFrame({type: 'error', ...serializeCloudProviderError(err)});
      }
    } finally {
      clearInterval(beat);
      if (!res.writableEnded) res.end();
    }
  },

  async [CLOUD_PROVIDER_PTY_OPEN_PATH](req, res, caller) {
    const body = (await readJson(req, 256 * 1024)) as {
      id?: unknown;
      cwd?: unknown;
      cols?: unknown;
      rows?: unknown;
      env?: Record<string, string>;
    };

    if (
      typeof body?.id !== 'string' ||
      typeof body?.cwd !== 'string' ||
      typeof body?.cols !== 'number' ||
      typeof body?.rows !== 'number'
    ) {
      throw new HttpError(400, 'Expected {id, cwd, cols, rows, env?}.');
    }

    res.writeHead(200, NDJSON);

    const writeFrame = (frame: unknown) => {
      if (!res.writableEnded) res.write(`${JSON.stringify(frame)}\n`);
    };

    let ptyId: string | undefined;
    let closed = false;

    const beat = setInterval(() => {
      if (res.writableEnded || res.destroyed) return;
      void caller
        .stillAllowed()
        .then(still => {
          if (res.writableEnded || res.destroyed) return;

          if (!still) {
            if (ptyId) caller.killPty(ptyId);
            res.end();

            return;
          }

          writeFrame({type: 'ping'});
        })
        .catch(() => {});
    }, PING_MS);

    beat.unref?.();

    const cleanup = () => {
      closed = true;
      clearInterval(beat);
      if (ptyId) caller.killPty(ptyId);
    };

    res.on('close', cleanup);

    try {
      const opened = await caller.openPty(body.id, {
        cwd: body.cwd,
        cols: body.cols,
        rows: body.rows,
        ...(body.env && {env: body.env}),
        onData: data => writeFrame({type: 'data', data}),
        onExit: exitCode => {
          clearInterval(beat);
          writeFrame({type: 'exit', exitCode});
          if (!res.writableEnded) res.end();
        },
      });

      ptyId = opened.ptyId;

      if (closed) {
        caller.killPty(ptyId);
        if (!res.writableEnded) res.end();
      } else {
        writeFrame({type: 'opened', ptyId});
      }
    } catch (err) {
      clearInterval(beat);
      writeFrame({type: 'error', ...serializeCloudProviderError(err)});
      if (!res.writableEnded) res.end();
    }
  },

  async [CLOUD_PROVIDER_PTY_WRITE_PATH](req, res, caller) {
    const body = (await readJson(req, 1024 * 1024)) as {
      ptyId?: unknown;
      data?: unknown;
    };

    if (typeof body?.ptyId !== 'string' || typeof body?.data !== 'string') {
      throw new HttpError(400, 'Expected {ptyId, data}.');
    }

    if (!caller.writePty(body.ptyId, body.data))
      throw new HttpError(404, 'Terminal session not found.');
    send(res, 200, {ok: true});
  },

  async [CLOUD_PROVIDER_PTY_RESIZE_PATH](req, res, caller) {
    const body = (await readJson(req, 64 * 1024)) as {
      ptyId?: unknown;
      cols?: unknown;
      rows?: unknown;
    };

    if (
      typeof body?.ptyId !== 'string' ||
      typeof body?.cols !== 'number' ||
      typeof body?.rows !== 'number'
    ) {
      throw new HttpError(400, 'Expected {ptyId, cols, rows}.');
    }

    if (!caller.resizePty(body.ptyId, body.cols, body.rows))
      throw new HttpError(404, 'Terminal session not found.');
    send(res, 200, {ok: true});
  },

  async [CLOUD_PROVIDER_PTY_KILL_PATH](req, res, caller) {
    const body = (await readJson(req, 64 * 1024)) as {ptyId?: unknown};

    if (typeof body?.ptyId !== 'string') {
      throw new HttpError(400, 'Expected {ptyId}.');
    }

    caller.killPty(body.ptyId);
    send(res, 200, {ok: true});
  },
};

/**
 * The calls `remoteCloudProvider` makes, served by an account server for its desktop apps and by a sandbox box for its
 * server. `signIn` says who is calling, or throws; it's asked only for these paths. Returns false for any other.
 */
export async function cloudProviderRoutes(
  req: IncomingMessage,
  res: ServerResponse,
  path: string,
  signIn: () => Promise<ProviderCaller>,
): Promise<boolean> {
  if (req.method !== 'POST' || !Object.hasOwn(ROUTES, path)) return false;
  await ROUTES[path]!(req, res, await signIn());

  return true;
}
