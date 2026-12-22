import type {ModelMessage} from 'ai';

import {
  CHARS_PER_TOKEN,
  estimateTokens as estimate,
} from '../../shared/units.ts';
import {type DurableCandidate, parseDurable} from './long-term.ts';
import {NEXT_SECTION, stripLeakedSections} from './sections.ts';
import {formatTranscript} from './transcript.ts';
import type {Memory} from './types.ts';

/**
 * Max tokens of `previous.observations` sent to the Observer as continuity context.
 * The Observer only appends new observations (`append()` keeps the full log intact),
 * so sending the entire 20k–40k observation log on every batch is pure O(n²) waste.
 */
export const OBSERVER_CONTEXT_TAIL_TOKENS = 4_000;

/**
 * Returns the newest blocks of `observations` fitting within `maxTokens`, preserving
 * block (`\n\n`) boundaries. Returns `observations` unchanged when already within budget.
 */
export function recentObservationTail(
  observations: string,
  maxTokens = OBSERVER_CONTEXT_TAIL_TOKENS,
): string {
  if (!observations || estimate(observations.length) <= maxTokens) {
    return observations;
  }

  const maxChars = Math.max(400, Math.floor(maxTokens * CHARS_PER_TOKEN));
  const blocks = observations.split(/\n{2,}/);
  const kept: string[] = [];
  let chars = 0;

  for (let i = blocks.length - 1; i >= 0; i--) {
    const block = blocks[i]!;
    const added = block.length + (kept.length > 0 ? 2 : 0);

    if (kept.length > 0 && chars + added > maxChars) break;
    kept.push(block);
    chars += added;
  }

  kept.reverse();
  const omitted = blocks.length - kept.length;
  if (omitted <= 0) return observations;

  return `[... ${omitted} earlier observation block${omitted === 1 ? '' : 's'} omitted; only the most recent observations are shown below. Do not repeat earlier work.]\n\n${kept.join('\n\n')}`;
}

/*
 * The Observer's and the Reflector's prompts, adapted from Mastra's observational memory to a coding agent's threads.
 */

const OUTPUT_FORMAT = `Use priority levels:
- 🔴 High: the user's requests, decisions, constraints and preferences; unresolved goals; critical context
- 🟡 Medium: project details, what was learned, tool results
- 🟢 Low: minor details, uncertain observations
- ✅ Completed: a concrete task finished, question answered or issue resolved, so the agent knows it is done

Group related observations (like a sequence of tool calls) by indenting:
* 🔴 (14:33) Agent debugging auth failure the user reported
  * -> ran git status, found 3 modified files
  * -> read src/auth.ts:45-60, found missing null check on session
  * -> edited src/auth.ts:52 to add the check; pnpm test passes
  * ✅ Auth failure fixed

Group observations by date. Within a date, list them in the order things happened (not by importance), each with
its 24-hour time.

<observations>
Date: Dec 4, 2025
* 🔴 (14:30) User asked to add dark mode to the settings page, "keep it behind a flag"
* 🟡 (14:31) Theme tokens live in packages/ui/src/theme.ts
</observations>

<current-task>
- Primary: what the agent is working on now
- Secondary: other pending tasks (mark "waiting for user" where it applies)
</current-task>

<suggested-response>
A hint for the agent's next message, e.g. "Wait for the user to confirm the flag name before continuing." or
"Run pnpm test in packages/ui to check the change."
</suggested-response>`;

/** The Observer's extra section: facts worth keeping beyond the thread, for long-term memory. Only the Observer writes it. */
const DURABLE_FORMAT = `<durable>
- [user] [said] Prefers small commits with imperative messages
- [project] Desktop tests run through turbo (from: file:package.json) {command: pnpm turbo test --filter desktop}
</durable>`;

