import type {CoreEvent} from '@n8n-werk/protocol';
import {runDigest} from '@n8n-werk/protocol/host-api/run-digest';
import type {ProjectActivity} from '@n8n-werk/protocol/host-api/types';

import type {AppContext} from '../app-context';
import type {Handlers} from '../dispatcher';
import {projectScope} from './project-evidence';
import {requireProjects} from './projects-flag';

/** The overview can send one typed answer, never a decision about an action. */
function directQuestion(events: readonly CoreEvent[]) {
  const {pending} = runDigest(events);
  const request = pending[0];
  if (pending.length !== 1 || request?.action.kind !== 'question') return;
  const {questions} = request.action;
  const question = questions[0];
  if (
    questions.length !== 1 ||
    (question?.type !== 'text' && question?.type !== 'choice')
  )
    return;

  return {requestId: request.requestId, question};
}

function waitingActivity(
  threadId: string,
  events: readonly CoreEvent[],
): ProjectActivity {
  const direct = directQuestion(events);
  if (!direct) return {threadId, approval: true};
  const {requestId, question: q} = direct;
  const options = q.options?.map(
    ({label, description}) =>
      '- ' +
      label +
      (label === q.recommended ? ' (recommended)' : '') +
      (description ? ': ' + description : ''),
  );

  const details = [q.details, options?.join('\n')].filter(Boolean).join('\n\n');

  return {
    threadId,
    question: {requestId, prompt: q.prompt, ...(details && {details})},
  };
}

export function projectCatchUpHandlers(
  ctx: AppContext,
): Pick<Handlers, 'projectCatchUp' | 'replyProjectQuestions'> {
  const {threads} = ctx;

  return {
    async projectCatchUp(projectId, groupId, resumeId) {
      requireProjects(ctx);
      const {visible} = projectScope(ctx, projectId, groupId);
      const rows: ProjectActivity[] = [];
      let recent = 0;
      const since = Date.now() - 7 * 86_400_000;

      for (const {id, unread, updatedAt, catchUp} of visible) {
        const status = threads.status(id);

        if (status === 'waiting') {
          const events = await threads.peekEvents(id).catch(() => []);
          rows.push(waitingActivity(id, events));
        } else if (status === 'idle') {
          // Count cache hits too, so a completion refresh never drains the unread backlog.
          const backfill = unread && updatedAt >= since && recent++ < 3;
          if (catchUp?.outcome)
            rows.push({threadId: id, outcome: catchUp.outcome});
          else if (backfill || id === resumeId) ctx.requestThreadOutcome(id);
        }
      }

      return rows;
    },

    async replyProjectQuestions(projectId, groupId, requests, text) {
      requireProjects(ctx);
      const {visible} = projectScope(ctx, projectId, groupId);
      const members = new Set(visible.map(t => t.id));

      // No await between checking membership, inspecting the running turn and handing
      // off the reply. Never open a session from a stale transcript.
      return Promise.all(
        requests.map(async ({threadId, requestId}) => {
          try {
            if (
              !members.delete(threadId) ||
              threads.status(threadId) !== 'waiting'
            )
              return {threadId, error: 'Question no longer available.'};
            const session = threads.liveSession(threadId);
            const events = threads.runningEvents(threadId);
            const direct = events && directQuestion(events);
            if (!session || !direct || direct.requestId !== requestId)
              return {
                threadId,
                error: 'Open the thread to review the current request.',
              };
            await session.handle({
              type: 'approval.respond',
              requestId,
              decision: 'approve',
              revised: {
                kind: 'question',
                questions: [direct.question],
                answers: [{text}],
              },
            });

            return {threadId};
          } catch {
            return {threadId, error: 'Could not send the answer.'};
          }
        }),
      );
    },
  };
}
