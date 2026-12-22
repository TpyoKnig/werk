import {randomUUID} from 'node:crypto';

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

import {findSecrets} from '../../secret-scan';
import type {DocumentStore, EntryLog} from '../storage';
import {bodyJson} from './pg-helpers';
import {buildOrTsQuery} from './search-text';
import type {Sql, SqlValue} from './sql';

const KEEP_DECIDED = 200;
const DEFAULT_LIMIT = 100;
const MEMORY_DOC = 'memory/memory.json';
const HISTORY_LOG = 'memory/history.jsonl';
const READS_DOC = 'memory/reads.json';
const MIGRATED_META_KEY = 'memories_table_migrated';

interface StoredMemoryBlob {
  version?: number;
  entries?: MemoryEntry[];
  proposals?: MemoryProposal[];
}

function pgTextArray(values: readonly string[]): string {
  return `{${values.map(v => `"${v.replace(/\\/g, '\\\\').replace(/"/g, '\\"')}"`).join(',')}}`;
}

function parseOr<T>(raw: unknown, fallback: T): T {
  if (raw === undefined || raw === null) return fallback;
  if (typeof raw === 'object') return raw as T;
  if (typeof raw !== 'string') return fallback;

  try {
    return (JSON.parse(raw) as T | null) ?? fallback;
  } catch {
    return fallback;
  }
}

/** Builds the searchable text indexed in `memories.search_tsv`. */
function memorySearchText(entry: MemoryEntry): string {
  return [
    entry.topic,
    entry.topic,
    entry.text,
    memoryDetailsText(entry.details),
    entry.artifact ? `${entry.artifact.name}\n${entry.artifact.body}` : '',
  ]
    .filter(Boolean)
    .join('\n');
}

/**
 * Postgres-backed `MemoryStore`: stores explicit long-term memories as individual rows in `memories` and
 * proposals in `memory_proposals` (both scoped by `account_id` + RLS), with a GIN `tsvector` index for full-text
 * search. On first access for an account, idempotently migrates any existing entries/proposals from
 * `documents['memory/memory.json']` into the tables.
 */
export class PgMemoryStore implements MemoryStore {
  private readonly listeners = new Set<() => void>();
  private migrated: Promise<void> | null = null;

  constructor(
    private readonly sql: Sql,
    private readonly docs: DocumentStore,
    private readonly logs: EntryLog,
    private readonly accountId = 'local',
    private readonly knownSecrets: () => Iterable<string> = () => [],
  ) {}

  /**
   * One-time idempotent migration from `documents['memory/memory.json']` into `memories` & `memory_proposals`.
   * Runs under the tenant's `Sql` (so RLS applies cleanly on both local Postgres and Cloud SQL) and records completion in
   * `meta['memories_table_migrated']`. Existing `documents['memory/memory.json']` is left intact for rollback safety.
   */
  async ensureMigrated(): Promise<void> {
    if (!this.migrated) {
      this.migrated = this.runMigration().catch(err => {
        this.migrated = null;
        throw err;
      });
    }

    return this.migrated;
  }

  /** Resets the in-memory migration flag (used after `clearDatabase()`). */
  forget(): void {
    this.migrated = null;
  }

