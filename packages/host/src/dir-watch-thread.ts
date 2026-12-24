/**
 * What the watch thread runs: `fs.watch` for each folder it's told to open, by id. dir-watch.ts starts it and is the
 * only one that talks to it. It imports nothing but Node, so an app that bundles the host builds it as a small program
 * of its own (the desktop app's electron.vite.config.ts, the CLI's scripts/build.mjs).
 *
 * Names with one of `ignore` among their folders never leave the thread, so churn in node_modules and the like costs
 * the host's own thread nothing.
 */
import {type FSWatcher, watch} from 'node:fs';
import {parentPort} from 'node:worker_threads';

/** To the thread: watch a folder under `id`, or without `open` stop watching it. */
export interface ToWatchThread {
  id: number;
  open?: {dir: string; recursive: boolean; ignore?: readonly string[]};
}

/** From the thread: a change in a watched folder, or a watch that couldn't start or broke (it's closed by then). */
export type WatchEventType = 'change' | 'rename';

export type FromWatchThread =
  | {id: number; name: string | null; eventType?: WatchEventType}
  | {id: number; failed: true};

if (!parentPort) throw new Error('dir-watch-thread runs as a thread only.');
const port = parentPort;
const watchers = new Map<number, FSWatcher>();
const post = (message: FromWatchThread) => port.postMessage(message);

const close = (id: number) => {
  watchers.get(id)?.close();
  watchers.delete(id);
};

const ignored = (name: string, ignore: ReadonlySet<string>) =>
  ignore.size > 0 && name.split(/[\\/]/).some(part => ignore.has(part));

port.on('message', ({id, open}: ToWatchThread) => {
  if (!open) {
    close(id);

    return;
  }

  const ignore = new Set(open.ignore);

  const failed = () => {
    close(id);
    post({id, failed: true});
  };

  try {
    const watcher = watch(
      open.dir,
      {recursive: open.recursive},
      (eventType, name) => {
        if (name && ignored(name, ignore)) return;
        post({id, name, eventType});
      },
    );

    watcher.on('error', failed);
    watchers.set(id, watcher);
  } catch {
    failed();
  }
});
