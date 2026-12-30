import {MESSAGE_BOT} from '@n8n-werk/protocol/host-api/bots';

import {
  activityLabel,
  type Grouped,
  groupActivity,
  isAssistantReply,
  keptInView,
  startsTurn,
  steersAndAnswers,
  type ToolItem,
} from './group-items';
import type {Item} from './transcript-reducer';

/**
 * How a bot's conversation groups, kept apart from other threads' grouping so changing one can't break the other.
 *
 * A bot's turn reads like a message from a colleague: its first words (the short "Checking Linear for…" reply), then
 * its answer. What it did in between never shows in the conversation: while it works, one line under its name says
 * what it's doing (see `BotStatusLine`), and once it's done, the work folds under the answer as "Show work". Only
 * what needs the user stays in view: approvals, questions, pages it showed, threads it started, other bots it asked, and
 * notices.
 *
 * Messages the user sends while it works join the running turn. Each stays where it was sent, with the bot's first words
 * after it (often a quick reply written while the bot was busy), so a burst of messages reads as a chat: every message
 * answered in order, and the combined answer at the end.
 */
export function groupBotItems(items: Item[], finishedBefore = 0): Grouped[] {
  const out: Grouped[] = [];
  let turn: Item[] = [];
  let turnsLeft = items.filter(startsTurn).length;
  let finished = finishedBefore;
  const replies = replyCalls(items);
  const answered = answeredAsks(items, replies);

  for (const item of items) {
    if (startsTurn(item)) {
      turnsLeft--;
      out.push(...workingTurn(turn, answered, replies), item as Grouped);
      turn = [];
    } else if (item.kind === 'turn-end') {
      finished++;
      out.push(...finishedTurn(turn, item, turnsLeft, answered, replies), {
        kind: 'fork-point',
        id: `fork-${item.id}`,
        turns: finished,
        at: item.at,
        ...(item.recalled && {recalled: item.recalled}),
      });

      turn = [];
    } else turn.push(item);
  }

  out.push(...workingTurn(turn, answered, replies));

  return out;
}

/**
 * The messages to other bots that report back rather than ask: said so outright (`answering`), or sent in a turn that
 * work came back in (a thread this bot started reported, another bot answered) to a bot that had asked this one
 * something, as the host reads it too (see `bot-handoff.ts`).
 */
function replyCalls(items: Item[]): Set<Item> {
  const out = new Set<Item>();
  const askedBy = new Set<string>();
  let start: Item | undefined;
  const nameOf = (s: unknown): string =>
    typeof s === 'string' ? s.trim().toLowerCase() : '';

  for (const i of items) {
    if (i.kind === 'user' && !i.steered) start = i;
    if (i.kind === 'user' && i.intent?.kind === 'bot')
      askedBy.add(nameOf(i.intent.fromName));
    if (!isAsk(i)) continue;
    const to = nameOf((i.input as {bot?: unknown} | undefined)?.bot);
    const intent = start?.kind === 'user' ? start.intent : undefined;
    const reportingBack =
      (intent?.kind === 'task-reply' ||
        (intent?.kind === 'bot-reply' && nameOf(intent.fromName) !== to)) &&
      askedBy.has(to);

    if (
      (i.input as {answering?: unknown} | undefined)?.answering === true ||
      reportingBack
    )
      out.add(i);
  }

  return out;
}

/**
 * The handoffs whose answer already came back, each answer settling the earliest open request to the bot it came from, so
 * only a request still open shows how the other bot is getting on; and of several open to one bot, only the latest.
 */
function answeredAsks(items: Item[], replies: Set<Item>): Set<Item> {
  const open: ToolItem[] = [];
  const answered = new Set<Item>();
  const nameOf = (s: unknown): string =>
    typeof s === 'string' ? s.trim().toLowerCase() : '';

  for (const i of items) {
    // An answer sent back to a bot that asked earlier waits on nothing.
    if (replies.has(i)) answered.add(i);
    else if (isAsk(i)) open.push(i);
    else if (i.kind === 'user' && i.intent?.kind === 'bot-reply') {
      const from = nameOf(i.intent.fromName);
      const at = open.findIndex(
        a => nameOf((a.input as {bot?: unknown} | undefined)?.bot) === from,
      );

      const [ask] = at === -1 ? [] : open.splice(at, 1);
      if (ask) answered.add(ask);
    }
  }

  // Of several still open to one bot, only the latest shows how it's getting on: that bot's state is about its current
  // work, which isn't the older requests.
  const latest = new Map<string, ToolItem>();

  for (const a of open) {
    const name = nameOf((a.input as {bot?: unknown} | undefined)?.bot);
    const before = latest.get(name);
    if (before) answered.add(before);
    latest.set(name, a);
  }

  return answered;
}

