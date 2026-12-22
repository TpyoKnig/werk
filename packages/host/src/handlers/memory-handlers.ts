import {latestObservation} from '@n8n-werk/core';
import {
  type MemoryLearned,
  type MemoryScope,
  memoryScopeKey,
} from '@n8n-werk/protocol';

import type {AppContext} from '../app-context';
import type {Handlers} from '../dispatcher';
import {projectsEnabled} from '../issues/projects-flag';
import {
  groupMemoryScopes,
  projectMemoryScopes,
  staleGroupProposal,
} from '../memory/long-term-memory';

type MemoryHandlers = Pick<
  Handlers,
  | 'memoryFind'
  | 'memoryScopes'
  | 'memoryProposals'
  | 'memoryProposal'
  | 'memoryApprove'
  | 'memoryReject'
  | 'memoryApply'
  | 'memoryHistory'
  | 'memoryRevert'
  | 'memoryLearned'
  | 'memoryUndo'
  | 'memoryNotRelevant'
  | 'memoryThreadNotes'
  | 'memoryCleanup'
>;

/** Long-term memory as the Memory view sees it. Every change made here is the user's own. */
export function memoryHandlers(
  ctx: Pick<
    AppContext,
    | 'memory'
    | 'dreamer'
    | 'memoryWatch'
    | 'store'
    | 'threads'
    | 'telemetry'
    | 'settings'
  >,
): MemoryHandlers {
  const {memory} = ctx;
  // Each thread's latest notes by its file's version; the text is all that's kept, not the history.
  const notes = new Map<string, {version: number; text: string | null}>();

  return {
    memoryFind: query => memory.find(query),
    memoryScopes: () => memory.scopes(),
    memoryProposals: scopes => memory.proposals(scopes),
    memoryProposal: async id => {
      const proposal = await memory.proposal(id);
      if (!proposal) return null;
      const {scope, change} = proposal;
      // Asked for what is decided too, so a card can say why one was turned down for the user.
      const stale =
        proposal.status === 'approved'
          ? undefined
          : (proposal.rejectedBecause ??
            (proposal.status === 'pending'
              ? staleGroupProposal(ctx.store, proposal, projectsEnabled(ctx))
              : undefined));

      const projectName =
        scope.kind === 'group'
          ? ctx.store
              .project(scope.projectId)
              ?.groups?.find(g => g.id === scope.groupId)?.name
          : undefined;

      const current =
        change.kind === 'add'
          ? undefined
          : (await memory.get(change.entryId))?.text;

      return {
        proposal,
        ...(projectName && {projectName}),
        ...(stale && {stale}),
        ...(current && {current}),
      };
    },
    memoryApprove: async (id, revised) => {
      // A change to a named project's memory may have waited while its thread moved on, or the project was deleted.
      const proposal = (await memory.proposals()).find(p => p.id === id);
      const stale =
        proposal &&
        staleGroupProposal(ctx.store, proposal, projectsEnabled(ctx));

      if (stale) {
        await memory.reject(id, stale);

        throw new Error(`Not saved: ${stale}`);
      }

      const entry = await memory.approve(id, 'user', revised);
      ctx.memoryWatch.feedback(id, true, entry?.id);
      ctx.telemetry.track('memory_proposal_responded', {decision: 'approve'});

      if (entry) {
        ctx.telemetry.track('memory_updated', {
          action: entry.version === 1 ? 'remember' : 'update',
          source: 'user',
          scope_kind: entry.scope.kind,
        });
      }

      return entry;
    },
    memoryReject: async id => {
      await memory.reject(id);
      // Memory watch learns from it: the text isn't suggested again, and a source rejected often is paused.
      ctx.memoryWatch.feedback(id, false);
      ctx.telemetry.track('memory_proposal_responded', {decision: 'reject'});
    },
    memoryApply: async (scope, change, source) => {
      // Removing an entry by hand says it shouldn't have been learned: memory watch won't suggest it again.
      const removed =
        change.kind === 'remove' ? await memory.get(change.entryId) : undefined;

      const entry = await memory.apply(
        scope,
        change,
        'user',
        undefined,
        source,
      );

      ctx.telemetry.track('memory_updated', {
        action:
          change.kind === 'add'
            ? 'remember'
            : change.kind === 'remove'
              ? 'forget'
              : 'update',
        source: 'user',
        scope_kind: scope.kind,
      });

      if (removed) ctx.memoryWatch.removedByUser(removed);

      return entry;
    },
    memoryHistory: id => memory.history(id),
    memoryRevert: async (id, version) => {
      const entry = await memory.revert(id, version, 'user');
      ctx.telemetry.track('memory_proposal_responded', {decision: 'revert'});

      return entry;
    },
    memoryLearned: async threadId => {
      const changes = await memory.changes({
        actor: `thread:${threadId}`,
        limit: 500,
      });

      // Newest first: the latest change per entry is what the thread taught it.
      const latest = new Map<string, (typeof changes)[number]>();
      for (const r of changes)
        if (!latest.has(r.entryId)) latest.set(r.entryId, r);
      const learned: MemoryLearned[] = [];

      for (const r of latest.values()) {
        // Removals aren't something learned, and bookkeeping (a check, the core set) changes no text.
        if (!r.after || (r.before && r.before.text === r.after.text)) continue;
        const now = await memory.get(r.entryId);
        // Gone since, e.g. undone or merged into another: nothing left to show.
        if (!now || now.status !== 'active') continue;
        const {scope} = r.after;
        const projectName =
          scope.kind === 'group'
            ? ctx.store
                .project(scope.projectId)
                ?.groups?.find(g => g.id === scope.groupId)?.name
            : undefined;

        learned.push({
          entryId: r.entryId,
          version: r.version,
          kind: r.before ? 'updated' : 'added',
          text: r.after.text,
          scope: r.after.scope,
          at: r.at,
          background: /\(memory watch: /.test(r.reason ?? ''),
          inferred: r.after.confidence === 'inferred',
          current: now.version === r.version,
          ...(projectName && {projectName}),
        });
      }

      return learned.sort((a, b) => a.at - b.at);
    },
    memoryUndo: async (id, version) => {
      const before = await memory.get(id);
      const entry = await memory.undo(id, version, 'user');
      // Undoing an add says it shouldn't have been learned: it isn't suggested again.
      if (before && !entry) ctx.memoryWatch.removedByUser(before);
      ctx.telemetry.track('memory_proposal_responded', {decision: 'undo'});

      return entry;
    },
    memoryNotRelevant: (_threadId, entryId) => {
      ctx.memoryWatch.notRelevant(entryId);
      ctx.telemetry.track('memory_proposal_responded', {
        decision: 'not_relevant',
      });
    },
    memoryCleanup: async (projectId, groupId) => {
      const stored = await memory.scopes();
      const count = (scope: MemoryScope) =>
        stored.find(x => memoryScopeKey(x.scope) === memoryScopeKey(scope))
          ?.count ?? 0;

      // The workspace's named projects that have a memory to tidy.
      const groups = groupMemoryScopes(
        ctx.store,
        projectId,
        projectsEnabled(ctx),
      );

      // Asked for from one named project's Memory tab: that project's memory and nothing else, not even the
      // check of the workspace's entries against today's rules.
      if (groupId !== undefined) {
        const scope = groups.find(g => g.groupId === groupId);
        if (!scope)
          throw new Error(
            "This project's memory can't be tidied: the project is gone, or its memory is off.",
          );

        const tidied = await ctx.dreamer.tidy([scope]);

        ctx.telemetry.track('memory_updated', {
          action: 'cleanup',
          source: 'user',
        });

        return {
          checked: count(scope),
          proposed: tidied.proposed,
          skipped: 0,
          tidied: tidied.applied,
        };
      }

      // Filing first (topics, cues, merges, what the code no longer has), so the check that follows sees memory as
      // it will be. A run already under way, or no model to call, leaves this at nothing done.
      const s = projectMemoryScopes(ctx.store, projectId);
      const systems = stored.map(x => x.scope).filter(x => x.kind === 'system');

      const tidied = await ctx.dreamer
        .tidy([
          {kind: 'user'},
          s.project,
          ...s.alsoRead,
          ...groups.filter(g => count(g) > 0),
          ...systems,
        ])
        .catch(error => {
          console.warn('[memory] tidy-up failed:', error);

          return {proposed: 0, applied: 0, checked: 0};
        });

      const report = await ctx.memoryWatch.cleanup(projectId);

      ctx.telemetry.track('memory_updated', {
        action: 'cleanup',
        source: 'user',
      });

      return {
        ...report,
        proposed: report.proposed + tidied.proposed,
        tidied: tidied.applied,
      };
    },
    memoryThreadNotes: async threadId => {
      // Saved after each observation, so the file is current enough for a view.
      if (!ctx.store.threads.some(t => t.id === threadId)) return null;
      // Held when the thread is open; otherwise read from the file once per version of it.
      const version = await ctx.store.threadVersion(threadId);
      const hit = notes.get(threadId);
      if (hit?.version === version && !ctx.threads.running(threadId))
        return hit.text;
      const text =
        latestObservation(await ctx.threads.peekHistory(threadId))?.observation
          .observations ?? null;

      if (notes.size >= 50) notes.delete(notes.keys().next().value!);
      notes.set(threadId, {version, text});

      return text;
    },
  };
}
