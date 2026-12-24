import {
  existsSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  statSync,
} from 'node:fs';
import {join} from 'node:path';

import type {CoreEvent} from '@n8n-werk/protocol';

import type {
  ThreadSearchHit,
  ThreadSearchOptions,
} from '../../data/pg/search-text';
import type {JournalEntry} from '../../threads/thread-recovery';
import {
  appendLinesDurableAsync,
  readLines,
  waitForPath,
  writeFileAtomicAsync,
} from '../durable-file';
import {fileVersion} from '../file-version';
import {packHistory, unpackHistory} from '../thread-packing';
import type {History, ThreadData} from './types';

/** How recently another copy of the app must have written a turn's journal for the turn to count as still running. */
const LIVE_JOURNAL_MS = 30 * 60_000;

/** Minimum interval between `fdatasync` calls for rapid non-checkpoint journal appends on the same thread. */
const JOURNAL_SYNC_INTERVAL_MS = 250;

/** Incremental write payload for `ThreadLog.writePatch`: replaces rows from `msgFrom` / `evtFrom` onward. */
export interface ThreadLogPatch {
  /** Expected server version before applying; omitted means unconditional replace (typically from 0). */
  baseVersion?: number;
  /** Number of unchanged prefix rows in `thread_messages`; rows at `idx >= msgFrom` are replaced. */
  msgFrom: number;
  /** Packed messages starting at `msgFrom`, with precomputed search text, 1-based turn number, and optional ms timestamp. */
  messages: readonly {
    body: unknown;
    searchText: string;
    turnNum: number;
    occurredAt?: number | null;
  }[];
  /** Number of unchanged prefix rows in `thread_events`; rows at `idx >= evtFrom` are replaced. */
  evtFrom: number;
  /** Compacted events starting at `evtFrom`. */
  events: readonly CoreEvent[];
}

export type ThreadLogPatchResult =
  | {applied: true; version: number; size: number}
  | {applied: false};

export interface ThreadLogRecoverResult {
  events: CoreEvent[];
  history: History | null;
  recovered: boolean;
  version: number;
  size: number;
}

/**
 * A thread's conversation: its history and events as of the last finished turn, and a running turn's journal of steps
 * since. Attachments, subagent records and turn history are files beside it (see ThreadFiles), not part of the log.
 */
export interface ThreadLog {
  /** The thread as last saved; empty when it has nothing saved. */
  read(id: string): Promise<ThreadData>;
  /** Only the saved events, without reading or unpacking history. */
  readEvents?(id: string): Promise<CoreEvent[]>;
  /** Reads the last `limit` saved events (ascending by idx) plus total count, without loading the whole log. */
  readEventTail?(
    id: string,
    limit: number,
  ): Promise<{
    events: CoreEvent[];
    total: number;
    omittedFinishedTurns?: number;
    hasJournal?: boolean;
    version?: number;
    size?: number;
  }>;
  /** Reads up to `limit` saved events with `seq < beforeSeq` (ascending by idx) plus total count. */
  readEventsBefore?(
    id: string,
    beforeSeq: number,
    limit: number,
  ): Promise<{
    events: CoreEvent[];
    total: number;
    hasMore: boolean;
    omittedFinishedTurns?: number;
  }>;
  /** Only the saved history, without reading events. */
  readHistory?(id: string): Promise<History>;
  /** Saves the whole thread; backends that can keep only what's new do. */
  write(id: string, data: ThreadData): Promise<void>;
  /**
   * Applies an incremental prefix-preserving patch to a thread's packed messages and compacted events.
   * When `baseVersion` doesn't match the stored version, makes no changes and returns `{applied: false}`.
   */
  writePatch?(id: string, patch: ThreadLogPatch): Promise<ThreadLogPatchResult>;
  /** Saves multiple threads in a single bulk transaction when supported by the backend. */
  writeBatch?(
    entries: readonly {id: string; data: ThreadData}[],
  ): Promise<void>;
  /**
   * Replays any leftover running-turn journal into the saved thread on the backend itself, avoiding a full
   * round-trip of the thread over the network.
   */
  recover?(
    id: string,
    options?: {eventsOnly?: boolean},
  ): Promise<ThreadLogRecoverResult>;
  /** A running turn's steps so far, in order. */
  journal(id: string): Promise<JournalEntry[]>;
  /** Saves a running turn's step; it's kept before this resolves. */
  appendJournal(id: string, entry: JournalEntry): Promise<void>;
  clearJournal(id: string): Promise<void>;
  /** Whether another running copy of the app is writing this turn's journal right now. */
  writtenElsewhere(id: string, journal: JournalEntry[]): Promise<boolean>;
  /** Changes whenever the saved thread does, to tell whether another copy of the app saved it. */
  version(id: string): Promise<number>;
  /** Changes whenever the saved thread or its journal does. */
  eventsVersion(id: string): Promise<string>;
  /** Roughly how many bytes the saved thread takes; 0 when it has none. */
  size(id: string): Promise<number>;
  remove(id: string): Promise<void>;
  /** Every thread with a saved conversation or journal, for copying everything out. */
  ids?(): Promise<string[]>;
  /** Every thread that currently has a non-empty running-turn journal, avoiding N+1 checks on startup. */
  journalIds?(): Promise<string[]>;
  /**
   * Reads a thread's saved events, running-turn journal, version and size together in a single round-trip / transaction
   * when supported by the backend.
   */
  readEventsWithMeta?(id: string): Promise<{
    events: CoreEvent[];
    journal: JournalEntry[];
    version: number;
    size: number;
  }>;
  /** Batched `{id, version, events}` summary for every saved thread (`version > 0`), avoiding N+1 full reads. */
  manifestSummary?(): Promise<
    Array<{id: string; version: number; events: number}>
  >;
  /**
   * Acquires or renews an expiring write lease for `owner` on thread `id`. Returns `true` when `owner` holds the lease
   * until `now + ttlMs`, or `false` when another host holds an unexpired lease.
   */
  acquireLease?(
    id: string,
    owner: string,
    ttlMs: number,
    now?: number,
  ): Promise<boolean>;
  /** Releases `owner`'s lease on thread `id` (no-op if another host owns it). */
  releaseLease?(id: string, owner: string): Promise<void>;
  /** Current unexpired lease holder for `id`, or `null` when nobody holds an active lease. */
  leaseOwner?(id: string, now?: number): Promise<string | null>;
  /** Full-text search across saved thread messages (supported by Postgres and RemoteStorage). */
  search?(options: ThreadSearchOptions): Promise<ThreadSearchHit[]>;
  /** Backfills missing `search_text` values on existing `thread_messages` rows (idempotent). */
  backfillSearchText?(batchSize?: number): Promise<number>;
  /** Windowed read of a single 1-based user turn without loading the whole thread (Postgres). */
  readTurnWindow?(
    id: string,
    turn: number,
  ): Promise<{messages: History; totalTurns: number} | null>;
  /** Paged turn summary list directly from Postgres without loading full bodies. */
  listTurnSummaries?(
    id: string,
    offset?: number,
    limit?: number,
  ): Promise<{
    totalTurns: number;
    turns: {turn: number; preview: string; messages: number}[];
  } | null>;
}

