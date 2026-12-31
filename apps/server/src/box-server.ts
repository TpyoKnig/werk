import {createHash, timingSafeEqual} from 'node:crypto';
import {createServer, type IncomingMessage, type Server} from 'node:http';

import {
  BOX_WORKSPACE_HEADER,
  BOX_ROOT_HEADER,
  dispatchCloudProviderRpc,
  localMachines,
  RemotePtyRegistry,
} from '@n8n-werk/sandbox';

import {boxScripts} from './box-scripts';
import {cloudProviderRoutes, type ProviderCaller} from './provider-routes';
import {bearer, HttpError} from './respond';

// The box runs what agents write, so nothing here may load the server's settings, accounts or database.

const digest = (secret: string) => createHash('sha256').update(secret).digest();

/**
 * A sandbox box: each workspace's folder under `root` and the commands run in it, for the one server that knows `token`.
 * Not listening yet.
 */
export function createBoxServer({
  token,
  root,
}: {
  token: string;
  root: string;
}): Server {
  const machines = localMachines(root);
  const ptys = new RemotePtyRegistry();
  const scripts = boxScripts();
  const expected = digest(token);

  const caller = (req: IncomingMessage): ProviderCaller => {
    const header = req.headers[BOX_WORKSPACE_HEADER];
    const workspace = typeof header === 'string' ? header : '';
    let provider = machines;

    if (workspace) {
      try {
        provider = machines.forWorkspace!(workspace);
      } catch (err) {
        throw new HttpError(400, (err as Error).message);
      }
    }

    // Terminals belong to the workspace that opened them.
    return {
      rpc: (op, args) => dispatchCloudProviderRpc(provider, op, args),
      exec: (id, command, opts) => provider.exec(id, command, opts),
      openPty: (id, opts) => ptys.open(workspace, provider, id, opts),
      writePty: (ptyId, data) => ptys.write(workspace, ptyId, data),
      resizePty: (ptyId, cols, rows) =>
        ptys.resize(workspace, ptyId, cols, rows),
      killPty: ptyId => ptys.kill(workspace, ptyId),
      stillAllowed: async () => true,
    };
  };

  return createServer((req, res) => {
    const handle = async () => {
      const path = new URL(req.url ?? '/', 'http://box').pathname;

      if (path === '/healthz') {
        res.writeHead(200, {'content-type': 'text/plain'}).end('ok');

        return;
      }

      if (!timingSafeEqual(digest(bearer(req) ?? ''), expected))
        throw new HttpError(401, 'Wrong or missing token.');

      // Whatever is asked, a script's start too, carries the server's paths: they're only this box's if both agree
      // where its folders are.
      const theirs = req.headers[BOX_ROOT_HEADER];

      if (typeof theirs === 'string' && decodeURIComponent(theirs) !== root)
        throw new HttpError(
          409,
          `The box keeps its folders in ${root}, but the server expects ${decodeURIComponent(theirs)}. Set N8N_WERK_BOX_DATA_DIR on the server to the box's data folder.`,
        );

      if (await cloudProviderRoutes(req, res, path, async () => caller(req)))
        return;

      const workspace = req.headers[BOX_WORKSPACE_HEADER];

      if (
        await scripts.route(
          req,
          res,
          path,
          typeof workspace === 'string' ? workspace : '',
        )
      )
        return;

      throw new HttpError(404, 'Not found.');
    };

    void handle().catch(err => {
      if (!(err instanceof HttpError))
        console.error('Box request failed:', err);
      if (res.headersSent) return res.end();
      res
        .writeHead(err instanceof HttpError ? err.status : 500, {
          'content-type': 'text/plain; charset=utf-8',
        })
        .end((err as Error).message);
    });
  });
}
