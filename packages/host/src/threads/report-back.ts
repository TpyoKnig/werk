import type {CoreEvent, MessageIntent} from '@n8n-werk/protocol';
import {runDigest} from '@n8n-werk/protocol/host-api/run-digest';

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