/** Each thread's log as `<id>.json`, rewritten whole at the end of a turn, and `<id>.journal.jsonl` while one runs. */
export class FileThreadLog implements ThreadLog {
  private readonly lastJournalSync = new Map<string, number>();

  constructor(readonly dir: string) {}

  async read(id: string): Promise<ThreadData> {
    const path = this.threadFile(id);
    await waitForPath(path);
    let text: string;

    try {
      text = readFileSync(path, 'utf8');
    } catch {
      return {history: [], events: []};
    }

    try {
      const data = JSON.parse(text) as Partial<ThreadData>;

      return {
        history: unpackHistory(data.history ?? []),
        events: data.events ?? [],
      };
    } catch (err) {
      // Never overwrite what can't be read: move it aside, where it can still be rescued by hand.
      const aside = join(this.dir, `${id}.corrupt-${Date.now()}.json`);
      console.error(
        `Thread ${id} couldn't be read (${(err as Error).message}); moved it to ${aside}.`,
      );

      renameSync(path, aside);

      return {history: [], events: []};
    }
  }

  async write(id: string, data: ThreadData): Promise<void> {
    await writeFileAtomicAsync(
      this.threadFile(id),
      JSON.stringify({
        history: packHistory(data.history),
        events: compactEvents(data.events),
      }),
    );
  }

  async journalIds(): Promise<string[]> {
    let entries: string[];

    try {
      entries = readdirSync(this.dir);
    } catch {
      return [];
    }

    const suffix = '.journal.jsonl';
    const ids: string[] = [];

    for (let i = 0; i < entries.length; i++) {
      const name = entries[i]!;
      if (name.endsWith(suffix)) ids.push(name.slice(0, -suffix.length));
    }

    return ids;
  }

  async journal(id: string): Promise<JournalEntry[]> {
    const path = this.journalFile(id);
    await waitForPath(path);
    if (!existsSync(path)) return [];

    return readLines<JournalEntry>(path);
  }

  async appendJournal(id: string, entry: JournalEntry): Promise<void> {
    const now = Date.now();
    const lastSync = this.lastJournalSync.get(id) ?? 0;
    const sync =
      entry.checkpoint !== undefined ||
      now - lastSync >= JOURNAL_SYNC_INTERVAL_MS;

    await appendLinesDurableAsync(
      this.journalFile(id),
      [JSON.stringify({...entry, pid: process.pid})],
      {sync},
    );

    if (sync) this.lastJournalSync.set(id, now);
  }

