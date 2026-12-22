import type {ModelMessage} from 'ai';

import {PART, ROLE} from '../../shared/constants.ts';
import {
  announcedContext,
  renderNotes,
  renderState,
  toldFullContext,
} from '../context/context-block.ts';
import {memoryNotes} from '../context/notes.ts';
import {reduceCodingLedger, renderCodingLedger} from './coding-ledger.ts';
import {latestResume, marksOf, turnStarts} from './marks.ts';
import {collapseRepeatedReads} from './repeated-reads.ts';
import {withoutLeakedSections} from './sections.ts';
import type {Observation, Resume} from './types.ts';

/**
 * Build the request from the saved history. A resume starts with the observations.
 * Collapse repeated reads only after the resume point so every reference has a visible source.
 */
export function modelView(
  messages: readonly ModelMessage[],
  opts?: {scriptMode?: boolean},
): readonly ModelMessage[] {
  return collapseRepeatedReads(visibleHistory(messages, opts?.scriptMode));
}

function visibleHistory(
  messages: readonly ModelMessage[],
  scriptMode = false,
): readonly ModelMessage[] {
  const resume = latestResume(messages);
  if (!resume) return messages;
  const {observation} = marksOf(messages[resume.observation]);
  if (!observation) return messages;
  if (!turnStarts(messages).includes(resume.from))
    return midTurnView(messages, resume, observation, scriptMode);
  const first = messages[resume.from];
  if (first?.role !== ROLE.user) return messages;

  const codingLedger = renderCodingLedger(
    reduceCodingLedger(messages.slice(0, resume.from)),
  );

  const memory = {
    type: PART.text,
    text: renderMemory(observation, resume, false, codingLedger, scriptMode),
  };

  return [
    {...first, content: [memory, ...partsOf(first)]},
    ...messages.slice(resume.from + 1),
  ];
}

/**
 * After a resume in the middle of a turn: one user message with the observations, the context as last told and the
 * request the turn is working on, then the turn's steps from where the observations end.
 */
function midTurnView(
  messages: readonly ModelMessage[],
  resume: Resume,
  observation: Observation,
  scriptMode = false,
) {
  const start = turnStarts(messages)
    .filter(s => s < resume.from)
    .at(-1);

  const request = start === undefined ? undefined : messages[start];
  if (
    request?.role !== ROLE.user ||
    messages[resume.from - 1]?.role !== ROLE.tool
  )
    return messages;
  const content = partsOf(request);
  // A request that tells the whole context itself needs no other copy of it.
  const state = toldFullContext(request)
    ? undefined
    : announcedContext(messages.slice(0, resume.from));

  // Once a later turn has started, the request the observations stopped partway through is finished.
  const midTurn = !turnStarts(messages).some(s => s > resume.from);
  const codingLedger = renderCodingLedger(
    reduceCodingLedger(messages.slice(0, resume.from)),
  );

  const memory = {
    type: PART.text,
    text: renderMemory(observation, resume, midTurn, codingLedger, scriptMode),
  };

  const context = state ? [{type: PART.text, text: renderState(state)}] : [];

  return [
    {...request, content: [memory, ...context, ...content]},
    ...messages.slice(resume.from),
  ] as ModelMessage[];
}

function partsOf(message: ModelMessage & {role: 'user'}) {
  return typeof message.content === 'string'
    ? [{type: PART.text, text: message.content}]
    : message.content;
}

/** The observations as the agent is given them, in the same block as every other note. */
function renderMemory(
  observation: Observation,
  resume: Resume,
  midTurn = false,
  codingLedger?: string,
  scriptMode = false,
): string {
  return renderNotes(
    memoryNotes(
      withoutLeakedSections(observation),
      resume.changed,
      midTurn,
      codingLedger,
      scriptMode,
    ),
  );
}

/**
 * Where a resume starts sending the history verbatim: right where the observation ends, so what it covers is sent
 * once, as observations, and only what came after it as messages. That's a turn's start, or for observations written
 * partway through a turn, right after a tool result (sent as in `midTurnView`). Undefined when neither fits.
 */
export function resumeFrom(
  messages: readonly ModelMessage[],
  covers: number,
): number | undefined {
  if (covers <= 0 || covers >= messages.length) return undefined;
  if (turnStarts(messages).includes(covers))
    return messages[covers]?.role === ROLE.user ? covers : undefined;

  return messages[covers - 1]?.role === ROLE.tool ? covers : undefined;
}
