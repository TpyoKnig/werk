import {fail, ok, toolFromDef, type ToolProvider} from '@n8n-werk/core';
import {
  MEMORY_SUMMARY_CHARS,
  type MemoryChange,
  normalizeMemoryText,
  sameMemoryProposal,
} from '@n8n-werk/protocol';
import {z} from 'zod';

import type {AppContext} from '../app-context';
import {
  staleGroupProposal,
  threadMemoryScopes,
} from '../memory/long-term-memory';
import {threadStarterHost} from '../threads/thread-starter';
import {projectsEnabled} from './projects-flag';

/**
 * The one tool of its own an Orchestrator has for memory: what the user decides about the project is saved to the
 * project's memory at once, where the normal memory tool would ask first. Everything else (search, changes, other
 * scopes) is the normal memory tool's.
 */
export function orchestratorMemoryTools(
  ctx: AppContext,
  threadId: string,
): ToolProvider {
  const host = threadStarterHost(ctx, threadId);
  const parent = ctx.store.thread(threadId);
  const projectId = parent?.projectId;
  const groupId = parent?.orchestratorGroupId;

  return {
    tools: {
      remember_in_project: toolFromDef({
        description:
          "Remember one lasting fact or decision in this project's memory, which every thread in the project reads. In a turn the user's own message started it is saved at once; in any other turn (a child's report, an automatic message) it waits for the user on a card in this chat, and the result says which. Use from \"user\" when the user stated it in their latest message. One subject per call. Adds only: to search, change or remove memories, or save elsewhere, use the memory tool. Never secrets or personal data.",
        schema: z.strictObject({
          text: z.string().trim().min(1).max(MEMORY_SUMMARY_CHARS),
          reason: z.string().trim().max(1000).optional(),
          from: z.enum(['user']).optional(),
        }),
        async run({text, reason, from}) {
          const unavailable = 'Project memory unavailable.';

          try {
            const scope =
              projectId &&
              groupId &&
              host.orchestration?.()?.groupId === groupId &&
              ctx.store.thread(threadId)?.projectId === projectId
                ? threadMemoryScopes(
                    ctx.store,
                    projectId,
                    threadId,
                    projectsEnabled(ctx),
                  ).group
                : undefined;

            if (!scope) return fail(unavailable);

            // Whether a message the user typed started the turn, rather than a child's report or the app. Whether
            // the text follows from that message isn't checked.
            const events = ctx.threads.cachedEvents(threadId);
            const started = events.findLast(e => e.type === 'turn.started');
            const typed =
              started?.type === 'turn.started' &&
              !started.intent &&
              Boolean(started.text.trim());

            const userSaid = from === 'user' && typed;
            // Only such a turn saves without asking; one that came in through an outside channel still asks.
            const direct = typed && !started.external;
            const turn = events.filter(e => e.type === 'turn.started').length;

            const change: MemoryChange = {
              kind: 'add',
              fields: {
                text,
                confidence: userSaid ? 'observed' : 'inferred',
                ...(userSaid
                  ? {
                      evidence: {
                        kind: 'user-said',
                        from: 'user',
                        ...(direct && {turn}),
                      },
                    }
                  : direct && {evidence: {kind: 'transcript', turn}}),
              },
            };

            const dismissed = sameMemoryProposal(
              (await ctx.memory.proposals([scope], 'rejected')).filter(
                p => p.status === 'rejected' && !p.rejectedBecause,
              ),
              change,
            );

            if (dismissed)
              return fail(
                "Not saved: the user already dismissed this for the project's memory. Don't try it again, reworded or not.",
              );

            const pending = sameMemoryProposal(
              (await ctx.memory.proposals([scope])).filter(
                p =>
                  p.status === 'pending' &&
                  !staleGroupProposal(ctx.store, p, projectsEnabled(ctx)),
              ),
              change,
            );

            // What already waits on a card stays the user's to answer, so it is never saved twice.
            if (direct && !pending) {
              const same = normalizeMemoryText(text);
              const known = (
                await ctx.memory.find({scopes: [scope], limit: 500})
              ).some(e => normalizeMemoryText(e.text) === same);

              if (known)
                return ok(
                  "Already in the project's memory: nothing was added.",
                  'Already remembered',
                );

              await ctx.memory.apply(
                scope,
                change,
                `thread:${threadId}`,
                reason,
                undefined,
                userSaid ? 'user' : 'agent',
              );

              ctx.telemetry.track('memory_updated', {
                action: 'remember',
                source: 'agent',
                scope_kind: scope.kind,
              });

              return ok(
                "Saved in the project's memory. The user sees it in this chat and in the project's Memory tab.",
                'Remembered in project',
              );
            }

            const made =
              pending ??
              (await ctx.memory.propose({
                scope,
                change,
                source: `thread:${threadId}`,
                // The Orchestrator worded it, whoever said it first.
                origin: 'agent',
                ...(reason && {reason}),
              }));

            return {
              ...ok(
                "Not saved yet: it waits for the user's review on a card in this chat. Don't assume it is saved, and don't try it again.",
                'Waiting for approval',
              ),
              meta: {memoryProposal: {id: made.id}},
            };
          } catch (error) {
            // A refused secret says so; anything else stays vague, as the other project tools do.
            return fail(
              error instanceof Error && error.name === 'MemorySecretError'
                ? error.message
                : unavailable,
            );
          }
        },
      }),
    },
  };
}
