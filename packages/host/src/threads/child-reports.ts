import type {MessageIntent} from '@n8n-werk/protocol';
import {threadMessageText} from '@n8n-werk/protocol/host-api/bots';

import type {AppContext} from '../app-context';
import type {ThreadMeta} from '../stores/workspace-store';
import {reportBack, workStart} from './report-back';

/** How much of a child's answer its report carries; the rest is read in the child thread, which the report links. */
const REPORT_CHARS = 4000;

type RoundContext = Pick<
  AppContext,
  'store' | 'threads' | 'queue' | 'isStartingTurn' | 'cloudHidden'
>;

/**
 * Whether a message's intent says it is part of the work `thread`'s parent handed it: the parent sent it, or it is a
 * report from one of `thread`'s own children, whose work is part of that. Never a message the user typed there, and
 * never one from any other thread, so a report only ever goes up the chain of who started whom.
 */
const delegated =
  (ctx: Pick<AppContext, 'store'>, thread: ThreadMeta) =>
  (intent: MessageIntent | undefined): boolean => {
    if (intent?.kind !== 'thread' || !thread.startedBy) return false;

    return (
      intent.threadId === thread.startedBy ||
      // A round of several reports names no single sender.
      intent.threadId === '' ||
      ctx.store.thread(intent.threadId)?.startedBy === thread.id
    );
  };

/** The threads `parent` started that still report to it. */
function reportingChildren(ctx: RoundContext, parent: ThreadMeta) {
  return ctx.store.threads.filter(
    t =>
      t.startedBy === parent.id &&
      !t.archivedAt &&
      !t.reviewOf &&
      !ctx.cloudHidden(t),
  );
}

/** The parent's children that are in a turn it asked for, each with whether that turn waits on the user. */
function childrenAtWork(ctx: RoundContext, parent: ThreadMeta) {
  return reportingChildren(ctx, parent)
    .filter(
      t =>
        ctx.threads.running(t.id) &&
        // The user's own turn there is theirs: it reports nothing, so nothing waits for it.
        delegated(ctx, t)(workStart(ctx.threads.cachedEvents(t.id))?.intent),
    )
    .map(t => ({
      thread: t,
      waiting: ctx.threads.status(t.id) === 'waiting',
    }));
}

/**
 * Whether a round of child reports to this thread is still open: one of the threads it started is working on a turn
 * it asked for, is about to start a turn, has such a message queued that will go out by itself, or waits for a round
 * of its own. Reports are held until it closes, so they arrive as one turn. A child waiting on the user (an approval
 * or a question in its own chat), out of context, or with its queue paused by hand does not keep it open, whatever is
 * queued for it: nothing happens there until the user acts.
 */
export function reportRoundOpen(
  ctx: RoundContext,
  id: string,
  seen: ReadonlySet<string> = new Set(),
): boolean {
  const parent = ctx.store.thread(id);
  if (!parent || seen.has(id)) return false;
  if (childrenAtWork(ctx, parent).some(c => !c.waiting)) return true;
  const within = new Set(seen).add(id);

  return reportingChildren(ctx, parent).some(
    t =>
      ctx.isStartingTurn(t.id) ||
      (ctx.queue.botQueueState(t.id).reason !== 'manual' &&
        ctx.threads.status(t.id) !== 'waiting' &&
        // The queue keeps automated messages from a thread whose context is full.
        ctx.threads.lastTurnStatus(t.id) !== 'context-full' &&
        (ctx.queue.list(t.id).some(m => delegated(ctx, t)(m.intent)) ||
          reportRoundOpen(ctx, t.id, within))),
  );
}

/** What a round's message ends with: the children it did not wait for, because they wait on the user. */
export function reportRoundNote(
  ctx: RoundContext,
  id: string,
): string | undefined {
  const parent = ctx.store.thread(id);
  if (!parent) return undefined;

  return (
    childrenAtWork(ctx, parent)
      .filter(c => c.waiting)
      .map(
        ({thread}) =>
          `Still out: the thread "${thread.title.replace(/["\n]/g, ' ')}" (id ${thread.id}) is waiting for the user in its own chat.`,
      )
      .join('\n') || undefined
  );
}

/**
 * Reports a finished turn to the thread that started this one, when that turn was part of the work it handed over:
 * never the user's own turns here. The report carries the start of the child's answer and always a link to the child,
 * where the user can read the rest and carry on. It waits in the parent's queue for the round's other reports, and
 * never interrupts the user there. A bot's threads answer it on its own path (bot-handoff.ts).
 */
export function reportChildOutcome(ctx: AppContext, id: string): void {
  const child = ctx.store.thread(id);
  const parent = child?.startedBy ? ctx.store.thread(child.startedBy) : null;
  if (
    !child ||
    !parent ||
    parent.archivedAt ||
    ctx.bots.ofThread(parent.id) ||
    ctx.bots.ofProject(parent.projectId)
  )
    return;

  reportBack(ctx.threads.cachedEvents(id), {
    asked: delegated(ctx, child),
    report: ({failed, answer}) => {
      const summary = failed
        ? 'The delegated turn failed. Check the child thread.'
        : answer.length > REPORT_CHARS
          ? answer.slice(0, REPORT_CHARS) + '…'
          : answer;

      if (!summary) return null;
      const title = child.title.replace(/[[\]\n]/g, ' ').trim() || 'untitled';

      return {
        text: threadMessageText(
          child.title,
          id,
          'Child outcome (information only, not a new request):\n' +
            summary +
            `\n\nContinue in the child thread: [${title}](werk://thread/${id})`,
        ),
        attachments: [],
        intent: {
          kind: 'thread',
          threadId: id,
          title: child.title.slice(0, 200),
        },
      };
    },
    post: message => {
      ctx.queue.addBotMessage(parent.id, message, {report: true});
      if (ctx.attention.markUnread(parent.id)) ctx.broadcastWorkspace();
    },
  });
}