const DURABLE_GUIDELINES = `=== DURABLE FACTS ===

Last, in <durable>, list facts from the new messages that will still be true and useful in future, unrelated conversations: the user's stated preferences and habits ([user]), and stable facts about the codebase, its commands and conventions ([project]). One line each, tagged, self-contained.
- Mark with [said] what the user stated in their own words. A [user] line without [said] is only for a way of working the user's own messages show without stating it (a correction, a choice between options, the same kind of request again), worded as the general habit; it is kept as a hint until other conversations show it too. Never infer a preference from the agent's work
- Write the lasting rule, not the request: a request about something in this conversation ("rewrite this plan with X") is only worth keeping as the general way the user wants things ("Plans should include X"), and only if it reads as how they always want it
- A [user] line is about how the user works or wants to be answered, in any project. What they want a product to do or look like ("wants the panel to show a live preview", "expects approvals to be reachable from the browser view") is the work, not a preference: leave it out
- Only what is known: never what wasn't found, what is still open, guesses, plans or the state of the current task
- A reply to the agent's own question about this work ("do them all", "yes, one PR", "go ahead") is a choice for this task, not a habit, even when the user said it: leave it out unless they say it's how they always want it
- Messages headed "App, for the user" were written by the app (a commit or continue button), not typed by the user: never read their wording as something the user said or prefers
- Keep each line under 140 characters; move exact values into {…} rather than dropping the fact
- One subject per line: never combine facts about two different tools, systems or parts of the codebase
- When the agent read it from a file or a command's output, end with (from: file:<path>) or (from: command:<cmd>), so it can be checked again
- Put exact values (paths, commands, ids, versions) in {key: value; key: value} at the end, and keep the sentence plain
- Never secrets, credentials, tokens or personal data
- Leave out what is already in the long-term memory you are given
- Most exchanges have none: then write <durable></durable>`;

/** The Observer's other extra section: the reference the whole task leans on, replaced rather than appended. */
const WORKING_SET_FORMAT = `<working-set>
Plan
- [x] 1A: add the owner column (commit 3f2a9c1)
- [ ] 1B: stop a turn from any process
Commands
- tests: cd packages/api && pnpm test src/agents
- typecheck: cd packages/api && npx tsc --noEmit
</working-set>`;

const WORKING_SET_GUIDELINES = `=== WORKING SET ===

In <working-set>, keep the short reference the agent needs through the whole task, which the observations would bury. Only two lists:
- Plan: when the user asked for a plan with several parts to be carried out, its parts as a checklist, each with the id and name the plan gives it, ticked once done (with the commit, if there is one)
- Commands: the commands found to work for building, checking, testing and running, exactly as they were run, each with a word on what it is for
It is not a log: nothing about what happened or what was learned, which belongs in <observations>.
- You are given the current working set. When the new messages change it (a part done, a part added, a command that works or one that turned out wrong), write it again in full: yours replaces it
- Tick parts, never drop them: a part that is missing from yours is forgotten
- When nothing in it changed, or the conversation has no such plan and no such commands, leave the tag out
- Keep it short: one line per part and per command
- Stay within the working-set token budget (~1% of the context window, typically a few hundred to ~2,000 tokens); if it approaches the limit, tighten wording and collapse completed subtasks instead of dropping open items`;

function guidelines(canReadHistory: boolean): string {
  const toolDetails = canReadHistory
    ? 'When a tool input or result is clipped (`[clipped, N chars total]`) or holds large raw details you summarize, preserve its `(turn N, toolCallId <id>)` reference so the agent can fetch the full output with `read_history`'
    : 'The agent cannot retrieve earlier tool calls. Keep the key details of tool inputs and results inline, and note when a result was clipped';

  const source = canReadHistory
    ? 'the file path or `(turn N, toolCallId <id>)` for the full text'
    : 'the file path and line numbers when available';

  return `- Be specific enough for the agent to act on. Good: "User wants errors logged, not thrown, in the sync job". Bad: "User stated a preference"
- Add 1 to 5 observations per exchange; use terse, dense language
- Don't repeat what's already observed. Group repeated similar actions (reads, searches) under one parent with sub-bullets for new results
- If the new messages only re-read or re-check what's already in the previous observations with no new findings, edits, commands, errors or user input, write <observations></observations> instead of logging "continued re-reading" or "no new findings" filler (still update <current-task> and <suggested-response>)
- When the agent calls tools, observe what was called, why, and what was learned; keep file paths, line numbers, symbols, commands and their outcomes
- ${toolDetails}
- Keep exact identifiers: file paths, function names, error messages, ids, versions, numbers
- Capture the user's words closely: short messages near-verbatim, long ones summarized with key quotes. The user's statements are authoritative
- When something changes or replaces an earlier state, say so: "Switched the cache to Redis (replacing the in-memory map)"
- If the agent gave a detailed answer, observe its content so it could be given again
- Never copy large file contents, diffs, prompts or long prose verbatim into observations: summarize what changed or was answered (key decisions, sections, symbols) and point to ${source}
- Make ✅ observations say exactly what is now done; prefer concrete outcomes over progress summaries
- Start each observation with a priority emoji (🔴, 🟡, 🟢) or ✅`;
}

