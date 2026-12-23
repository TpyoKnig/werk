import {randomUUID} from 'node:crypto';

import {rankBM25, searchWords} from '@n8n-werk/core';
import {
  type MemoryActor,
  type MemoryChange,
  type MemoryChangesQuery,
  type MemoryDetail,
  memoryDetailsText,
  type MemoryEntry,
  type MemoryOrigin,
  type MemoryProposal,
  MemoryProposalInput,
  type MemoryQuery,
  type MemoryRevision,
  type MemoryScope,
  memoryScopeKey,
  MemorySecretError,
  type MemoryStore,
  memoryWriter,
  PROJECT_MEMORY_TOPIC,
  PROPOSAL_TTL_MS,
} from '@n8n-werk/protocol';

import {FileDocuments, FileEntryLog} from '../data/file-documents';
import type {DocumentStore, EntryLog} from '../data/storage';
import type {HostEnv} from '../env';
import {findSecrets} from '../secret-scan';

interface StoredMemory {
  version: number;
  entries: MemoryEntry[];
  proposals: MemoryProposal[];
}

/**
 * 1: proposals were the only way in, so the agent's suggestions piled up. 2: the agent's changes save directly and
 * can be undone; its suggestions still pending from version 1 are expired on load.
 */
const VERSION = 2;
/** Decided proposals kept, newest first, so the Memory view can show what was recently approved or turned down. */
const KEEP_DECIDED = 200;
const DEFAULT_LIMIT = 100;
/** Where memory is kept, by name in the data folder. */
const MEMORY = 'memory/memory.json';
const HISTORY = 'memory/history.jsonl';
const READS = 'memory/reads.json';

/** A document's JSON, or `fallback` when there's none or it won't parse. */
function parseOr<T>(text: string | undefined, fallback: T): T {
  if (text === undefined) return fallback;

  try {
    return (JSON.parse(text) as T | null) ?? fallback;
  } catch (err) {
    console.warn('[memory] unreadable document:', err);

    return fallback;
  }
}

const empty = (): StoredMemory => ({
  version: VERSION,
  entries: [],
  proposals: [],
});

/**
 * Long-term memory in the host's data folder: the entries and proposals in `memory/memory.json`, rewritten atomically
 * like settings, and every change to an entry appended to `memory/history.jsonl`. Another running copy of the app's
 * writes are picked up before every call. A cloud host implements the same `MemoryStore` on a database.
 */
export class JsonMemoryStore implements MemoryStore {
  private readonly docs: DocumentStore;
  private readonly logs: EntryLog;
  private data: StoredMemory = empty();
  private version = 0;
  private readonly listeners = new Set<() => void>();

  constructor(
    env: Pick<HostEnv, 'dataDir'>,
    /** Values the host keeps secret, such as saved API keys, refused wherever they appear. */
    private readonly knownSecrets: () => Iterable<string> = () => [],
    /** Where memory is kept; files in the data folder when absent. */
    storage?: {documents: DocumentStore; logs: EntryLog},
  ) {
    this.docs = storage?.documents ?? new FileDocuments(env.dataDir);
    this.logs = storage?.logs ?? new FileEntryLog(env.dataDir);
  }

  async find(query: MemoryQuery): Promise<MemoryEntry[]> {
    await this.refresh();
    const keys = new Set(query.scopes.map(memoryScopeKey));
    const text = query.text ?? '';
    const now = Date.now();

    // Pinned first, then newest: the order without a search, and the tie-break within one.
    const entries = this.data.entries
      .filter(e => keys.has(memoryScopeKey(e.scope)))
      .filter(
        e =>
          query.all ||
          (e.status === 'active' && !(e.expires && e.expires <= now)),
      )
      .sort(
        (a, b) =>
          Number(!!b.pinned) - Number(!!a.pinned) || b.updatedAt - a.updatedAt,
      );

    // A search ranks by BM25 over the text, with the topic counting twice. Text of only stop words lists everything.
    const found =
      searchWords(text).length > 0
        ? rankBM25(text, entries, e => [
            {text: e.topic, weight: 2},
            {text: e.text},
            {text: memoryDetailsText(e.details)},
            {
              text: e.artifact ? `${e.artifact.name}\n${e.artifact.body}` : '',
            },
          ])
        : entries;

    return found.slice(0, query.limit ?? DEFAULT_LIMIT);
  }

  async scopes(): Promise<{scope: MemoryScope; count: number}[]> {
    await this.refresh();
    const now = Date.now();
    const counts = new Map<string, {scope: MemoryScope; count: number}>();

    for (const e of this.data.entries) {
      if (e.status !== 'active' || (e.expires && e.expires <= now)) continue;
      const key = memoryScopeKey(e.scope);
      const seen = counts.get(key) ?? {scope: e.scope, count: 0};
      seen.count++;
      counts.set(key, seen);
    }

    return [...counts.values()];
  }

