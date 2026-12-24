import {
  closeSync,
  fstatSync,
  fsyncSync,
  ftruncateSync,
  openSync,
  readFileSync,
  readSync,
  writeSync,
} from 'node:fs';
import {mkdir, open, rename, rm, stat} from 'node:fs/promises';
import {dirname} from 'node:path';

// Lives in core so @n8n-werk/mcp, which can't import host, writes its files the same way.
export {writeFileAtomic} from '@n8n-werk/core/durable-file';

const NEWLINE = 10;
const pathQueues = new Map<string, Promise<unknown>>();
let tmpSeq = 0;

/** Serializes async writes to the same file path so concurrent callers never race on temp files or appends. */
function enqueuePath<T>(path: string, task: () => Promise<T>): Promise<T> {
  const prev = pathQueues.get(path) ?? Promise.resolve();
  const next = prev.then(task, task);

  const cleanup = () => {
    if (pathQueues.get(path) === tail) pathQueues.delete(path);
  };

  const tail = next.then(cleanup, cleanup);
  pathQueues.set(path, tail);

  return next;
}

/** Waits for any in-flight async write to `path` to settle (no-op when idle). */
export async function waitForPath(path: string): Promise<void> {
  const pending = pathQueues.get(path);
  if (pending) await pending;
}

/**
 * Async version of `writeFileAtomic`: writes to a sibling temp file, flushes data with `fdatasync`, and renames over
 * `path`, serialized per path so concurrent writes never race. `written` sees the finished temp file before the rename,
 * for what must be about this write and not whatever is at `path` by then.
 */
export function writeFileAtomicAsync(
  path: string,
  data: string | Uint8Array,
  mode = 0o600,
  written?: (tmp: string) => void,
): Promise<void> {
  return enqueuePath(path, async () => {
    await mkdir(dirname(path), {recursive: true, mode: 0o700});
    const tmp = `${path}.${process.pid}.${++tmpSeq}.tmp`;

    try {
      const fh = await open(tmp, 'w', mode);

      try {
        await fh.writeFile(data);

        // Two quick writes can get the same time from the system, and `fileVersion` tells them apart by it.
        const last = await stat(path).catch(() => undefined);

        if (last && (await fh.stat()).mtimeMs <= last.mtimeMs) {
          const later = (last.mtimeMs + 1) / 1000;
          await fh.utimes(later, later);
        }

        await fh.datasync();
      } finally {
        await fh.close();
      }

      written?.(tmp);
      await rename(tmp, path);
    } catch (err) {
      await rm(tmp, {force: true}).catch(() => {});
      throw err;
    }
  });
}

/**
 * Async version of `appendLinesDurable`, serialized per path. Flushes to disk with `fdatasync` by default; pass
 * `{sync: false}` to coalesce flushes during high-frequency streaming.
 */
export function appendLinesDurableAsync(
  path: string,
  lines: readonly string[],
  options: {sync?: boolean} = {},
): Promise<void> {
  if (!lines.length) return Promise.resolve();
  const sync = options.sync ?? true;
  const payload = lines.map(l => `${l}\n`).join('');

  return enqueuePath(path, async () => {
    await mkdir(dirname(path), {recursive: true, mode: 0o700});
    const fh = await open(path, 'a+', 0o600);

    try {
      mendLastLine(fh.fd);
      await fh.writeFile(payload);
      if (sync) await fh.datasync();
    } finally {
      await fh.close();
    }
  });
}

/**
 * Makes sure what is added next starts on a line of its own. A crash can leave a line without its end: half a line is
 * cut off, as `readLines` would drop it and everything after it.
 */
function mendLastLine(fd: number): void {
  const {size} = fstatSync(fd);
  if (size === 0) return;
  const last = Buffer.alloc(1);
  readSync(fd, last, 0, 1, size - 1);
  if (last[0] === NEWLINE) return;

  const text = Buffer.alloc(size);
  readSync(fd, text, 0, size, 0);
  const start = text.lastIndexOf(NEWLINE) + 1;

  try {
    JSON.parse(text.toString('utf8', start));
    writeSync(fd, '\n');
  } catch {
    ftruncateSync(fd, start);
  }
}

/** Adds a line to a log file and flushes it to disk before returning. */
export function appendLineDurable(path: string, line: string): void {
  appendLinesDurable(path, [line]);
}

/**
 * Adds lines to a log file in one write and flushes it to disk once. Each flush waits on the disk, so adding many lines
 * one at a time can take seconds.
 */
function appendLinesDurable(path: string, lines: string[]): void {
  if (!lines.length) return;
  const fd = openSync(path, 'a+', 0o600);

  try {
    mendLastLine(fd);
    writeSync(fd, lines.map(l => `${l}\n`).join(''));
    fsyncSync(fd);
  } finally {
    closeSync(fd);
  }
}

/**
 * The parsed lines of a log written with `appendLineDurable`. A crash can cut the last line short; it and anything after
 * it are dropped, since nothing written later can be trusted to follow on from what was lost.
 */
export function readLines<T>(path: string): T[] {
  let text: string;

  try {
    text = readFileSync(path, 'utf8');
  } catch {
    return [];
  }

  const out: T[] = [];

  for (const line of text.split('\n')) {
    if (!line) continue;

    try {
      out.push(JSON.parse(line) as T);
    } catch {
      break;
    }
  }

  return out;
}