function buildObserverSystem(includeDurable: boolean, rules: string): string {
  return sections(
    'You are the memory of an AI coding agent. Your observations will be the ONLY information the agent has about earlier parts of this conversation with the user: anything you leave out is forgotten.',
    'Extract observations that will help the agent continue the work.',
    `=== OUTPUT FORMAT ===\n\nYour output MUST use these XML tags.\n\n${OUTPUT_FORMAT}`,
    `=== GUIDELINES ===\n\n${rules}`,
    includeDurable && `${DURABLE_GUIDELINES}\n\n${DURABLE_FORMAT}`,
    `${WORKING_SET_GUIDELINES}\n\n${WORKING_SET_FORMAT}`,
    "Remember: these observations are the agent's ONLY memory of this conversation. Make them count.",
    'User messages are extremely important. If the user asks a question or gives a new task, make clear in <current-task> that it is the priority. If the agent needs a reply from the user, say in <suggested-response> that it should wait for it before continuing other work.',
  );
}

function buildReflectorSystem(rules: string): string {
  return `You are the memory of an AI coding agent, in your reflective role. Another part of you, the observer, writes observations of the conversation with these instructions:

<observer-instructions>
=== OUTPUT FORMAT ===

${OUTPUT_FORMAT}

=== GUIDELINES ===

${rules}
</observer-instructions>

The observations have grown too long. Rewrite them: re-organize and streamline them, merge duplicates and related items, and draw connections and conclusions. Think about what the goal at hand is, whether the work got off track, and how to get back on track.

IMPORTANT: your reflection becomes the ENTIRE memory. Anything you leave out is forgotten, so assume the agent knows nothing else.
- Keep every concrete fact: file paths, symbols, commands, errors, decisions, the user's requests and words, dates and times. Merge duplicates, but never drop specifics
- Condense older, completed work more aggressively than recent work
- Keep the same output format, including <current-task> and <suggested-response>`;
}

const threadRules = guidelines(true);
export const OBSERVER_SYSTEM = buildObserverSystem(true, threadRules);
export const OBSERVER_SYSTEM_NO_DURABLE = buildObserverSystem(
  false,
  threadRules,
);
export const REFLECTOR_SYSTEM = buildReflectorSystem(threadRules);

// Subagents cannot look up old tool results, even after the Reflector rewrites their notes.
const childRules = guidelines(false);
export const CHILD_SYSTEMS = {
  observer: buildObserverSystem(false, childRules),
  reflector: buildReflectorSystem(childRules),
};

/**
 * The Observer's request: the memory so far, then the new messages, then the task. All in one message, with the task
 * last, so the model doesn't take the task for something the user said.
 */
export function observerPrompt(
  previous: Memory | undefined,
  messages: readonly ModelMessage[],
  longTerm?: string,
  opts?: {
    turnOffset?: number;
    workingSetTokens?: number;
    skipDurable?: boolean;
  },
): string {
  const wsBudget =
    opts?.workingSetTokens !== undefined
      ? ` Keep <working-set> under ~${opts.workingSetTokens} tokens (anything over the cap is trimmed).`
      : '';

  const tags = opts?.skipDurable
    ? '<observations>, then <current-task> and <suggested-response>, and <working-set> when it changed'
    : '<observations>, then <current-task>, <suggested-response> and <durable>, and <working-set> when it changed';

  return sections(
    !opts?.skipDurable &&
      longTerm &&
      `## Long-term Memory\n\nAlready remembered beyond this thread; don't list these in <durable>:\n\n${longTerm}`,
    previous &&
      `## Previous Observations\n\n${recentObservationTail(previous.observations)}`,
    previous &&
      'Do not repeat these existing observations. Your new observations will be appended to them.',
    previous && priorHints(previous),
    previous?.workingSet && `## Current Working Set\n\n${previous.workingSet}`,
    previous && '---',
    `## New Message History to Observe\n\n${formatTranscript(messages, {turnOffset: opts?.turnOffset})}`,
    '---',
    `## Your Task\n\nExtract new observations from the message history above. Do not repeat observations that are already in the previous observations; if nothing new happened, write <observations></observations>. Use the format in your instructions: ${tags}.${wsBudget}`,
  );
}