  async reads(): Promise<Record<string, {count: number; lastAt: number}>> {
    return parseOr(await this.docs.read(READS), {});
  }

  async noteReads(entryIds: readonly string[]): Promise<void> {
    if (entryIds.length === 0) return;
    const reads = await this.reads();
    const now = Date.now();

    for (const id of entryIds) {
      const r = reads[id] ?? {count: 0, lastAt: 0};
      reads[id] = {count: r.count + 1, lastAt: now};
    }

    await this.docs.write(READS, JSON.stringify(reads));
  }

  async get(entryId: string): Promise<MemoryEntry | undefined> {
    await this.refresh();

    return this.data.entries.find(e => e.id === entryId);
  }

  async propose(input: MemoryProposalInput): Promise<MemoryProposal> {
    const parsed = MemoryProposalInput.parse(input);
    await this.refresh();
    this.check(parsed.scope, parsed.change);
    const proposal: MemoryProposal = {
      ...parsed,
      id: `mp_${randomUUID()}`,
      createdAt: Date.now(),
      status: 'pending',
    };

    this.data.proposals.push(proposal);
    await this.save();

    return proposal;
  }

  async proposals(
    scopes?: MemoryScope[],
    status: MemoryProposal['status'] = 'pending',
  ): Promise<MemoryProposal[]> {
    await this.refresh();
    if (this.expire()) await this.save();
    const keys = scopes && new Set(scopes.map(memoryScopeKey));

    return this.data.proposals.filter(
      p => p.status === status && (!keys || keys.has(memoryScopeKey(p.scope))),
    );
  }

  async proposal(proposalId: string): Promise<MemoryProposal | undefined> {
    await this.refresh();
    if (this.expire()) await this.save();

    return this.data.proposals.find(p => p.id === proposalId);
  }

  async approve(
    proposalId: string,
    actor: MemoryActor,
    revised?: MemoryChange,
  ): Promise<MemoryEntry | null> {
    await this.refresh();
    const proposal = this.pending(proposalId);
    const change = revised ?? proposal.change;
    const entry = await this.write(
      proposal.scope,
      change,
      proposal.source,
      proposal.origin,
      actor,
      proposal.reason,
    );

    proposal.status = 'approved';
    proposal.decidedAt = Date.now();
    if (revised) proposal.change = revised;
    await this.save();

    return entry;
  }

  async reject(proposalId: string, because?: string): Promise<void> {
    await this.refresh();
    const proposal = this.pending(proposalId);
    proposal.status = 'rejected';
    proposal.decidedAt = Date.now();
    if (because) proposal.rejectedBecause = because;
    await this.save();
  }

  async apply(
    scope: MemoryScope,
    change: MemoryChange,
    actor: MemoryActor,
    reason?: string,
    source?: string,
    origin: MemoryOrigin = 'user',
  ): Promise<MemoryEntry | null> {
    await this.refresh();
    const entry = await this.write(
      scope,
      change,
      source ?? actor,
      origin,
      actor,
      reason,
    );

    await this.save();

    return entry;
  }

  /**
   * Removes a named project's entries and pending proposals for good, with their history, so nothing of it can be
   * undone back. Returns how many entries it removed.
   */
  async deleteGroupMemory(scope: MemoryScope): Promise<number> {
    if (scope.kind !== 'group')
      throw new Error("Only a named project's memory can be deleted.");
    const key = memoryScopeKey(scope);
    const inScope = (e: MemoryEntry | null) =>
      e !== null && memoryScopeKey(e.scope) === key;

    const history = await this.logs.read<MemoryRevision>(HISTORY);
    const kept = history.filter(r => !inScope(r.after ?? r.before));
    if (kept.length !== history.length) await this.logs.replace(HISTORY, kept);

    await this.refresh();
    const entries = this.data.entries.filter(e => !inScope(e));
    const removed = this.data.entries.length - entries.length;
    const proposals = this.data.proposals.filter(
      p => memoryScopeKey(p.scope) !== key,
    );

    if (removed || proposals.length !== this.data.proposals.length) {
      this.data = {...this.data, entries, proposals};
      await this.save();
    }

    return removed;
  }

  async history(entryId: string): Promise<MemoryRevision[]> {
    return (await this.logs.read<MemoryRevision>(HISTORY)).filter(
      r => r.entryId === entryId,
    );
  }

