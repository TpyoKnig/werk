import {existsSync, statSync} from 'node:fs';
import {Worker} from 'node:worker_threads';

import type {
  FromWatchThread,
  ToWatchThread,
  WatchEventType,
} from './dir-watch-thread';

export type {WatchEventType};

/** Whether a directory path currently exists on disk. */
export function dirExists(dir: string): boolean {
  return existsSync(dir);
}

/** A folder being watched; `close` stops it. */
export interface DirWatch {
  close(): void;
}

interface Watched {
  onEvent(name: string | null, eventType?: WatchEventType): void;
  onError(): void;
}

/** The thread's program where the host runs from source (tests, the server): the file beside this one. */
const SOURCE_PROGRAM = new URL('./dir-watch-thread.ts', import.meta.url);
/** The same as an app's build wrote it, where the host is bundled into the app (`HostEnv.watchThread`). */
let builtProgram: string | undefined;
let thread: Worker | undefined;
let lastId = 0;
const watched = new Map<number, Watched>();

/** Says where an app's build wrote the thread's program. Before anything is watched: a running thread keeps its own. */
export function watchThreadAt(file: string): void {
  builtProgram = file;
}

function watchThread(): Worker {
  if (thread) return thread;
  const started = new Worker(builtProgram ?? SOURCE_PROGRAM);

  started.on('message', (m: FromWatchThread) => {
    const w = watched.get(m.id);
    if (!w) return;

    if ('failed' in m) {
      watched.delete(m.id);
      w.onError();
    } else w.onEvent(m.name, m.eventType);
  });

  // Without its thread nothing is watched any more; the next watch starts another.
  const stopped = () => {
    if (thread !== started) return;
    thread = undefined;
    const all = [...watched.values()];
    watched.clear();
    for (const w of all) w.onError();
  };

  started.on('error', err => {
    // E.g. a build that didn't write the thread's program where the app says it is.
    console.error('The folder watch thread failed:', err);
    stopped();
  });

  started.on('exit', stopped);
  // After the listeners, which would have it hold the process open: watching alone never does.
  started.unref();
  thread = started;

  return started;
}

/**
 * Watches a folder as `fs.watch` does, on a thread of its own. On macOS closing a folder's watch waits for the system
 * to set up watching again for the folders still watched, which takes seconds when its file events service is busy
 * (builds and installs, as agents run them); on the host's thread nothing else would run meanwhile, no turn and no
 * call from a window.
 *
 * Throws when `dir` is gone, as `fs.watch` does. A watch that fails later calls `onError`, and is closed already.
 */
export function watchDir(
  dir: string,
  options: {recursive: boolean; ignore?: readonly string[]},
  onEvent: (name: string | null, eventType?: WatchEventType) => void,
  onError: () => void,
): DirWatch {
  statSync(dir);
  const id = ++lastId;
  watched.set(id, {onEvent, onError});

  watchThread().postMessage({
    id,
    open: {dir, ...options},
  } satisfies ToWatchThread);

  return {
    close() {
      if (watched.delete(id)) thread?.postMessage({id} satisfies ToWatchThread);
    },
  };
}
