import {z} from 'zod';

import {PermissionRule} from '../permissions.ts';
import {
  ApprovalPolicy,
  DEFAULT_BOT_TEAM_MAX_DEPTH,
  MAX_BOT_TEAM_MAX_DEPTH,
  MIN_BOT_TEAM_MAX_DEPTH,
} from '../settings.ts';
import {Id, ProjectIconInput} from './inputs.ts';
import {leastUsed} from './project-icons.ts';
import {Schedule} from './schedule.ts';
import {type BotTrigger, BotTriggerInput} from './triggers.ts';
import type {ProjectIcon} from './types.ts';

/**
 * Something a bot does on its own, on a schedule: its prompt goes into the bot's conversation as a message from the
 * routine, and the bot answers there like it answers the user.
 */
export const BotRoutineInput = z.object({
  /** Absent for a new routine; kept for one the bot already has, so its schedule carries on. */
  id: Id.optional(),
  /**
   * What the bot is asked each time, e.g. "Brief me on today: calendar, unread mail that needs me". The one place for a
   * specific, recurring task; the job says who the bot is.
   */
  prompt: z
    .string()
    .trim()
    .min(1)
    .max(20_000)
    .describe(
      'The message the bot gets each time it runs, written as the user asking, e.g. "Brief me on today: meetings, and mail that needs me". Recurring tasks go here, not in the job.',
    ),
  schedule: Schedule,
  enabled: z.boolean(),
});
export type BotRoutineInput = z.infer<typeof BotRoutineInput>;

/**
 * How far a bot may go in one connected app: `read` only looks (anything that changes something is refused), `ask`
 * looks freely and asks before changing anything, `auto` does everything without asking.
 */
export const BotAccess = z.enum(['read', 'ask', 'auto']);
export type BotAccess = z.infer<typeof BotAccess>;

/**
 * The app's built-in browser, as an app in a bot's `access`. Every bot has it, so it is never in `mcpServers`; opening
 * and reading pages are reads, and clicking, typing and running scripts in a page are changes.
 */
export const BROWSER_APP = 'browser';

/** How far a bot may go in an app it has no setting for: everything in the browser, ask before changes elsewhere. */
export const accessIn = (
  access: Readonly<Record<string, BotAccess>> | undefined,
  app: string,
): BotAccess => access?.[app] ?? (app === BROWSER_APP ? 'auto' : 'ask');

export const MAX_BOT_RULES = 200;

export {
  DEFAULT_BOT_TEAM_MAX_DEPTH,
  MAX_BOT_TEAM_MAX_DEPTH,
  MIN_BOT_TEAM_MAX_DEPTH,
};

/** Default maximum 0-based nesting depth for bot teams: 0 = top-level, 1 = level 1, ..., 3 = level 3 (4 levels total). */
export const MAX_BOT_DEPTH = DEFAULT_BOT_TEAM_MAX_DEPTH - 1;

/** The tool a bot hands work to another bot with. */
export const MESSAGE_BOT = 'message_bot';

/** How a handed-over message starts, so the bot reading it knows who asked; clients show it as a line instead. */
export const handoffText = (fromName: string, message: string) =>
  `[From ${fromName}] ${message}`;

/** How another bot's answer starts, when it comes back as a message of its own. */
export const replyText = (fromName: string, answer: string) =>
  `[Answer from ${fromName}] ${answer}`;

/** How a task's answer starts, when a thread a bot handed work to comes back with it. */
export const taskReplyText = (title: string, answer: string) =>
  `[Message from ${title.replace(/[\]\n]/g, ' ').slice(0, 200)}] ${answer}`;

/**
 * How a message from another of the user's threads starts, so the agent reading it knows which thread sent it and can
 * answer it there. Kept under the 200 characters `stripHandoff` takes.
 */
export const threadMessageText = (
  title: string,
  threadId: string,
  message: string,
) =>
  `[From the thread "${title.replace(/["\]\n]/g, ' ').slice(0, 100)}" (id ${threadId.slice(0, 60)})] ${message}`;

/** The message without its "[From …]", "[Answer from …]", "[Message from …]" or internal child-outcome mark. */
export const stripHandoff = (text: string) =>
  text
    .replace(/^\[(?:From|Answer from|Message from) [^\]\n]{1,200}\]\s*/, '')
    .replace(/^Child outcome \(information only, not a new request\):\s*/, '');