  async changes(query: MemoryChangesQuery = {}): Promise<MemoryRevision[]> {
    const keys = query.scopes && new Set(query.scopes.map(memoryScopeKey));
    const since = query.since ?? 0;

    return (await this.logs.read<MemoryRevision>(HISTORY))
      .filter(r => r.at >= since)
      .filter(r => !query.actor || r.actor === query.actor)
      .filter(r => {
        const e = r.after ?? r.before;

        return !keys || (e !== null && keys.has(memoryScopeKey(e.scope)));
      })
      .reverse()
      .slice(0, query.limit ?? DEFAULT_LIMIT);
  }

  async undo(
    entryId: string,
    version: number,
    actor: MemoryActor,
  ): Promise<MemoryEntry | null> {
    await this.refresh();
    const revision = (await this.history(entryId)).find(
      r => r.version === version,
    );

    if (!revision) throw new Error('That change is not in the history.');

    // Undoing an add removes the entry; undoing a change or removal puts back the version before it.
    if (!revision.before) {
      const current = this.data.entries.find(e => e.id === entryId);
      if (!current) return null;
      await this.write(
        current.scope,
        {kind: 'remove', entryId},
        current.source,
        current.origin,
        actor,
        'Undone.',
      );

      await this.save();

      return null;
    }

    return this.revert(entryId, revision.before.version, actor);
  }

  async revert(
    entryId: string,
    version: number,
    actor: MemoryActor,
  ): Promise<MemoryEntry | null> {
    await this.refresh();
    const revisions = await this.history(entryId);
    const target = revisions.find(r => r.version === version)?.after;
    if (!target)
      throw new Error('That version of the entry is not in its history.');
    this.scan(target.text, target.details);
    const before = this.data.entries.find(e => e.id === entryId) ?? null;
    const latest = Math.max(...revisions.map(r => r.version));
    const entry: MemoryEntry = {
      ...target,
      version: latest + 1,
      updatedAt: Date.now(),
    };

    await this.record(before, entry, actor, `Reverted to version ${version}.`);
    this.data.entries = [
      ...this.data.entries.filter(e => e.id !== entryId),
      entry,
    ];

    await this.save();

    return entry;
  }

  /**
   * Takes in entries from another copy of the store (an earlier data folder) as they were: ids, dates and status kept,
   * each recorded in the history. Entries whose id is already here, or that look like they hold a secret, are left
   * out. Returns the ones taken in.
   */
  async adopt(
    entries: readonly MemoryEntry[],
    reason: string,
  ): Promise<MemoryEntry[]> {
    await this.refresh();
    const ids = new Set(this.data.entries.map(e => e.id));
    const taken: MemoryEntry[] = [];

    for (const entry of entries) {
      if (ids.has(entry.id)) continue;

      try {
        this.scan(entry.text, entry.details, entry.artifact?.body);
      } catch {
        continue;
      }

      ids.add(entry.id);
      await this.record(null, entry, 'user', reason);
      this.data.entries.push(entry);
      taken.push(entry);
    }

    if (taken.length) await this.save();

    return taken;
  }

  /**
   * Moves every entry of one scope to another, e.g. when a repository's remote changed and its memory would
   * otherwise be left where no project reads it. Returns how many moved.
   */
  async rescope(
    from: MemoryScope,
    to: MemoryScope,
    reason: string,
  ): Promise<number> {
    await this.refresh();
    const key = memoryScopeKey(from);
    if (key === memoryScopeKey(to)) return 0;
    let moved = 0;

    const next: MemoryEntry[] = [];

    for (const e of this.data.entries) {
      if (memoryScopeKey(e.scope) !== key) {
        next.push(e);
        continue;
      }

      // A move isn't an edit: the entry keeps its date, so it stays where it was in what's shown first.
      const after = {...e, scope: to, version: e.version + 1};
      await this.record(e, after, 'user', reason);
      moved++;
      next.push(after);
    }

    this.data.entries = next;

    for (const p of this.data.proposals)
      if (p.status === 'pending' && memoryScopeKey(p.scope) === key)
        p.scope = to;

    if (moved) await this.save();

    return moved;
  }

  /** Validates a change against the current entries without making it. */
  private check(scope: MemoryScope, change: MemoryChange): void {
    if (change.kind === 'add')
      this.scan(
        change.fields.text,
        change.fields.details,
        change.fields.artifact?.body,
      );
    else this.entryIn(scope, change.entryId);
    if (change.kind === 'update')
      this.scan(
        change.fields.text ?? '',
        change.fields.details,
        change.fields.artifact?.body,
      );
  }

