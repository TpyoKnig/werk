import {randomUUID} from 'node:crypto';
import type {IncomingMessage, ServerResponse} from 'node:http';
import type {Worker} from 'node:worker_threads';

import {
  type RemoteScriptStart,
  type ScriptClock,
  startScriptWorker,
} from '@n8n-werk/core/script-worker';
import {
  BOX_SCRIPT_OPEN_PATH,
  BOX_SCRIPT_PROTOCOL,
  BOX_SCRIPT_SEND_PATH,
  type BoxScriptFrame,
  scriptWireJson,
  scriptWireValue,
} from '@n8n-werk/sandbox';

import {HttpError, readJson, send} from './respond';

// `run_script` programs, run here for the server: an agent's own JavaScript, which must not run in the server's
// process. The worker is core's, the one the desktop app starts in itself. What a program asks for (files, commands,
// history, its tools) leaves as messages on the stream the server opened, and the server answers them. The box holds
// no server credential, but code in it can reach the server's pairing endpoint without one. The limit on wrong codes
// (`DeviceStore.pair`) prevents exhaustive guessing.

/** The most programs starting or running at once: each may use half a gigabyte before its worker is ended. */
const MAX_SCRIPTS = 32;
/** A start carries the program and the state it kept; a message, one result. Both are capped by the worker at 128 MiB. */
const MAX_BODY = 256 * 1024 * 1024;
const PING_MS = 20_000;
/**
 * The most a box keeps of one program's stream for a server that isn't reading it: twice the longest frame the server
 * takes. A worker's own limit counts what its calls carry, not the frames written for them, so calls with little in
 * them could otherwise be kept here without end.
 */
const MAX_UNREAD = 2 * MAX_BODY;

interface Running {
  workspace: string;
  worker: Worker;
  setClock: (clock: ScriptClock) => void;
}

/** The messages a server may pass to a worker; the start comes only with the stream that reads its answers. */
const TO_WORKER = new Set(['state-sync', 'rpc-ok', 'rpc-err']);

/**
 * What the server wrote for a worker, read back. What can't be read is the request's fault, not the box's. However
 * often it uses one value: it goes to the worker as a clone, which follows a value used twice once, and a `state` the
 * server holds must not become one no script can be started with.
 */
function received(value: unknown): unknown {
  try {
    return scriptWireValue(value, Infinity);
  } catch {
    throw new HttpError(
      400,
      'Expected values as the script routes write them.',
    );
  }
}

function scriptStart(body: {
  protocol?: unknown;
  start?: unknown;
}): RemoteScriptStart {
  if (body.protocol !== BOX_SCRIPT_PROTOCOL)
    throw new HttpError(
      400,
      `This sandbox box runs scripts by version ${BOX_SCRIPT_PROTOCOL} of its protocol, and the server asked for ${String(body.protocol)}. Run both from the same version; nothing was run.`,
    );

  const start = received(body.start) as Partial<RemoteScriptStart> | null;

  if (
    !start ||
    typeof start.code !== 'string' ||
    typeof start.timeoutMs !== 'number' ||
    typeof start.cwd !== 'string' ||
    !Array.isArray(start.namespaces)
  )
    throw new HttpError(400, 'Expected {protocol, start}.');

  return start as RemoteScriptStart;
}

/** A route's body. JSON can be anything, `null` too, and only an object has the fields the routes read. */
async function readBody(
  req: IncomingMessage,
): Promise<Record<string, unknown>> {
  const body = await readJson(req, MAX_BODY);

  if (typeof body !== 'object' || body === null || Array.isArray(body))
    throw new HttpError(400, 'Expected a JSON object.');

  return body as Record<string, unknown>;
}

/**
 * The script routes of one box. `workspace` is the caller's: only it can reach the programs it started. `maxUnread` is
 * for tests.
 */