/**
 * The colours a bot's face comes in, which the renderer draws as a lit orb with eyes; ids are stored, so never rename
 * one.
 */
export const BOT_FACES = [
  'iris',
  'lagoon',
  'citrus',
  'dusk',
  'moss',
  'glacier',
  'rose',
  'graphite',
  'ember',
  'lemon',
  'mint',
  'ocean',
  'plum',
  'cocoa',
  'midnight',
  'pearl',
] as const;
export const BotFace = z.enum(BOT_FACES);
export type BotFace = z.infer<typeof BotFace>;

/** The shapes a bot's face comes in; `orb` for a bot without one. Ids are stored, so never rename one. */
export const BOT_SHAPES = [
  'orb',
  'cushion',
  'drop',
  'puff',
  'kitty',
  'ghost',
] as const;
export const BotShape = z.enum(BOT_SHAPES);
export type BotShape = z.infer<typeof BotShape>;

/** A shape for a new bot, at random, preferring the ones the other bots (`taken`) use least. */
export function randomBotShape(
  taken: readonly (BotShape | undefined)[] = [],
  random: () => number = Math.random,
): BotShape {
  return leastUsed(
    BOT_SHAPES,
    taken.map(s => s ?? 'orb'),
    random,
  );
}

/**
 * A face for a bot that doesn't have one, at random, preferring the colours the other bots (`taken`) use least, so
 * bots are easy to tell apart. Graphite is left to be picked on purpose.
 */
export function randomBotFace(
  taken: readonly (BotFace | undefined)[] = [],
  random: () => number = Math.random,
): BotFace {
  return leastUsed(
    BOT_FACES.filter(f => f !== 'graphite'),
    taken,
    random,
  );
}

/** What the user says about a bot when they make or change it. */
export const BotInput = z.object({
  name: z.string().trim().min(1).max(60),
  /**
   * Its job: who it is and what it's for, in the user's words. It reads this before every turn of a conversation that
   * lasts for months, so it holds the bot's identity and lasting goals, never one task; tasks come as messages.
   */
  job: z
    .string()
    .trim()
    .max(20_000)
    .describe(
      'Who the bot is and what it is for, addressed to it: its role, the goals it keeps working towards, what it owns and what it leaves to others, and when to check with the user before acting. E.g. "You look after my money: prices, discounts and tax. Keep my numbers right and say what each one assumes. Ask Scout what the shop code does rather than guessing." It is read before every turn for as long as the bot exists, so never a one-off task ("Review the cart code for the promo"): send that as a message, or make it a routine when it recurs.',
    ),
  /** Absent keeps the current icon, or picks one for a new bot. */
  icon: ProjectIconInput.optional(),
  /** The colour of its face. Absent keeps the current one, or picks one for a new bot. */
  face: BotFace.optional(),
  /** The shape of its face. Absent keeps the current one; a bot that never had one is an orb. */
  shape: BotShape.optional(),
  /** The connected apps (MCP servers) it can use, by name. */
  mcpServers: z.array(z.string().min(1).max(200)).max(100),
  /** How far it may go in each of its apps, and in the browser (`BROWSER_APP`), by app name; one not listed is `ask`, the browser `auto` (see `accessIn`). */
  access: z.record(z.string().min(1).max(200), BotAccess).optional(),
  /**
   * Standing answers for this bot only: "just do it" (allow) or "never" (deny) for one action, e.g. sending mail.
   * "Always allow" on one of its approval cards adds here rather than to the app-wide rules.
   */
  rules: z.array(PermissionRule).max(MAX_BOT_RULES).optional(),
  /**
   * Folders it works in besides its own, by path, e.g. the repository an automation it took over worked in. They become
   * part of its place, so its files and commands reach them.
   */
  folders: z.array(z.string().min(1).max(4096)).max(20).optional(),
  /** What it may do without asking outside its apps: files and commands in its folder. */
  policy: ApprovalPolicy,
  /**
   * The model it answers with, by id. Absent on a new bot starts it on the subagent model (quick, still good with
   * tools), else the default; absent on an edit keeps the one it has.
   */
  model: z.string().min(1).max(200).optional(),
  routines: z.array(BotRoutineInput).max(20),
  /** What it does when something happens, e.g. a thread failing. Absent on bots made before triggers: none. */
  triggers: z.array(BotTriggerInput).max(20).optional(),
  /**
   * The manager bot this bot reports to, by id. On create, absent or null makes a top-level bot. On update, absent
   * keeps the current manager, while null moves the bot to the top level.
   */
  parentId: Id.nullable().optional(),
  /**
   * It may make other bots when its job calls for one, without the user asking in that message. Without it, it makes
   * one only when the user asks for it, and always on a card.
   */
  canCreateBots: z.boolean().optional(),
  /** Suppresses OS notification banners and finish chimes for this bot; unread dots stay. */
  muted: z.boolean().optional(),
});
export type BotInput = z.infer<typeof BotInput>;

