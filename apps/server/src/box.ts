import {mkdirSync} from 'node:fs';
import type {AddressInfo} from 'node:net';
import {join, resolve} from 'node:path';

// By its own path: the rest of the host is the server's, and isn't loaded here.
import {installStdioEpipeGuard} from '@n8n-werk/host/stdio-guard';

import {createBoxServer} from './box-server';
import {boxToken, defaultDataDir, envReader} from './env-names';

// The sandbox box: the server's image run with this file instead of `main.ts`. Agents' commands and files live here,
// apart from the server and its secrets. See `N8N_WERK_SANDBOX=box`.

// A log pipe that closes mustn't end the box, and every workspace's commands with it, the next time it says something.
installStdioEpipeGuard();

const get = envReader(process.env);
const token = boxToken(get);
const root = join(resolve(get('DATA_DIR') ?? defaultDataDir()), 'machines');
const host = get('HOST') ?? '127.0.0.1';
const port = Number(get('PORT') ?? process.env.PORT ?? 4318);

mkdirSync(root, {recursive: true});
const box = createBoxServer({token, root});

box.listen(port, host, () => {
  // Not `port`, which may be 0: any free one.
  const bound = (box.address() as AddressInfo).port;
  console.log(`n8n Werk sandbox box on http://${host}:${bound}`);
  console.log(`Workspace folders in ${root}`);
});

const shutdown = (code: number) => {
  // Ends the open streams, which kills the commands and terminals behind them.
  box.close(() => process.exit(code));
  box.closeAllConnections();
};

process.on('SIGINT', () => shutdown(0));
process.on('SIGTERM', () => shutdown(0));
// One workspace's background error mustn't end the others' commands.
process.on('unhandledRejection', err => {
  console.error('Unhandled rejection:', err);
});

// After a thrown error nothing says the box still works: it ends, and whatever runs it starts another.
process.on('uncaughtException', err => {
  console.error('Uncaught exception:', err);
  shutdown(1);
});
