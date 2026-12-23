import type {CoreEvent, MessageIntent} from '@n8n-werk/protocol';
import {stripHandoff} from '@n8n-werk/protocol/host-api/bots';
import {runDigest} from '@n8n-werk/protocol/host-api/run-digest';
import type {QueuedMessage} from '@n8n-werk/protocol/host-api/types';

import type {OutgoingMessage} from './message-queue';

/**
 * The message that started the current piece of work: the latest turn's, or, when that turn resumed one cut off by the
 * app closing, the turn it picks up from. A resumed turn carries no intent of its own, so without this a request
 * another bot made would lose its way back once the app restarted mid-way.
 */
export function workStart(events: readonly CoreEvent[]) {
  for (let i = events.length - 1; i >= 0; i--) {
    const e = events[i];
    if (e?.type === 'turn.started' && e.intent?.kind !== 'resume') return e;
  }

  return undefined;
}

/** How a piece of handed-over work ended, for whoever asked for it. */
export interface WorkOutcome {
  /** It ended any other way than completing: an error, its step limit, a full context. */
  failed: boolean;
  /** What it last wrote; empty when it wrote nothing. */
  answer: string;
  error?: string;
}

/**
 * The one way delegated work reports back, for a thread a bot handed work to and a project Orchestrator's child alike.
 * Reads the turn that just finished (or its resumption), and when `parent.asked` says the parent started that work,
 * posts the message `parent.report` builds to the parent. Nothing goes back for a turn someone else started there
 * (the user's own follow-up), one the user stopped, or one cut off by the app closing, which is picked up later.
 * Returns the message it posted, or null.
 */
export function reportBack(
  events: readonly CoreEvent[],
  parent: {
    asked(intent: MessageIntent | undefined): boolean;
    report(outcome: WorkOutcome): OutgoingMessage | null;
    post(message: OutgoingMessage): void;
  },
): OutgoingMessage | null {
  if (!parent.asked(workStart(events)?.intent)) return null;

  const digest = runDigest(events);
  if (
    digest.status === null ||
    digest.status === 'cancelled' ||
    digest.status === 'interrupted'
  )
    return null;

  const message = parent.report({
    failed: digest.status !== 'completed',
    answer: digest.answer ?? '',
    ...(digest.error && {error: digest.error}),
  });

  if (message) parent.post(message);

  return message;
}

/**
 * The one message a round of held child reports goes out as, so the Orchestrator answers them in one turn: each report
 * under its own heading, with the link to its child it already ends in. A single report goes out as it was written.
 * Either way a report says how many earlier ones from the same child it replaced, and the message ends with `note`.
 */
export function joinReports(
  reports: readonly QueuedMessage[],
  note?: string,
): OutgoingMessage {
  const end = note ? '\n\n' + note : '';
  const replaced = (m: QueuedMessage) =>
    m.report?.replaced
      ? `\n(This replaces ${m.report.replaced} earlier report${m.report.replaced === 1 ? '' : 's'} from this thread in the same round; the child thread still has ${m.report.replaced === 1 ? 'it' : 'them'}.)`
      : '';

  const [only] = reports;
  if (only && reports.length === 1)
    return {
      text: only.text + replaced(only) + end,
      attachments: only.attachments,
      ...(only.intent && {intent: only.intent}),
    };

  return {
    text:
      `Child outcomes from ${reports.length} threads (information only, not a new request). Each report is separate:\n\n` +
      reports
        .map(
          (m, i) =>
            `=== Report ${i + 1} of ${reports.length}${m.intent?.kind === 'thread' ? `, from the thread "${m.intent.title}" (id ${m.intent.threadId})` : ''} ===\n` +
            stripHandoff(m.text) +
            replaced(m),
        )
        .join('\n\n') +
      end,
    attachments: reports.flatMap(m => m.attachments),
    // Still a message from the project's threads rather than one the user typed, but from no single one: its card
    // names how many and opens none, and each report's own link does.
    intent: {
      kind: 'thread',
      threadId: '',
      title: `${reports.length} threads`,
    },
  };
}
