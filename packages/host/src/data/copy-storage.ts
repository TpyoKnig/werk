import {WORKSPACE_COLLECTIONS} from '../stores/workspace/workspace-records';
import type {Storage} from './storage';

/** Every document a host keeps, by name; a test checks the stores use no other. */
export const DOCUMENT_NAMES = [
  'settings.json',
  'auth.json',
  'view-state.json',
  'bots.json',
  'mods.json',
  'mod-secrets.json',
  'thread-routines.json',
  'todos.json',
  'mcp/servers.json',
  'mcp/follows.json',
  'memory/memory.json',
  'memory/reads.json',
  'memory/watch.json',
  'memory/evidence.json',
  'memory/moment-words.json',
  'memory/dreaming.json',
  'memory/imported.json',
  'usage/imported.json',
] as const;

/** Where a host's logs are; every stream starts with one of these. */
export const LOG_PREFIXES = ['memory/', 'usage/'] as const;

/** Storage that can list what it holds, which a database can and a folder of files only by knowing the names. */
interface Listing {
  documents: {names?(): Promise<string[]>};
  threadLog: {ids?(): Promise<string[]>};
}

export interface CopyCount {
  records: number;
  documents: number;
  logEntries: number;
  threads: number;
  journalEntries: number;
}

/**
 * Copies everything `from` keeps into `to`, replacing what `to` had under the same names: records, documents, logs,
 * and each thread's conversation and journal. Blobs aren't part of Storage and stay where they are. Used to turn the
 * database on (files → database) and off again (database → files); `from` is only read.
 */
export async function copyStorage(
  from: Storage,
  to: Storage,
): Promise<CopyCount> {
  const count: CopyCount = {
    records: 0,
    documents: 0,
    logEntries: 0,
    threads: 0,
    journalEntries: 0,
  };

  for (const {kind} of WORKSPACE_COLLECTIONS) {
    const [rows, existing] = (await Promise.all([
      from.workspace.load(kind),
      to.workspace.load(kind),
    ])) as [{id: string}[], {id: string}[]];

    const sourceIds = new Set(rows.map(r => r.id));
    const toDelete = existing.map(r => r.id).filter(id => !sourceIds.has(id));

    await to.workspace.write({
      [kind]: {put: rows, delete: toDelete, order: rows.map(r => r.id)},
    });

    count.records += rows.length;
  }

  const listing = from as Storage & Listing;

  const names = new Set<string>([
    ...DOCUMENT_NAMES,
    ...((await listing.documents.names?.()) ?? []),
  ]);

  for (const name of names) {
    if (name.startsWith('linear-cache/')) continue;
    let text = await from.documents.read(name);

    // When copying out of Postgres (`memories` table is authoritative), export the table snapshot as `memory/memory.json`.
    if (name === 'memory/memory.json' && from.memories) {
      const mem = from.memories();
      if (mem.exportSnapshot) text = await mem.exportSnapshot();
    }

    if (text === undefined) continue;
    await to.documents.write(name, text);
    count.documents++;
  }

  // If `to` is Postgres and `memory/memory.json` was copied into `to.documents`, populate the `memories` table too.
  if (to.memories) {
    const mem = to.memories();
    await mem.ensureMigrated?.();
  }

  const streamLists = await Promise.all(
    LOG_PREFIXES.map(p => from.logs.streams(p)),
  );

  const streams = new Set(streamLists.flat());

  for (const stream of streams) {
    const entries = await from.logs.read(stream);
    await to.logs.replace(stream, entries);
    count.logEntries += entries.length;
  }

  const threads = new Set([
    ...((await from.workspace.load('threads')) as {id: string}[]).map(
      t => t.id,
    ),
    ...((await listing.threadLog.ids?.()) ?? []),
  ]);

  for (const id of threads) {
    const journal = await from.threadLog.journal(id);

    if ((await from.threadLog.version(id)) !== 0) {
      await to.threadLog.write(id, await from.threadLog.read(id));
      count.threads++;
    }

    await to.threadLog.clearJournal(id);
    for (const entry of journal) await to.threadLog.appendJournal(id, entry);
    count.journalEntries += journal.length;
  }

  if (from.scratchpad && to.scratchpad) {
    // Copy empty snapshots as well so deleted pads cannot reappear on a backend switch.
    await to.scratchpad.restore(await from.scratchpad.snapshot());
  }

  return count;
}