/** Whatever needs the user or stays on after the turn, so it's never folded out of sight. */
function alwaysShown(items: Item[]): Set<Item> {
  const kept = keptInView(items);
  for (const i of steersAndAnswers(items)) kept.add(i);

  for (const i of items) {
    if (
      isAsk(i) ||
      i.kind === 'notice' ||
      i.kind === 'memory' ||
      (i.kind === 'approval' &&
        (i.status === 'pending' || i.action.kind === 'question'))
    )
      kept.add(i);
  }

  return kept;
}

/** The bot's first words after the turn's message and after each message the user sent while it worked. */
function firstWords(turn: Item[]): Item[] {
  const out: Item[] = [];
  let waiting = true;

  for (const i of turn) {
    if (i.kind === 'user') waiting = true;
    else if (waiting && isAssistantReply(i)) {
      out.push(i);
      waiting = false;
    }
  }

  return out;
}

/**
 * A turn still running: its first words, and the reply it's writing now if it's writing one; the rest shows as the
 * status line under the transcript.
 */
function workingTurn(
  turn: Item[],
  answered: Set<Item>,
  replies: Set<Item>,
): Grouped[] {
  if (turn.length === 0) return [];
  const kept = alwaysShown(turn);
  for (const i of firstWords(turn)) kept.add(i);
  const last = turn.at(-1);
  if (last?.kind === 'assistant') kept.add(last);

  return groupShown(
    turn.filter(i => kept.has(i)),
    answered,
    replies,
  );
}

/** A handoff to another bot that went through: it stays in view as who was asked, since their answer comes later. */
const isAsk = (i: Item): i is ToolItem =>
  i.kind === 'tool' && i.tool === MESSAGE_BOT && i.status === 'ok';

/** Groups what stays in view, each handoff to another bot a row of its own. */
function groupShown(
  items: Item[],
  answered: Set<Item>,
  replies: Set<Item>,
): Grouped[] {
  const out: Grouped[] = [];
  let run: Item[] = [];

  for (const i of items) {
    if (!isAsk(i)) {
      run.push(i);
      continue;
    }

    out.push(...groupActivity(run), {
      kind: 'asked-bot',
      id: i.id,
      call: i,
      ...(answered.has(i) && {answered: true as const}),
      ...(replies.has(i) && {reply: true as const}),
    });

    run = [];
  }

  return [...out, ...groupActivity(run)];
}

/** A finished turn: its first words, its answer, and below them its work, folded. */
function finishedTurn(
  turn: Item[],
  end: Extract<Item, {kind: 'turn-end'}>,
  turnsAfter: number,
  answered: Set<Item>,
  replies: Set<Item>,
): Grouped[] {
  const kept = alwaysShown(turn);
  const lastReply = end.stopped ? -1 : turn.findLastIndex(isAssistantReply);

  for (const i of firstWords(turn)) kept.add(i);
  // The answer and anything after it (a closing notice) stay as they are.
  if (lastReply !== -1) for (const i of turn.slice(lastReply)) kept.add(i);

  const shown = turn.filter(i => kept.has(i));
  const work = turn.filter(i => !kept.has(i));

  if (work.length === 0) return groupShown(shown, answered, replies);

  return [
    ...groupShown(shown, answered, replies),
    {
      kind: 'worked',
      id: `worked-${end.id}`,
      durationMs: end.durationMs,
      steps: end.steps,
      turnsAfter,
      items: groupActivity(work),
      bot: true,
    },
  ];
}

/** What the running turn has done so far, in a few words per kind of work, for the status line's tooltip. */
export function botSteps(items: readonly Item[]): string[] {
  const start = items.findLastIndex(startsTurn);
  const calls = items
    .slice(start + 1)
    .filter((i): i is Extract<Item, {kind: 'tool'}> => i.kind === 'tool');

  if (calls.length === 0) return [];

  return activityLabel(calls).map(p =>
    p.mcp
      ? `Used ${p.mcp.server}: ${p.mcp.tools.slice(0, 3).join(', ')}`
      : p.text.charAt(0).toUpperCase() + p.text.slice(1),
  );
}