  async clearJournal(id: string): Promise<void> {
    this.lastJournalSync.delete(id);
    const path = this.journalFile(id);
    await waitForPath(path);
    rmSync(path, {force: true});
  }

  async writtenElsewhere(
    id: string,
    journal: JournalEntry[],
  ): Promise<boolean> {
    const writer = journal.at(-1)?.pid;
    // A recent write is required too, as a process id may have been reused by now.
    const recent =
      Date.now() - fileVersion(this.journalFile(id)) < LIVE_JOURNAL_MS;

    return (
      writer !== undefined &&
      writer !== process.pid &&
      recent &&
      isAlive(writer)
    );
  }

  async version(id: string): Promise<number> {
    return fileVersion(this.threadFile(id));
  }

  async eventsVersion(id: string): Promise<string> {
    return `${fileVersion(this.threadFile(id))}:${fileVersion(this.journalFile(id))}`;
  }

  async size(id: string): Promise<number> {
    try {
      return statSync(this.threadFile(id)).size;
    } catch {
      return 0;
    }
  }

  async ids(): Promise<string[]> {
    let names: string[];

    try {
      names = readdirSync(this.dir);
    } catch {
      return [];
    }

    const ids = names.flatMap(n => {
      if (n.includes('.corrupt-')) return [];
      const m = /^(.+?)(?:\.journal\.jsonl|\.json)$/.exec(n);

      return m ? [m[1]!] : [];
    });

    return [...new Set(ids)].sort();
  }

  async remove(id: string): Promise<void> {
    this.lastJournalSync.delete(id);
    const threadPath = this.threadFile(id);
    const journalPath = this.journalFile(id);
    await Promise.all([waitForPath(threadPath), waitForPath(journalPath)]);
    rmSync(threadPath, {force: true});
    rmSync(journalPath, {force: true});
  }

  private threadFile(id: string): string {
    return join(this.dir, `${id}.json`);
  }

  /** A running turn's steps, one line each, until the turn finishes and the thread's file takes them in. */
  private journalFile(id: string): string {
    return join(this.dir, `${id}.journal.jsonl`);
  }
}

/** What a running call's streamed output keeps in memory. A client shows no more than the end of it. */
const KEPT_OUTPUT = 256 * 1024;

/** By log, what each call's streamed output still holds there: how long it is, and where its oldest chunk is. */
const streamed = new WeakMap<
  CoreEvent[],
  Map<string, {from: number; chars: number}>
>();

/**
 * Adds an event to a thread's log, emptying the chunks of its call that are older than the last KEPT_OUTPUT characters:
 * a long command would otherwise be held whole until its turn ends. The events stay, so sequence numbers and positions
 * in the log don't move.
 */
export function appendEvent(events: CoreEvent[], event: CoreEvent): void {
  events.push(event);
  if (event.type !== 'tool.output') return;

  let calls = streamed.get(events);
  if (!calls) streamed.set(events, (calls = new Map()));
  let call = calls.get(event.callId);
  if (!call)
    calls.set(event.callId, (call = {from: events.length - 1, chars: 0}));
  call.chars += event.chunk.length;

  // The newest chunk stays whole, however long.
  for (; call.from < events.length - 1; call.from++) {
    const old = events[call.from]!;
    if (old.type !== 'tool.output' || old.callId !== event.callId) continue;
    // A chunk goes only once what came after it is enough on its own.
    if (call.chars - old.chunk.length < KEPT_OUTPUT) break;
    call.chars -= old.chunk.length;
    events[call.from] = {...old, chunk: ''};
  }
}

/** Drops streamed tool output that a later `tool.finished` repeats, and merges consecutive text deltas. */
export function compactEvents(events: CoreEvent[]): CoreEvent[] {
  const finished = new Set(
    events.flatMap(e =>
      e.type === 'tool.finished' && e.output !== undefined ? [e.callId] : [],
    ),
  );

  const out: CoreEvent[] = [];

  for (const e of events) {
    if (e.type === 'tool.output' && finished.has(e.callId)) continue;
    const last = out.at(-1);

    if (e.type === 'assistant.delta' && last?.type === 'assistant.delta') {
      // The merged delta takes the last seq it covers: a client that saw it has seen all of it.
      out[out.length - 1] = {...last, text: last.text + e.text, seq: e.seq};
      continue;
    }

    out.push(e);
  }

  return out;
}

/** Whether a process is running, e.g. another copy of the app. */
function isAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);

    return true;
  } catch (err) {
    // EPERM: it exists but belongs to someone else.
    return (err as NodeJS.ErrnoException).code === 'EPERM';
  }
}