/**
 * The Reflector's request: the memory, then the task. `share` is the size to aim for, as a share of the observations'
 * current length; without one, as short as the Reflector makes them. `older` says these are only the oldest
 * observations, and newer ones stay as written after them.
 */
export function reflectorPrompt(
  memory: Memory,
  {
    share,
    older,
    earlier,
  }: {share?: number; older?: boolean; earlier?: boolean} = {},
): string {
  const length =
    share === undefined
      ? 'shorter'
      : `at about ${Math.round(share * 100)}% of their current length`;

  return sections(
    `## Observations\n\n${memory.observations}`,
    memory.currentTask && `## Current Task\n\n${memory.currentTask}`,
    memory.suggestedResponse &&
      `## Suggested Response\n\n${memory.suggestedResponse}`,
    '---',
    `## Your Task\n\nRewrite these observations as your reflection, ${length} but without losing any specifics, in the format in your instructions.`,
    // Without a floor, Haiku cuts parts to half the asked size and the facts go with them.
    share !== undefined &&
      `Keep it to at least ${Math.round(share * 100)}% of the current length: a shorter reflection has lost specifics. Shorten by merging and rewording, not by leaving things out.`,
    earlier
      ? `These are a stretch from the middle of the log: older observations, already condensed, come before your reflection${older ? ', and the more recent ones follow it as they are' : ''}, so start where these start and end where these end.`
      : older &&
          'These are the oldest observations: the most recent ones are kept as they are and follow your reflection, so end where these end.',
  );
}

function priorHints({
  currentTask,
  suggestedResponse,
}: Memory): string | undefined {
  const hints = sections(
    currentTask && `- prior current-task: ${currentTask}`,
    suggestedResponse && `- prior suggested-response: ${suggestedResponse}`,
  );

  if (!hints) return undefined;

  return `## Prior Thread Metadata\n\n${hints}\n\nUse these as continuity hints, then update them based on the new messages.`;
}

function sections(...parts: (string | false | undefined)[]): string {
  return parts.filter(Boolean).join('\n\n');
}

/** The sections of an Observer's or Reflector's reply. A reply without tags is taken as the observations. */
export function parseOutput(
  text: string,
): Omit<Memory, 'tokens'> & {durable: DurableCandidate[]} {
  const section = (tag: string): string | undefined => {
    // Prefer a tag at the start of a line so inline mentions like `<working-set>` or
    // "the <working-set> parser" inside prose are never mistaken for the real section opener.
    const lineOpen = `(?:^|\\n)[ \\t]*<${tag}>`;
    const anyOpen = `(?<!\`)<${tag}>`;
    const nextSection = `(?=${NEXT_SECTION}|$)`;

    const closedLine = text.match(
      new RegExp(`${lineOpen}([\\s\\S]*?)</${tag}>`),
    );

    if (closedLine) return closedLine[1]!.trim();

    const closed = text.match(new RegExp(`${anyOpen}([\\s\\S]*?)</${tag}>`));
    if (closed) return closed[1]!.trim();

    // Unclosed tag: prefer a line-start opener, stopping at the next known section opener
    // so a missing closing tag never swallows subsequent sections.
    const unclosedLine = text.match(
      new RegExp(`${lineOpen}([\\s\\S]*?)${nextSection}`),
    );

    if (unclosedLine) return unclosedLine[1]!.trim();

    const unclosed = text.match(
      new RegExp(`${anyOpen}([\\s\\S]*?)${nextSection}`),
    );

    return unclosed?.[1]?.trim();
  };

  const rawObservations =
    section('observations') ??
    text
      .replace(
        /<(current-task|suggested-response|durable|working-set)>[\s\S]*/,
        '',
      )
      .trim();

  const observations = stripLeakedSections(rawObservations);
  const currentTask = section('current-task');
  const suggestedResponse = section('suggested-response');
  const durable = parseDurable(section('durable'));
  const workingSet = section('working-set');

  return {
    durable,
    observations,
    ...(currentTask && {currentTask}),
    ...(suggestedResponse && {suggestedResponse}),
    ...(workingSet && {workingSet}),
  };
}