  private async runMigration(): Promise<void> {
    const done = await this.sql.query<{key: string}>(
      'select key from meta where account_id = $1 and key = $2',
      [this.accountId, MIGRATED_META_KEY],
    );

    if (done.length > 0) return;

    const rawDoc = await this.docs.read(MEMORY_DOC);
    const parsed = parseOr<StoredMemoryBlob>(rawDoc, {});
    const entries = Array.isArray(parsed.entries) ? parsed.entries : [];
    const proposals = Array.isArray(parsed.proposals) ? parsed.proposals : [];

    await this.sql.transaction(async tx => {
      for (const entry of entries) {
        if (!entry?.id || !entry.scope) continue;
        await tx.query(
          `insert into memories (
             account_id, id, scope_key, topic, status, pinned, expires, updated_at, data, search_text
           ) values ($1, $2, $3, $4, $5, $6, $7, $8, $9::json, $10)
           on conflict (account_id, id) do nothing`,
          [
            this.accountId,
            entry.id,
            memoryScopeKey(entry.scope),
            entry.topic ?? 'general',
            entry.status ?? 'active',
            Boolean(entry.pinned),
            entry.expires ?? null,
            entry.updatedAt ?? entry.createdAt ?? Date.now(),
            bodyJson(entry),
            memorySearchText(entry),
          ],
        );
      }

      for (const proposal of proposals) {
        if (!proposal?.id || !proposal.scope) continue;
        await tx.query(
          `insert into memory_proposals (
             account_id, id, scope_key, status, created_at, decided_at, data
           ) values ($1, $2, $3, $4, $5, $6, $7::json)
           on conflict (account_id, id) do nothing`,
          [
            this.accountId,
            proposal.id,
            memoryScopeKey(proposal.scope),
            proposal.status ?? 'pending',
            proposal.createdAt ?? Date.now(),
            proposal.decidedAt ?? null,
            bodyJson(proposal),
          ],
        );
      }

      await tx.query(
        `insert into meta (account_id, key, value) values ($1, $2, $3::json)
         on conflict (account_id, key) do update set value = excluded.value`,
        [
          this.accountId,
          MIGRATED_META_KEY,
          JSON.stringify({
            at: Date.now(),
            entries: entries.length,
            proposals: proposals.length,
          }),
        ],
      );
    });
  }

  async find(query: MemoryQuery): Promise<MemoryEntry[]> {
    await this.ensureMigrated();
    const keys = [...new Set(query.scopes.map(memoryScopeKey))];
    if (keys.length === 0) return [];

    const limit = query.limit ?? DEFAULT_LIMIT;
    const now = Date.now();
    const text = (query.text ?? '').trim();
    const activeClause = query.all
      ? ''
      : `and status = 'active' and (expires is null or expires > ${now})`;

    const visibilities = query.visibilities;
    const hasVisFilter = visibilities !== undefined;
    if (hasVisFilter && visibilities.length === 0) return [];

    if (!text) {
      const params: SqlValue[] = [this.accountId, pgTextArray(keys)];
      const visClause = hasVisFilter
        ? `and visibility = any($${params.push(pgTextArray(visibilities!))}::text[])`
        : '';

      const limitParam = params.push(limit);
      const rows = await this.sql.query<{data: MemoryEntry}>(
        `select data from memories
         where account_id = $1
           and scope_key = any($2::text[])
           ${activeClause}
           ${visClause}
         order by pinned desc, updated_at desc
         limit $${limitParam}`,
        params,
      );

      return rows.map(r => r.data);
    }

    const search = async (
      tsExpr: string,
      tsArg: string,
    ): Promise<MemoryEntry[]> => {
      const params: SqlValue[] = [this.accountId, pgTextArray(keys), tsArg];
      const visClause = hasVisFilter
        ? `and m.visibility = any($${params.push(pgTextArray(visibilities!))}::text[])`
        : '';

      const limitParam = params.push(limit);
      const rows = await this.sql.query<{data: MemoryEntry}>(
        `select m.data
         from memories m
         where m.account_id = $1
           and m.scope_key = any($2::text[])
           ${activeClause}
           ${visClause}
           and m.search_tsv @@ ${tsExpr}
         order by ts_rank_cd(m.search_tsv, ${tsExpr}) desc, m.pinned desc, m.updated_at desc
         limit $${limitParam}`,
        params,
      );

      return rows.map(r => r.data);
    };

    const strict = await search("websearch_to_tsquery('english', $3)", text);
    if (strict.length > 0) return strict;

    const orQuery = buildOrTsQuery(text);

    if (!orQuery) {
      // Stop-word-only query: list entries like JsonMemoryStore does.
      const params: SqlValue[] = [this.accountId, pgTextArray(keys)];
      const visClause = hasVisFilter
        ? `and visibility = any($${params.push(pgTextArray(visibilities!))}::text[])`
        : '';

      const limitParam = params.push(limit);
      const rows = await this.sql.query<{data: MemoryEntry}>(
        `select data from memories
         where account_id = $1
           and scope_key = any($2::text[])
           ${activeClause}
           ${visClause}
         order by pinned desc, updated_at desc
         limit $${limitParam}`,
        params,
      );

      return rows.map(r => r.data);
    }

    return search("to_tsquery('english', $3)", orQuery);
  }