export function boxScripts(maxUnread = MAX_UNREAD) {
  const running = new Map<string, Running>();
  /** Starts whose bodies are still being read. */
  let starting = 0;

  async function open(
    req: IncomingMessage,
    res: ServerResponse,
    workspace: string,
  ): Promise<void> {
    // Refused before its body is read: a start carries a program's whole state, and any number could arrive at once.
    if (running.size + starting >= MAX_SCRIPTS)
      throw new HttpError(
        429,
        `The sandbox box is already starting or running ${MAX_SCRIPTS} scripts. Try again when one has ended.`,
      );

    let body: Record<string, unknown>;

    starting += 1;

    try {
      body = await readBody(req);
    } finally {
      // Nothing is awaited from here until its worker is counted as running, so the place is never given twice.
      starting -= 1;
    }

    const start = scriptStart(body);

    res.writeHead(200, {
      'content-type': 'application/x-ndjson',
      'cache-control': 'no-cache, no-transform',
      'x-accel-buffering': 'no',
    });

    // A server that has stopped reading can't be waited for, as a worker can't be held back: past `maxUnread` its
    // stream is dropped, which ends the program as the server going away does.
    const write = (line: string) => {
      if (res.writableEnded || res.destroyed) return;
      res.write(line);
      if (res.writableLength > maxUnread) res.destroy();
    };

    const frame = (f: BoxScriptFrame) => write(`${JSON.stringify(f)}\n`);

    const scriptId = randomUUID();
    let script: Running;

    try {
      script = {
        workspace,
        ...startScriptWorker(
          start,
          typeof body.maxOldGenerationSizeMb === 'number'
            ? body.maxOldGenerationSizeMb
            : undefined,
        ),
      };
    } catch (err) {
      frame({type: 'error', error: (err as Error).message});
      res.end();

      return;
    }

    const {worker} = script;
    running.set(scriptId, script);
    const beat = setInterval(() => frame({type: 'ping'}), PING_MS);
    beat.unref();

    // The server is gone, or has ended the script: so does its worker.
    res.on('close', () => void worker.terminate());

    worker.on('message', (message: {type?: string; id?: number}) => {
      let json: string;

      try {
        json = scriptWireJson(message);
      } catch (err) {
        const error = {
          name: 'TypeError',
          message: `This can't be sent from the sandbox box: ${(err as Error).message}`,
        };

        // A call the script made fails for it to handle; anything else is its end.
        if (message.type === 'rpc')
          return worker.postMessage({type: 'rpc-err', id: message.id, error});

        json = JSON.stringify({type: 'error', error});
      }

      write(`{"type":"message","message":${json}}\n`);
    });

    worker.on('error', (err: Error & {code?: string}) => {
      frame({
        type: 'error',
        error: err.message,
        ...(typeof err.code === 'string' && {code: err.code}),
      });
    });

    worker.on('exit', code => {
      clearInterval(beat);
      running.delete(scriptId);
      frame({type: 'exit', code});
      res.end();
    });

    frame({type: 'opened', scriptId});
  }

  async function pass(
    req: IncomingMessage,
    res: ServerResponse,
    workspace: string,
  ): Promise<void> {
    const body = await readBody(req);

    const script =
      typeof body.scriptId === 'string'
        ? running.get(body.scriptId)
        : undefined;

    if (!script || script.workspace !== workspace)
      throw new HttpError(404, 'Script not found.');

    const message = received(body.message) as {
      type?: unknown;
      clock?: ScriptClock;
    } | null;

    if (message?.type === 'clock' && message.clock)
      script.setClock(message.clock);
    else if (typeof message?.type === 'string' && TO_WORKER.has(message.type))
      script.worker.postMessage(message);
    else throw new HttpError(400, 'Expected {scriptId, message}.');

    send(res, 200, {ok: true});
  }

  return {
    /** Serves `path` if it's a script route; false for any other. */
    async route(
      req: IncomingMessage,
      res: ServerResponse,
      path: string,
      workspace: string,
    ): Promise<boolean> {
      if (req.method !== 'POST') return false;
      if (path === BOX_SCRIPT_OPEN_PATH) await open(req, res, workspace);
      else if (path === BOX_SCRIPT_SEND_PATH) await pass(req, res, workspace);
      else return false;

      return true;
    },
  };
}
