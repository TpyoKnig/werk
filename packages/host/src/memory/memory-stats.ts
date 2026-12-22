import type {
  MemoryEntry,
  MemoryProposal,
  MemoryRevision,
  MemoryScope,
  MemoryStore,
} from '@n8n-werk/protocol';
import {memoryScopeKey} from '@n8n-werk/protocol';
import type {TelemetryEventMap} from '@n8n-werk/telemetry';

/**
 * How memory is doing, from its own history: what got saved, what dreaming checked or corrected, and what the user
 * undid. Undos and corrections are the signal that saving went wrong; a quiet inbox and few undos mean it works.
 */
export interface MemoryStats {
  since: number;
  /** Entries added, by who: the user, a thread (the agent or the watch) or dreaming. */
  saved: {user: number; thread: number; dream: number};
  /** Entries dreaming checked against their source thread and found to hold. */
  confirmed: number;
  /** Entries dreaming corrected or marked stale after checking them. */
  corrected: number;
  /** Changes the user undid or reverted: each one is a save that shouldn't have happened. */
  undone: number;
  /** Entries the user removed or edited themselves. */
  userEdits: number;
  proposals: {
    pending: number;
    approved: number;
    rejected: number;
    expired: number;
  };
  /** Active entries, and how many of them have been checked against their source. */
  entries: {active: number; checked: number; goals: number; core: number};
}

const who = (actor: MemoryRevision['actor']) =>
  actor === 'user' ? 'user' : actor.startsWith('dream:') ? 'dream' : 'thread';

function memoryStats(
  revisions: readonly MemoryRevision[],
  proposals: readonly MemoryProposal[],
  entries: readonly {
    status: string;
    checkedAt?: number;
    kind?: string;
    core?: boolean;
  }[],
  since = 0,
): MemoryStats {
  const stats: MemoryStats = {
    since,
    saved: {user: 0, thread: 0, dream: 0},
    confirmed: 0,
    corrected: 0,
    undone: 0,
    userEdits: 0,
    proposals: {pending: 0, approved: 0, rejected: 0, expired: 0},
    entries: {active: 0, checked: 0, goals: 0, core: 0},
  };

  for (const r of revisions) {
    if (r.at < since) continue;
    const reason = r.reason ?? '';

    if (/^(Reverted|Undone)/.test(reason)) stats.undone++;
    else if (!r.before && r.after) stats.saved[who(r.actor)]++;
    else if (who(r.actor) === 'dream' && reason.startsWith('Checked against'))
      stats.confirmed++;
    else if (
      who(r.actor) === 'dream' &&
      /^Its thread (shows|doesn't)/.test(reason)
    )
      stats.corrected++;
    else if (r.actor === 'user') stats.userEdits++;
  }

  for (const p of proposals)
    if (p.status === 'pending' || p.createdAt >= since)
      stats.proposals[p.status]++;

  for (const e of entries) {
    if (e.status !== 'active') continue;
    stats.entries.active++;
    if (e.checkedAt) stats.entries.checked++;
    if (e.kind === 'goal') stats.entries.goals++;
    if (e.core) stats.entries.core++;
  }

  return stats;
}

/** The stats for some scopes, read from a store. Pending proposals only; the store doesn't list decided ones. */
export async function readMemoryStats(
  store: MemoryStore,
  scopes: MemoryScope[],
  since = 0,
): Promise<MemoryStats> {
  const keys = new Set(scopes.map(memoryScopeKey));
  const [revisions, proposals, entries] = await Promise.all([
    store.changes({since, scopes, limit: 500}),
    store.proposals(scopes),
    scopes.length
      ? store.find({scopes: scopes.slice(0, 10), all: true, limit: 500})
      : Promise.resolve([]),
  ]);

  return memoryStats(
    revisions,
    proposals,
    entries.filter(e => keys.has(memoryScopeKey(e.scope))),
    since,
  );
}

/**
 * Computes a metadata-only telemetry snapshot of all memories in the store: counts by status,
 * scope kind, and creator (user, agent, tool, dream, other). Never includes entry text, topics,
 * queries, or project/system names.
 */
export async function buildMemorySnapshot(
  store: MemoryStore,
): Promise<TelemetryEventMap['memory_snapshot']> {
  const scopes = (await store.scopes()).map(s => s.scope);
  const snapshot: TelemetryEventMap['memory_snapshot'] = {
    active_count: 0,
    stale_count: 0,
    pending_proposals: 0,
    by_scope_user: 0,
    by_scope_project: 0,
    by_scope_system: 0,
    by_scope_other: 0,
    created_by_user: 0,
    created_by_agent: 0,
    created_by_tool: 0,
    created_by_dream: 0,
    created_by_other: 0,
    core_count: 0,
    goal_count: 0,
  };

  if (scopes.length === 0) return snapshot;

  const entries: MemoryEntry[] = [];
  const proposals: MemoryProposal[] = [];

  // Store queries accept up to 10 scopes per call.
  for (let i = 0; i < scopes.length; i += 10) {
    const chunk = scopes.slice(i, i + 10);
    const [chunkEntries, chunkProposals] = await Promise.all([
      store.find({scopes: chunk, all: true, limit: 500}),
      store.proposals(chunk),
    ]);

    entries.push(...chunkEntries);
    proposals.push(...chunkProposals);
  }

  for (const p of proposals) {
    if (p.status === 'pending') snapshot.pending_proposals++;
  }

  for (const e of entries) {
    if (e.status !== 'active') {
      snapshot.stale_count++;
      continue;
    }

    snapshot.active_count++;
    if (e.core) snapshot.core_count++;
    if (e.kind === 'goal') snapshot.goal_count++;

    if (e.scope.kind === 'user') snapshot.by_scope_user++;
    else if (
      e.scope.kind === 'project' ||
      e.scope.kind === 'repo' ||
      e.scope.kind === 'group'
    )
      snapshot.by_scope_project++;
    else if (e.scope.kind === 'system') snapshot.by_scope_system++;
    else snapshot.by_scope_other++;

    if (e.source === 'user') snapshot.created_by_user++;
    else if (e.source.startsWith('dream:')) snapshot.created_by_dream++;
    else if (e.origin === 'tool') snapshot.created_by_tool++;
    else if (e.source.startsWith('thread:') || e.origin === 'agent')
      snapshot.created_by_agent++;
    else snapshot.created_by_other++;
  }

  return snapshot;
}