  async scopes(): Promise<{scope: MemoryScope; count: number}[]> {
    await this.ensureMigrated();
    const now = Date.now();
    const rows = await this.sql.query<{scope: MemoryScope; cnt: number}>(
      `select
         g.cnt,
         (
           select m2.data->'scope'
           from memories m2
           where m2.account_id = $1
             and m2.scope_key = g.scope_key
             and m2.status = 'active'
             and (m2.expires is null or m2.expires > $2)
           limit 1
         ) as scope
       from (
         select scope_key, count(*)::int as cnt
         from memories
         where account_id = $1
           and status = 'active'
           and (expires is null or expires > $2)
         group by scope_key
       ) g`,
      [this.accountId, now],
    );

    return rows
      .filter(r => r.scope != null)
      .map(r => ({scope: r.scope, count: r.cnt}));
  }

  async reads(): Promise<Record<string, {count: number; lastAt: number}>> {
    return parseOr(await this.docs.read(READS_DOC), {});
  }

  async noteReads(entryIds: readonly string[]): Promise<void> {
    if (entryIds.length === 0) return;
    const reads = await this.reads();
    const now = Date.now();

    for (const id of entryIds) {
      const r = reads[id] ?? {count: 0, lastAt: 0};
      reads[id] = {count: r.count + 1, lastAt: now};
    }

    await this.docs.write(READS_DOC, JSON.stringify(reads));
  }

  async get(entryId: string): Promise<MemoryEntry | undefined> {
    await this.ensureMigrated();
    const rows = await this.sql.query<{data: MemoryEntry}>(
      'select data from memories where account_id = $1 and id = $2',
      [this.accountId, entryId],
    );

    return rows[0]?.data;
  }

  async propose(input: MemoryProposalInput): Promise<MemoryProposal> {
    const parsed = MemoryProposalInput.parse(input);
    await this.ensureMigrated();
    await this.check(parsed.scope, parsed.change);
    const proposal: MemoryProposal = {
      ...parsed,
      id: `mp_${randomUUID()}`,
      createdAt: Date.now(),
      status: 'pending',
    };

    await this.upsertProposal(proposal);
    await this.pruneProposals();
    this.notify();

    return proposal;
  }

  async proposals(
    scopes?: MemoryScope[],
    status: MemoryProposal['status'] = 'pending',
  ): Promise<MemoryProposal[]> {
    await this.ensureMigrated();
    await this.expirePending();

    if (scopes) {
      const keys = [...new Set(scopes.map(memoryScopeKey))];
      if (keys.length === 0) return [];
      const rows = await this.sql.query<{data: MemoryProposal}>(
        `select data from memory_proposals
         where account_id = $1 and status = $3 and scope_key = any($2::text[])
         order by created_at asc`,
        [this.accountId, pgTextArray(keys), status],
      );

      return rows.map(r => r.data);
    }

    const rows = await this.sql.query<{data: MemoryProposal}>(
      `select data from memory_proposals
       where account_id = $1 and status = $2
       order by created_at asc`,
      [this.accountId, status],
    );

    return rows.map(r => r.data);
  }

  async proposal(proposalId: string): Promise<MemoryProposal | undefined> {
    await this.ensureMigrated();
    await this.expirePending();
    const rows = await this.sql.query<{data: MemoryProposal}>(
      'select data from memory_proposals where account_id = $1 and id = $2',
      [this.accountId, proposalId],
    );

    return rows[0]?.data;
  }