export interface BotRoutine extends Omit<BotRoutineInput, 'id'> {
  id: string;
  /** When it runs next, in ms since the epoch; null while it's off. */
  nextRunAt: number | null;
  lastRunAt: number | null;
}

export interface Bot extends Omit<
  BotInput,
  'icon' | 'face' | 'routines' | 'triggers' | 'parentId'
> {
  id: string;
  /** Its own place: a project on a folder of its own, hidden from the project lists. */
  projectId: string;
  /** Its one ongoing conversation, made with the bot. */
  threadId: string;
  icon?: ProjectIcon;
  /** Absent only on a bot made before faces, until the host gives it one. */
  face?: BotFace;
  routines: BotRoutine[];
  /** Absent on a bot made before triggers, or one without any. */
  triggers?: BotTrigger[];
  /** The manager bot this bot reports to, by id; absent for a top-level bot. */
  parentId?: string;
  createdAt: number;
  updatedAt: number;
}

/** One thing a bot did or tried, from its conversation. */
export interface BotActivity {
  callId: string;
  /** The connected app it used, by name; absent for its own files and commands. */
  app?: string;
  /** The action, e.g. `send_email`, `run_command`. */
  tool: string;
  /** What happened, in a line: the tool's own summary of the call. */
  summary: string;
  ok: boolean;
  /** Whether the user was asked first, and what they said; absent when it wasn't asked. */
  asked?: 'approved' | 'refused';
  /** When the turn it was part of started, in ms since the epoch; absent in old conversations. */
  at?: number;
  /** What started that turn: the user, one of its routines, or one of its triggers. */
  by: 'user' | 'routine' | 'trigger';
  /** For a handoff: the bot it went to. */
  to?: string;
  /** Set when another bot asked for this work: that bot's name. */
  from?: string;
}

/** How long a bot takes to answer the user, over its recent answers, so it's plain whether it's quick enough for a chat. */
export interface BotPace {
  /** How many answers it's from. */
  answers: number;
  medianMs: number;
  /** One answer in ten took longer than this. */
  slowMs: number;
}

/**
 * Where a request one bot handed another stands, read from the other bot's conversation and message queue, never from
 * what either bot says about it. `done` means the other bot answered; `stopped` that the user stopped it there (nothing
 * goes back then), `failed` that it ended without an answer.
 */
export type BotRequestState =
  | 'queued'
  | 'working'
  | 'needs-you'
  | 'done'
  | 'stopped'
  | 'failed';

export interface BotRequest {
  /** Stable while the request lasts: the bot asked, and where the request sits in its conversation or queue. */
  id: string;
  /** The bot asked. */
  toId: string;
  toName: string;
  /** What was asked, without the handoff's marker. */
  text: string;
  state: BotRequestState;
  /** When it was asked (queued) or started there, in ms since the epoch. */
  at?: number;
  /** What the card it's waiting on asks the user, in a few words, while it `needs-you`. */
  waitingFor?: string;
  /** What it's doing, in a few words, while it's `working` and that's been written. */
  status?: string;
}

export interface BotsView {
  bots: Bot[];
  /**
   * The requests each bot handed other bots that are still open, and those that ended without an answer lately, by the
   * asking bot's id; absent for a bot with none. Answered ones aren't listed: the answer is in its conversation.
   */
  requests?: Record<string, BotRequest[]>;
  /**
   * What each bot that's working is doing, in a few words ("Checking Friday's work"), by bot id: shown under its name
   * while the turn runs. Absent while the words are still being written, and once the turn ends.
   */
  status?: Record<string, string>;
  /**
   * The latest line in each bot's conversation, by bot id: the first line of its last answer, else the last message it
   * got. Absent for a bot whose conversation is still empty.
   */
  last?: Record<string, string>;
}
