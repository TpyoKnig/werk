import {
  type MemoryMarks,
  memoryMarks,
  type Observation,
  type Resume,
} from '@n8n-werk/protocol';
import type {ModelMessage} from 'ai';

import {ROLE} from '../../shared/constants.ts';
import {withoutLeakedSections} from './sections.ts';

/**
 * The memory lives in the history, as marks under `providerOptions.rokura` of its messages (their shapes are in
 * @n8n-werk/protocol, so apps can show them), so it's saved and restored with them and never sent to a provider:
 * - `at` on user messages: when they were sent, so observations can be dated.
 * - `observation` on the last message of a turn: the memory as of the end of that turn.
 * - `resume` on a turn's user message: that turn and the ones after it continue from an observation.
 */
export const marksOf = memoryMarks;

function withMarks(message: ModelMessage, marks: MemoryMarks): ModelMessage {
  const options = (message.providerOptions ?? {}) as Record<
    string,
    Record<string, unknown>
  >;

  const providerOptions = {...options, rokura: {...options.rokura, ...marks}};

  return {...message, providerOptions} as unknown as ModelMessage;
}

/** Dated; `app` names the intent when the app wrote the message for the user (commit, continue). */
export const withTime = (message: ModelMessage, at: number, app?: string) =>
  withMarks(message, app ? {at, app} : {at});
export const withObservation = (
  message: ModelMessage,
  observation: Observation,
) => withMarks(message, {observation});
export const withResume = (message: ModelMessage, resume: Resume) =>
  withMarks(message, {resume});

/** The message without its resume point: the conversation is sent from the one before it again, or in full. */
export function withoutResume(message: ModelMessage): ModelMessage {
  const marks = message.providerOptions?.rokura;
  if (!marks?.resume) return message;
  const {resume: _, ...rokura} = marks;

  return {...message, providerOptions: {...message.providerOptions, rokura}};
}

/** A resumable child keeps the original transcript, never a previous run's private summaries or pointers. */
export function withoutCompaction(message: ModelMessage): ModelMessage {
  const marks = message.providerOptions?.rokura;
  if (!marks?.observation && !marks?.resume) return message;
  const {observation: _, resume: __, ...rokura} = marks;

  return {...message, providerOptions: {...message.providerOptions, rokura}};
}

/** The newest observation among `messages`, and the index of the message carrying it. */
export function latestObservation(messages: readonly ModelMessage[]) {
  for (let i = messages.length - 1; i >= 0; i--) {
    const observation = marksOf(messages[i]).observation;
    if (typeof observation?.observations === 'string')
      return {observation: withoutLeakedSections(observation), index: i};
  }

  return undefined;
}

/** The newest resume point among `messages`. */
export function latestResume(
  messages: readonly ModelMessage[],
): Resume | undefined {
  for (let i = messages.length - 1; i >= 0; i--) {
    const {resume} = marksOf(messages[i]);
    if (resume) return resume;
  }

  return undefined;
}

/** Where each turn starts: the user messages, except those that steered a running turn. */
export function turnStarts(messages: readonly ModelMessage[]): number[] {
  return messages.flatMap((m, i) =>
    m.role === ROLE.user && !marksOf(m).steered ? [i] : [],
  );
}