  async approve(
    proposalId: string,
    actor: MemoryActor,
    revised?: MemoryChange,
  ): Promise<MemoryEntry | null> {
    await this.ensureMigrated();
    const proposal = await this.pendingProposal(proposalId);
    const change = revised ?? proposal.change;
    const entry = await this.writeEntry(
      proposal.scope,
      change,
      proposal.source,
      proposal.origin,
      actor,
      proposal.reason,
    );

    const updated: MemoryProposal = {
      ...proposal,
      status: 'approved',
      decidedAt: Date.now(),
      ...(revised && {change: revised}),
    };

    await this.upsertProposal(updated);
    await this.pruneProposals();
    this.notify();

    return entry;
  }

  async reject(proposalId: string, because?: string): Promise<void> {
    await this.ensureMigrated();
    const proposal = await this.pendingProposal(proposalId);
    const updated: MemoryProposal = {
      ...proposal,
      status: 'rejected',
      decidedAt: Date.now(),
      ...(because && {rejectedBecause: because}),
    };

    await this.upsertProposal(updated);
    await this.pruneProposals();
    this.notify();
  }

  async apply(
    scope: MemoryScope,
    change: MemoryChange,
    actor: MemoryActor,
    reason?: string,
    source?: string,
    origin: MemoryOrigin = 'user',
  ): Promise<MemoryEntry | null> {
    await this.ensureMigrated();
    const entry = await this.writeEntry(
      scope,
      change,
      source ?? actor,
      origin,
      actor,
      reason,
    );

    this.notify();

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
    await this.ensureMigrated();

    const removed = await this.sql.transaction(async tx => {
      await tx.query(
        'delete from memory_proposals where account_id = $1 and scope_key = $2',
        [this.accountId, key],
      );

      const entries = await tx.query<{id: string}>(
        'delete from memories where account_id = $1 and scope_key = $2 returning id',
        [this.accountId, key],
      );

      // The scope changes() goes by; a removal only has a before snapshot.
      await tx.query(
        `delete from log_entries where account_id = $1 and stream = $2
           and coalesce(entry #> '{after,scope}', entry #> '{before,scope}')::jsonb = $3::jsonb`,
        [this.accountId, HISTORY_LOG, JSON.stringify(scope)],
      );

      return entries.length;
    });

    this.notify();

    return removed;
  }

  async history(entryId: string): Promise<MemoryRevision[]> {
    return (await this.logs.read<MemoryRevision>(HISTORY_LOG)).filter(
      r => r.entryId === entryId,
    );
  }

  async changes(query: MemoryChangesQuery = {}): Promise<MemoryRevision[]> {
    const keys = query.scopes && new Set(query.scopes.map(memoryScopeKey));
    const since = query.since ?? 0;

    return (await this.logs.read<MemoryRevision>(HISTORY_LOG))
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
    await this.ensureMigrated();
    const revision = (await this.history(entryId)).find(
      r => r.version === version,
    );

    if (!revision) throw new Error('That change is not in the history.');

    if (!revision.before) {
      const current = await this.get(entryId);
      if (!current) return null;
      await this.writeEntry(
        current.scope,
        {kind: 'remove', entryId},
        current.source,
        current.origin,
        actor,
        'Undone.',
      );

      this.notify();

      return null;
    }

    return this.revert(entryId, revision.before.version, actor);
  }

  async revert(
    entryId: string,
    version: number,
    actor: MemoryActor,
  ): Promise<MemoryEntry | null> {
    await this.ensureMigrated();
    const revisions = await this.history(entryId);
    const target = revisions.find(r => r.version === version)?.after;
    if (!target)
      throw new Error('That version of the entry is not in its history.');
    this.scan(target.text, target.details, target.artifact?.body);
    const before = (await this.get(entryId)) ?? null;
    const latest = Math.max(...revisions.map(r => r.version));
    const entry: MemoryEntry = {
      ...target,
      version: latest + 1,
      updatedAt: Date.now(),
    };

    await this.record(before, entry, actor, `Reverted to version ${version}.`);
    await this.upsertEntry(entry);
    this.notify();

    return entry;
  }