  /** Makes a change in memory and records it in the history; the caller saves. */
  private async write(
    scope: MemoryScope,
    change: MemoryChange,
    source: string,
    origin: MemoryOrigin,
    actor: MemoryActor,
    reason?: string,
  ): Promise<MemoryEntry | null> {
    this.check(scope, change);
    const now = Date.now();

    if (change.kind === 'add') {
      const entry: MemoryEntry = {
        ...change.fields,
        // A named project's memory has no topics.
        topic:
          scope.kind === 'group'
            ? PROJECT_MEMORY_TOPIC
            : (change.fields.topic ?? 'general'),
        id: `m_${randomUUID()}`,
        scope,
        source,
        origin,
        writer: memoryWriter(change.fields, actor, now),
        status: 'active',
        createdAt: now,
        updatedAt: now,
        version: 1,
      };

      await this.record(null, entry, actor, reason);
      this.data.entries.push(entry);

      return entry;
    }

    const before = this.entryIn(scope, change.entryId);

    if (change.kind === 'remove') {
      await this.record(before, null, actor, reason);
      this.data.entries = this.data.entries.filter(e => e.id !== before.id);

      return null;
    }

    const after: MemoryEntry = {
      ...before,
      ...change.fields,
      writer: memoryWriter(change.fields, actor, now, before),
      topic:
        scope.kind === 'group'
          ? before.topic
          : (change.fields.topic ?? before.topic),
      status: change.status ?? before.status,
      updatedAt: now,
      version: before.version + 1,
    };

    await this.record(before, after, actor, reason);
    this.data.entries = this.data.entries.map(e =>
      e.id === after.id ? after : e,
    );

    return after;
  }

  private async record(
    before: MemoryEntry | null,
    after: MemoryEntry | null,
    actor: MemoryActor,
    reason?: string,
  ): Promise<void> {
    const entry = after ?? before;
    if (!entry) return;
    const revision: MemoryRevision = {
      entryId: entry.id,
      // A removal is a change of its own, one past the version removed.
      version: after ? after.version : entry.version + 1,
      before,
      after,
      actor,
      ...(reason ? {reason} : {}),
      at: Date.now(),
    };

    await this.logs.append(HISTORY, [revision]);
  }

  private scan(
    text: string,
    details?: readonly MemoryDetail[],
    artifact?: string,
  ): void {
    const kinds = findSecrets(
      [text, memoryDetailsText(details), artifact].filter(Boolean).join('\n'),
      this.knownSecrets(),
    );

    if (kinds.length) throw new MemorySecretError(kinds);
  }

  private entryIn(scope: MemoryScope, entryId: string): MemoryEntry {
    const entry = this.data.entries.find(e => e.id === entryId);
    if (!entry || memoryScopeKey(entry.scope) !== memoryScopeKey(scope))
      throw new Error('Memory entry not found.');

    return entry;
  }

  private pending(proposalId: string): MemoryProposal {
    const proposal = this.data.proposals.find(p => p.id === proposalId);
    if (!proposal || proposal.status !== 'pending')
      throw new Error('That proposal was already decided or no longer exists.');

    return proposal;
  }

  private async refresh(): Promise<void> {
    if ((await this.docs.version(MEMORY)) !== this.version) await this.load();
  }

  private async load(): Promise<void> {
    this.version = await this.docs.version(MEMORY);

    this.data = {
      ...empty(),
      ...parseOr<Partial<StoredMemory>>(await this.docs.read(MEMORY), {}),
    };

    if (this.data.version < VERSION) {
      const now = Date.now();

      for (const p of this.data.proposals)
        if (p.status === 'pending' && p.origin !== 'user') {
          p.status = 'expired';
          p.decidedAt = now;
        }

      this.data.version = VERSION;
      await this.save();
    }
  }

  /** Drops pending proposals nobody answered within `PROPOSAL_TTL_MS`; true when any went. */
  private expire(now = Date.now()): boolean {
    let changed = false;

    for (const p of this.data.proposals)
      if (p.status === 'pending' && now - p.createdAt > PROPOSAL_TTL_MS) {
        p.status = 'expired';
        p.decidedAt = now;
        changed = true;
      }

    return changed;
  }

  private async save(): Promise<void> {
    this.expire();
    const pending = this.data.proposals.filter(p => p.status === 'pending');
    const decided = this.data.proposals
      .filter(p => p.status !== 'pending')
      .sort((a, b) => (b.decidedAt ?? 0) - (a.decidedAt ?? 0))
      .slice(0, KEEP_DECIDED);

    this.data.proposals = [...pending, ...decided];
    await this.docs.write(MEMORY, JSON.stringify(this.data, null, 2));
    this.version = await this.docs.version(MEMORY);

    for (const listener of this.listeners) {
      try {
        listener();
      } catch (err) {
        console.error('Memory listener failed:', err);
      }
    }
  }

  watch(listener: () => void): () => void {
    this.listeners.add(listener);

    return () => this.listeners.delete(listener);
  }
}
