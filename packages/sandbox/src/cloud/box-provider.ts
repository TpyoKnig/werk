import path from 'node:path';

import {boxScriptWorker} from './box-script.ts';
import {assertWorkspaceId} from './local-boxes.ts';
import {type CloudProvider, connectionLost, SandboxError} from './provider.ts';
import {
  CLOUD_PROVIDER_EXEC_STREAM_PATH,
  remoteCloudProvider,
} from './remote-provider.ts';

/** Names the workspace a call is for; the box picks that workspace's folder. */
export const BOX_WORKSPACE_HEADER = 'x-werk-workspace';
/** Where the server thinks the box keeps its folders (URI-encoded), so a box set up otherwise says so. */
export const BOX_ROOT_HEADER = 'x-werk-machines';

export interface BoxProviderOptions {
  /** The box, e.g. `http://box:4318`. */
  url: string;
  /** The secret both were started with. */
  token: string;
  /** The box's machines folder: `<its data folder>/machines`. */
  root: string;
}

/** Failures of a connection that was never made: whatever was asked didn't run. */
const NEVER_SENT = new Set([
  'ECONNREFUSED',
  'ENOTFOUND',
  'EAI_AGAIN',
  'EHOSTUNREACH',
  'ENETUNREACH',
  'UND_ERR_CONNECT_TIMEOUT',
]);

/** Longer than this, a reply is streamed: `fetch` gives up on one that hasn't answered after five minutes. */
const STREAM_OVER_MS = 240_000;

/**
 * The server's side of a sandbox box: a second container running `box.ts`, which keeps each workspace's folder on a disk
 * of its own and runs its commands there. It speaks the protocol the desktop app speaks to an account server.
 */
export function boxProvider({
  url,
  token,
  root,
}: BoxProviderOptions): CloudProvider {
  const provider = (workspaceId?: string): CloudProvider => {
    const send: typeof globalThis.fetch = async (input, init) => {
      let res: Response;

      try {
        res = await fetch(input, {
          ...init,
          headers: {
            ...(init?.headers as Record<string, string>),
            [BOX_ROOT_HEADER]: encodeURIComponent(root),
            ...(workspaceId && {[BOX_WORKSPACE_HEADER]: workspaceId}),
          },
        });
      } catch (err) {
        if (init?.signal?.aborted) throw err;
        // Node's `fetch` puts what went wrong with the connection on `cause`.
        const {cause} = err as {cause?: {code?: string}};
        // Every request of `remoteCloudProvider` carries a JSON object; its RPCs name an `op`.
        const {op} = JSON.parse(String(init?.body)) as {op?: unknown};
        const runsACommand =
          String(input).endsWith(CLOUD_PROVIDER_EXEC_STREAM_PATH) ||
          op === 'exec';

        // Anything else is safe to ask again, as when a kept-open connection turns out to be to a box that restarted.
        if (runsACommand && !NEVER_SENT.has(cause?.code ?? ''))
          throw connectionLost();

        throw new SandboxError(`The sandbox can't be reached at ${url}.`, 503);
      }

      if (res.status === 401)
        throw new SandboxError(
          "The sandbox refused the server's token. Give both the same N8N_WERK_BOX_TOKEN.",
          401,
        );

      return res;
    };

    const remote = remoteCloudProvider({
      serverUrl: url,
      token,
      workdir: path.posix.join(root, workspaceId ?? '', 'workspace'),
      fetch: send,
    });

    return {
      ...remote,
      name: 'box',
      // Daytona's signs of a sleeping box don't apply, and the box forwards no ports.
      isBoxStoppedError: undefined,
      previewUrl: undefined,
      // A `run_script` program is the agent's own code: its worker starts in the box, never in the server.
      scriptWorker: opts => boxScriptWorker({url, token, fetch: send, ...opts}),
      async exec(id, command, opts) {
        // No timeout means unlimited, which `fetch` would give up on while waiting for headers.
        const long =
          opts?.timeoutMs === undefined || opts.timeoutMs > STREAM_OVER_MS;

        return remote
          .exec(
            id,
            command,
            long ? {...opts, onChunk: opts?.onChunk ?? (() => {})} : opts,
          )
          .catch(err => {
            // `fetch` throws a TypeError when a reply breaks off part way.
            throw err instanceof TypeError ? connectionLost() : err;
          });
      },
    };
  };

  const workspaces = new Map<string, CloudProvider>();

  return {
    ...provider(),
    forWorkspace(workspaceId) {
      assertWorkspaceId(workspaceId);
      let known = workspaces.get(workspaceId);
      if (!known) workspaces.set(workspaceId, (known = provider(workspaceId)));

      return known;
    },
  };
}