  async adopt(
    entries: readonly MemoryEntry[],
    reason: string,
  ): Promise<MemoryEntry[]> {
    await this.ensureMigrated();
    const existingRows = await this.sql.query<{id: string}>(
      'select id from memories where account_id = $1',
      [this.accountId],
    );

    const ids = new Set(existingRows.map(r => r.id));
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
      await this.upsertEntry(entry);
      taken.push(entry);
    }

    if (taken.length) this.notify();

    return taken;
  }

  async rescope(
    from: MemoryScope,
    to: MemoryScope,
    reason: string,
  ): Promise<number> {
    await this.ensureMigrated();
    const fromKey = memoryScopeKey(from);
    const toKey = memoryScopeKey(to);
    if (fromKey === toKey) return 0;

    const rows = await this.sql.query<{data: MemoryEntry}>(
      'select data from memories where account_id = $1 and scope_key = $2',
      [this.accountId, fromKey],
    );

    let moved = 0;

    for (const {data: e} of rows) {
      // A move isn't an edit: the entry keeps its date, so it stays where it was in what's shown first.
      const after: MemoryEntry = {...e, scope: to, version: e.version + 1};

      await this.record(e, after, 'user', reason);
      await this.upsertEntry(after);
      moved++;
    }

    const proposalRows = await this.sql.query<{data: MemoryProposal}>(
      `select data from memory_proposals
       where account_id = $1 and status = 'pending' and scope_key = $2`,
      [this.accountId, fromKey],
    );

    for (const {data: p} of proposalRows) {
      await this.upsertProposal({...p, scope: to});
    }

    if (moved) this.notify();

    return moved;
  }

  /** Exports all rows in `memories` & `memory_proposals` as a legacy JSON blob (for `database → files` copy). */
  async exportSnapshot(): Promise<string> {
    await this.ensureMigrated();
    const [entryRows, proposalRows] = await Promise.all([
      this.sql.query<{data: MemoryEntry}>(
        'select data from memories where account_id = $1 order by updated_at asc',
        [this.accountId],
      ),
      this.sql.query<{data: MemoryProposal}>(
        'select data from memory_proposals where account_id = $1 order by created_at asc',
        [this.accountId],
      ),
    ]);

    return JSON.stringify(
      {
        version: 2,
        entries: entryRows.map(r => r.data),
        proposals: proposalRows.map(r => r.data),
      },
      null,
      2,
    );
  }

  watch(listener: () => void): () => void {
    this.listeners.add(listener);

    return () => this.listeners.delete(listener);
  }

  private notify(): void {
    for (const listener of this.listeners) {
      try {
        listener();
      } catch (err) {
        console.error('Memory listener failed:', err);
      }
    }
  }

  private async check(scope: MemoryScope, change: MemoryChange): Promise<void> {
    if (change.kind === 'add') {
      this.scan(
        change.fields.text,
        change.fields.details,
        change.fields.artifact?.body,
      );
    } else {
      await this.entryIn(scope, change.entryId);
    }

    if (change.kind === 'update') {
      this.scan(
        change.fields.text ?? '',
        change.fields.details,
        change.fields.artifact?.body,
      );
    }
  }

  private async entryIn(
    scope: MemoryScope,
    entryId: string,
  ): Promise<MemoryEntry> {
    const entry = await this.get(entryId);
    if (!entry || memoryScopeKey(entry.scope) !== memoryScopeKey(scope))
      throw new Error('Memory entry not found.');

    return entry;
  }

  private async pendingProposal(proposalId: string): Promise<MemoryProposal> {
    const rows = await this.sql.query<{data: MemoryProposal}>(
      'select data from memory_proposals where account_id = $1 and id = $2',
      [this.accountId, proposalId],
    );

    const proposal = rows[0]?.data;
    if (!proposal || proposal.status !== 'pending')
      throw new Error('That proposal was already decided or no longer exists.');

    return proposal;
  }

  private async writeEntry(
    scope: MemoryScope,
    change: MemoryChange,
    source: string,
    origin: MemoryOrigin,
    actor: MemoryActor,
    reason?: string,
  ): Promise<MemoryEntry | null> {
    await this.check(scope, change);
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
      await this.upsertEntry(entry);

      return entry;
    }

    const before = await this.entryIn(scope, change.entryId);

    if (change.kind === 'remove') {
      await this.record(before, null, actor, reason);
      await this.sql.query(
        'delete from memories where account_id = $1 and id = $2',
        [this.accountId, before.id],
      );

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
    await this.upsertEntry(after);

    return after;
  }

  private async upsertEntry(entry: MemoryEntry): Promise<void> {
    const defaultVisibility =
      entry.scope.kind === 'org'
        ? 'org'
        : entry.scope.kind === 'team'
          ? `team:${entry.scope.teamId}`
          : 'private';

    await this.sql.query(
      `insert into memories (
         account_id, id, scope_key, topic, status, pinned, expires, updated_at, data, search_text,
         visibility, author_id, source_url, occurred_at, superseded_by
       ) values ($1, $2, $3, $4, $5, $6, $7, $8, $9::json, $10, $11, $12, $13, $14, $15)
       on conflict (account_id, id) do update set
         scope_key = excluded.scope_key,
         topic = excluded.topic,
         status = excluded.status,
         pinned = excluded.pinned,
         expires = excluded.expires,
         updated_at = excluded.updated_at,
         data = excluded.data,
         search_text = excluded.search_text,
         visibility = excluded.visibility,
         author_id = excluded.author_id,
         source_url = excluded.source_url,
         occurred_at = excluded.occurred_at,
         superseded_by = excluded.superseded_by`,
      [
        this.accountId,
        entry.id,
        memoryScopeKey(entry.scope),
        entry.topic ?? 'general',
        entry.status,
        Boolean(entry.pinned),
        entry.expires ?? null,
        entry.updatedAt,
        bodyJson(entry),
        memorySearchText(entry),
        entry.visibility ?? defaultVisibility,
        entry.authorId ?? null,
        entry.sourceUrl ?? null,
        entry.occurredAt ?? null,
        entry.supersededBy ?? null,
      ] as SqlValue[],
    );
  }

  private async upsertProposal(proposal: MemoryProposal): Promise<void> {
    await this.sql.query(
      `insert into memory_proposals (
         account_id, id, scope_key, status, created_at, decided_at, data
       ) values ($1, $2, $3, $4, $5, $6, $7::json)
       on conflict (account_id, id) do update set
         scope_key = excluded.scope_key,
         status = excluded.status,
         decided_at = excluded.decided_at,
         data = excluded.data`,
      [
        this.accountId,
        proposal.id,
        memoryScopeKey(proposal.scope),
        proposal.status,
        proposal.createdAt,
        proposal.decidedAt ?? null,
        bodyJson(proposal),
      ] as SqlValue[],
    );
  }

  private async expirePending(now = Date.now()): Promise<void> {
    const cutoff = now - PROPOSAL_TTL_MS;
    const rows = await this.sql.query<{data: MemoryProposal}>(
      `select data from memory_proposals
       where account_id = $1 and status = 'pending' and created_at < $2`,
      [this.accountId, cutoff],
    );

    for (const {data: p} of rows) {
      await this.upsertProposal({...p, status: 'expired', decidedAt: now});
    }
  }

  private async pruneProposals(): Promise<void> {
    await this.sql.query(
      `delete from memory_proposals
       where account_id = $1
         and status <> 'pending'
         and id in (
           select id from memory_proposals
           where account_id = $1 and status <> 'pending'
           order by coalesce(decided_at, created_at) desc
           offset $2
         )`,
      [this.accountId, KEEP_DECIDED],
    );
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
      version: after ? after.version : entry.version + 1,
      before,
      after,
      actor,
      ...(reason ? {reason} : {}),
      at: Date.now(),
    };

    await this.logs.append(HISTORY_LOG, [revision]);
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
}
