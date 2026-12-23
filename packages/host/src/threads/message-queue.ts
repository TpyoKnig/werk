import {randomUUID} from 'node:crypto';

import type {CoreEvent, TurnStatus} from '@n8n-werk/protocol';
import type {StartThreadInput} from '@n8n-werk/protocol/host-api/inputs';
import type {
  BotQueuePauseReason,
  QueuedMessage,
} from '@n8n-werk/protocol/host-api/types';

import {joinReports} from './report-back';

/** A message as it goes out, with its attachments already saved with the thread. */
export type OutgoingMessage = Pick<
  QueuedMessage,
  'text' | 'attachments' | 'intent' | 'external'
> & {
  /** Set when this message replaced an earlier one via rewind-and-resend. */
  edited?: true;
  /** Carried with the start message even when queued behind a git operation. */
  firstTurn?: Pick<StartThreadInput, 'maxSteps' | 'observeOnFinish'>;
};

export interface BotQueueState {
  paused: boolean;
  reason?: BotQueuePauseReason;
}

export interface MessageQueueDeps {
  running(threadId: string): boolean;
  /** A git change is waiting to run in the thread's place: messages wait for it even with the thread idle. */
  held(threadId: string): boolean;
  /** True while bot messages should stay queued without blocking human messages (e.g. board stage bot check-in). */
  botHeld?(threadId: string): boolean;
  /**
   * True while a round of reports to the thread is still open (a project Orchestrator with a child still at work):
   * reports wait for the rest, then go out as one turn. Other bot messages are not held by it.
   */
  roundOpen?(threadId: string): boolean;
  /** A closing line for the round's message: what it did not wait for. */
  roundNote?(threadId: string): string | undefined;
  /** True when the thread's last turn ended in context-full: automated bot messages wait instead of starting dead turns. */
  contextFull?(threadId: string): boolean;
  /** True when the thread is archived (or no longer exists): bot queues never auto-drain into archived threads. */
  archived?(threadId: string): boolean;
  /** Starts a turn with the message; throws when the thread can't run one. */
  start(threadId: string, message: OutgoingMessage): void;
  /** Hands the message to the running turn; false when no turn is running. */
  steer(threadId: string, message: OutgoingMessage): boolean;
  /** Withdraws the nth message handed to the running turn; false when the turn already took it. */
  unsteer(threadId: string, index: number): boolean;
  cancel(threadId: string): void;
  onChanged(
    threadId: string,
    queued: QueuedMessage[],
    botQueue?: BotQueueState,
  ): void;
  /** How long after thread activity ends before a paused bot queue auto-resumes. Defaults to 45s. */
  stallMs?: number;
  now?: () => number;
}

/** How long a thread must be idle (no turn running, no recent activity) before a paused bot queue auto-resumes. */
const BOT_QUEUE_STALL_MS = 45_000;

interface ThreadQueue {
  messages: QueuedMessage[];
  /** The message to send once the turn being stopped for it has ended. */
  sendNext?: string;
  /** User explicitly paused or resumed the bot queue. */
  botManualPaused?: boolean;
  /** User has text/content in the composer input box for this thread. */
  composing?: boolean;
  /** Epoch ms of the last user/thread activity (turn started, turn finished, composing changed). */
  lastActivityAt?: number;
  /** Whether the bot queue is currently paused (because user is working, typing, or manually paused). */
  botPaused?: boolean;
  /** Why the bot queue is paused. */
  botPauseReason?: BotQueuePauseReason;
  /** Timer scheduled to auto-resume the bot queue once thread activity stalls. */
  stallTimer?: ReturnType<typeof setTimeout>;
  /** True while starting a turn from a bot-queued message so its own turn.started doesn't clear botManualPaused. */
  drainingBot?: boolean;
}

/**
 * Messages waiting to go out in a thread.
 *
 * Regular messages (user / thread) go out as the next turn as soon as the running turn completes; one that stopped or
 * failed leaves the rest waiting, so the user decides what happens next.
 *
 * Bot messages (`botQueue: true`, added via `addBotMessage`) sit in a special bot queue on the thread:
 * - They never jump ahead of regular user messages.
 * - If the user is actively working on the thread (turn running, recent activity within `stallMs`, or composing in the
 *   input box), the bot queue is paused by default and auto-resumes when thread activity stalls and the input box is
 *   empty.
 * - Bots can inspect the queue, update messages they created, or remove messages they created.
 *
 * Reports (`report` set: a child's outcome for its project Orchestrator) are bot messages that go out together, as one
 * turn: once their round has settled (`roundOpen` is false), without the stall wait, or steered into a turn the user
 * starts there. A later report from the same thread replaces its earlier one.
 */
export class MessageQueue {
  private readonly threads = new Map<string, ThreadQueue>();
  private readonly stallMs: number;
  private readonly now: () => number;

  constructor(private readonly deps: MessageQueueDeps) {
    this.stallMs = deps.stallMs ?? BOT_QUEUE_STALL_MS;
    this.now = deps.now ?? Date.now;
  }

  list(threadId: string): QueuedMessage[] {
    return this.threads.get(threadId)?.messages ?? [];
  }

  /** All bot-queued messages waiting on `threadId`. */
  listBotMessages(threadId: string): QueuedMessage[] {
    return this.list(threadId).filter(m => m.botQueue);
  }

  /** Every thread that currently has at least one bot-queued message, with its messages and pause state. */
  allBotQueues(): {
    threadId: string;
    messages: QueuedMessage[];
    paused: boolean;
    reason?: BotQueuePauseReason;
  }[] {
    const result: {
      threadId: string;
      messages: QueuedMessage[];
      paused: boolean;
      reason?: BotQueuePauseReason;
    }[] = [];

    for (const [threadId, q] of this.threads) {
      const botMsgs = q.messages.filter(m => m.botQueue);
      if (botMsgs.length === 0) continue;
      const state = this.botQueueState(threadId);
      result.push({
        threadId,
        messages: botMsgs.map(m => ({...m})),
        paused: state.paused,
        ...(state.reason ? {reason: state.reason} : {}),
      });
    }

    return result;
  }

  /** Current pause state of the thread's bot queue. */
  botQueueState(threadId: string): BotQueueState {
    const q = this.threads.get(threadId);
    if (!q || !q.messages.some(m => m.botQueue)) return {paused: false};

    return {
      paused: Boolean(q.botPaused),
      ...(q.botPaused && q.botPauseReason ? {reason: q.botPauseReason} : {}),
    };
  }

  /**
   * Queues a regular message, or sends it at once when the thread is idle with nothing waiting (unless `opts.hold` is
   * set, e.g. for automated bot messages while the thread is full). Returns the queued message's id, or null when it
   * went out at once.
   */
  add(
    threadId: string,
    message: OutgoingMessage,
    opts?: {hold?: boolean},
  ): string | null {
    const regularWaiting = this.list(threadId).some(m => !m.botQueue);

    if (
      !opts?.hold &&
      !this.deps.running(threadId) &&
      !this.deps.held(threadId) &&
      !regularWaiting
    ) {
      this.noteActivity(threadId);
      this.deps.start(threadId, message);

      return null;
    }

    const id = randomUUID();
    this.queue(threadId).messages.push({
      ...message,
      id,
      steering: false,
      queuedAt: this.now(),
    });

    this.noteActivity(threadId);
    this.changed(threadId);

    return id;
  }

  /**
   * Adds a bot message to the thread's special bot queue.
   * By default, all bot messages enter this queue. If the user is working on the thread (turn running, recent
   * activity, or composing in the input box), the queue is paused with a reason and auto-resumes when thread activity
   * stalls and the input box is empty. If the thread is completely idle and stalled (no recent activity, not composing,
   * not held, not manually paused, no regular messages waiting), it goes out right away (returning null).
   * With `opts.report` it is a report: it also waits while its round is open, and replaces the sender's earlier one.
   */
  addBotMessage(
    threadId: string,
    message: OutgoingMessage,
    opts?: {report?: boolean},
  ): string | null {
    const q = this.queue(threadId);
    const id = randomUUID();
    const item: QueuedMessage = {
      ...message,
      id,
      steering: false,
      botQueue: true,
      queuedAt: this.now(),
    };

    if (opts?.report) {
      const from =
        message.intent?.kind === 'thread' ? message.intent.threadId : null;

      // Only the sender's latest report counts; one a turn is already taking stays.
      const earlier = q.messages.filter(
        m =>
          m.report &&
          !m.steering &&
          !m.interrupting &&
          m.intent?.kind === 'thread' &&
          m.intent.threadId === from,
      );

      q.messages = q.messages.filter(m => !earlier.includes(m));
      item.report = {
        replaced: earlier.reduce((n, m) => n + 1 + m.report!.replaced, 0),
      };
    }

    q.messages.push(item);
    this.refreshBotPauseState(threadId);
    // A report that settles its round goes out with those held before it.
    const next = this.nextBot(threadId);

    if (
      !q.botPaused &&
      !this.deps.running(threadId) &&
      !this.deps.held(threadId) &&
      !this.deps.botHeld?.(threadId) &&
      !this.deps.contextFull?.(threadId) &&
      !q.messages.some(m => !m.botQueue) &&
      next &&
      (next.id === id || (item.report && next.report))
    ) {
      this.send(threadId, next.id);

      return null;
    }

    this.changed(threadId);

    return id;
  }

  /**
   * Updates the text of a bot-queued message created by `botId`.
   * Returns the updated message, or throws if not found / not owned / already in flight.
   */
  updateBotMessage(
    threadId: string,
    messageId: string,
    botId: string,
    text: string,
  ): QueuedMessage {
    const q = this.threads.get(threadId);
    const msg = q?.messages.find(m => m.id === messageId && m.botQueue);
    if (!msg)
      throw new Error(
        `No queued bot message with id ${messageId} in that thread.`,
      );

    if (msg.intent?.kind !== 'task' || msg.intent.fromId !== botId)
      throw new Error('You can only update queued messages that you created.');

    if (msg.steering || msg.interrupting)
      throw new Error(
        'That message is already being sent and cannot be edited.',
      );

    msg.text = text;
    this.changed(threadId);

    return {...msg};
  }

  /**
   * Removes a bot-queued message created by `botId`.
   * Returns true if removed, or throws if not found / not owned / already in flight.
   */
  removeBotMessage(threadId: string, messageId: string, botId: string): void {
    const q = this.threads.get(threadId);
    const msg = q?.messages.find(m => m.id === messageId && m.botQueue);
    if (!msg)
      throw new Error(
        `No queued bot message with id ${messageId} in that thread.`,
      );

    if (msg.intent?.kind !== 'task' || msg.intent.fromId !== botId)
      throw new Error('You can only remove queued messages that you created.');

    if (msg.steering || msg.interrupting)
      throw new Error(
        'That message is already being sent and cannot be removed.',
      );

    q!.messages = q!.messages.filter(m => m.id !== messageId);
    if (q!.sendNext === messageId) q!.sendNext = undefined;

    if (!q!.messages.some(m => m.botQueue)) {
      this.clearStallTimer(q!);
      q!.botPaused = false;
      q!.botPauseReason = undefined;
      q!.botManualPaused = undefined;
    }

    this.changed(threadId);
  }

  /**
   * Removes and returns queued bot messages for `threadId` (optionally filtered to `fromBotIds`)
   * that are not already steering or interrupting a turn. Used to bundle held stage-bot feedback
   * into a single board check-in turn once every stage bot has finished.
   */
  takeBotMessages(
    threadId: string,
    fromBotIds?: ReadonlySet<string>,
  ): QueuedMessage[] {
    const q = this.threads.get(threadId);
    if (!q) return [];

    const taken: QueuedMessage[] = [];
    const kept: QueuedMessage[] = [];

    for (const msg of q.messages) {
      const matchesBot =
        !fromBotIds ||
        (msg.intent?.kind === 'task' && fromBotIds.has(msg.intent.fromId));

      if (msg.botQueue && !msg.steering && !msg.interrupting && matchesBot) {
        taken.push({...msg});
        if (q.sendNext === msg.id) q.sendNext = undefined;
      } else {
        kept.push(msg);
      }
    }

    if (taken.length === 0) return [];

    q.messages = kept;

    if (!q.messages.some(m => m.botQueue)) {
      this.clearStallTimer(q);
      q.botPaused = false;
      q.botPauseReason = undefined;
      q.botManualPaused = undefined;
    }

    this.changed(threadId);

    return taken;
  }

  /** Looks again at the reports held on the thread: what their round waited for may have ended. */
  recheckReports(threadId: string): void {
    if (this.list(threadId).some(m => m.report)) this.onStall(threadId);
  }

  /** Hands the reports held on one thread to the one that replaces it, where they wait as before. */
  moveReports(from: string, to: string): void {
    const q = this.threads.get(from);
    const reports =
      q?.messages.filter(m => m.report && !m.steering && !m.interrupting) ?? [];

    if (!q || reports.length === 0) return;
    q.messages = q.messages.filter(m => !reports.includes(m));
    const target = this.queue(to);
    target.messages.push(...reports);
    // Paused by the user, they stay paused: moving is not a reason to send.
    if (q.botManualPaused === true) target.botManualPaused = true;
    this.changed(from);
    this.recheckReports(to);
  }

  /** Manually pauses or resumes the bot queue for a thread. */
  setBotQueuePaused(threadId: string, paused: boolean): void {
    const q = this.queue(threadId);

    if (paused) {
      q.botManualPaused = true;
    } else {
      q.botManualPaused = false;
    }

    this.refreshBotPauseState(threadId);
    this.changed(threadId);
    if (!q.botPaused) this.tryDrainBotQueue(threadId);
  }

  /** Updates whether the user currently has text/content in the thread's composer input box. */
  setComposing(threadId: string, composing: boolean): void {
    const q = this.threads.get(threadId);
    if (!q && !composing) return;
    const queue = this.queue(threadId);
    if (Boolean(queue.composing) === composing) return;
    queue.composing = composing;

    if (composing) {
      queue.lastActivityAt = this.now();
      if (queue.botManualPaused === false) queue.botManualPaused = undefined;
    }

    const hadBotMsgs = queue.messages.some(m => m.botQueue);
    if (!hadBotMsgs) return;

    this.refreshBotPauseState(threadId);
    this.changed(threadId);
    if (!queue.botPaused) this.tryDrainBotQueue(threadId);
  }

  /** Records user/thread activity (e.g. a user sent a message or opened/interacted with the thread). */
  noteActivity(threadId: string): void {
    const q = this.queue(threadId);
    q.lastActivityAt = this.now();
    if (q.botManualPaused === false) q.botManualPaused = undefined;

    if (q.messages.some(m => m.botQueue)) {
      this.refreshBotPauseState(threadId);
      this.changed(threadId);
    }
  }

  /**
   * Sends the message as the next turn, stopping the running one first. A message still waiting to steer the turn can
   * go out this way too: if the turn takes it before it stops, it's gone from the queue and nothing more is sent.
   */
  sendNow(threadId: string, id: string): void {
    const q = this.threads.get(threadId);
    const message = q?.messages.find(m => m.id === id);
    if (!q || !message || message.interrupting) return;
    if (this.deps.running(threadId)) {
      q.sendNext = id;
      message.interrupting = true;
      this.changed(threadId);
      this.deps.cancel(threadId);
    } else if (!this.deps.held(threadId)) this.send(threadId, id);
  }

  /** Sends the first waiting message once the git change that held the thread's messages has run. */
  resume(threadId: string): void {
    if (this.deps.running(threadId) || this.deps.held(threadId)) return;
    const next = this.nextDrainable(threadId);
    if (!next) return;
    this.send(threadId, next.id);
  }

  /** Hands the message to the running turn; with no turn running, it simply goes out. */
  steer(threadId: string, id: string): void {
    const message = this.list(threadId).find(m => m.id === id);
    if (!message || message.steering) return;

    if (this.deps.held(threadId) && !this.deps.running(threadId)) return;

    if (!this.deps.running(threadId) || !this.deps.steer(threadId, message)) {
      this.sendNow(threadId, id);

      return;
    }

    message.steering = true;
    this.changed(threadId);
  }

  /** Takes back a message handed to the running turn, if the turn hasn't read it yet; it goes back to waiting. */
  unsteer(threadId: string, id: string): void {
    const steering = this.list(threadId).filter(m => m.steering);
    const index = steering.findIndex(m => m.id === id);
    if (index === -1 || !this.deps.unsteer(threadId, index)) return;
    steering[index]!.steering = false;
    this.changed(threadId);
  }

  /** Drops a waiting message; one already handed to the running turn can't be taken back. */
  remove(threadId: string, id: string): void {
    const q = this.threads.get(threadId);
    if (!q?.messages.some(m => m.id === id && !m.steering && !m.interrupting))
      return;
    q.messages = q.messages.filter(m => m.id !== id);
    if (q.sendNext === id) q.sendNext = undefined;

    if (!q.messages.some(m => m.botQueue)) {
      this.clearStallTimer(q);
      q.botPaused = false;
      q.botPauseReason = undefined;
      q.botManualPaused = undefined;
    }

    this.changed(threadId);
  }

  clear(threadId: string): void {
    const q = this.threads.get(threadId);
    if (q) this.clearStallTimer(q);
    this.threads.delete(threadId);
    // What waited on a message queued here (a round of reports, the card that sent it) hears that it is gone.
    if (q?.messages.length) this.changed(threadId);
  }

  dispose(): void {
    for (const q of this.threads.values()) this.clearStallTimer(q);
    this.threads.clear();
  }

  onEvent(event: CoreEvent): void {
    const threadId = event.sessionId;
    const q = this.threads.get(threadId);

    if (event.type === 'turn.started') {
      // Track that this thread is active even before any bot message arrives.
      const queue = this.queue(threadId);
      queue.lastActivityAt = this.now();

      // New turn activity clears a previous manual resume override unless this turn was started by a bot queue drain.
      if (queue.botManualPaused === false && !queue.drainingBot) {
        queue.botManualPaused = undefined;
      }

      // A turn the user started takes the held reports with it, rather than leaving them for a turn of their own.
      if (!queue.drainingBot && queue.botManualPaused !== true)
        for (const m of queue.messages)
          if (
            m.report &&
            !m.steering &&
            !m.interrupting &&
            this.deps.steer(threadId, joinReports([m]))
          )
            m.steering = true;

      queue.drainingBot = false;

      if (queue.messages.some(m => m.botQueue)) {
        this.refreshBotPauseState(threadId);
        this.changed(threadId);
      }

      return;
    }

    if (!q) return;

    if (event.type === 'turn.steered') {
      // The session takes steered messages in the order they were handed over.
      const at = q.messages.findIndex(m => m.steering);
      if (at !== -1) q.messages.splice(at, 1);
      this.changed(threadId);
    }

    // The session reports the end of a turn just before it stops running, so the next one starts after.
    if (event.type === 'turn.finished')
      setImmediate(() => this.turnFinished(threadId, event.status));
  }

  private turnFinished(threadId: string, status: TurnStatus): void {
    const q = this.threads.get(threadId);
    if (!q) return;

    q.lastActivityAt = this.now();

    // Steered messages the turn ended before taking go back to waiting.
    for (const m of q.messages) {
      m.steering = false;
      m.interrupting = false;
    }

    const sendNext = q.sendNext;
    q.sendNext = undefined;

    if (q.messages.some(m => m.botQueue)) {
      this.refreshBotPauseState(threadId);
    }

    const next = sendNext
      ? q.messages.find(m => m.id === sendNext)
      : status === 'completed'
        ? this.nextDrainable(threadId)
        : undefined;

    // A git change waiting for this turn goes first; the message follows once it has run.
    if (next && !this.deps.running(threadId) && !this.deps.held(threadId))
      this.send(threadId, next.id);
    else this.changed(threadId);
  }

  /**
   * Returns the next message eligible to auto-send: regular messages always go first; bot-queued messages only go
   * when the bot queue is not paused.
   */
  private nextDrainable(threadId: string): QueuedMessage | undefined {
    const q = this.threads.get(threadId);
    if (!q) return undefined;
    const regular = q.messages.find(m => !m.botQueue);
    if (regular) return regular;
    if (q.botPaused || this.deps.botHeld?.(threadId)) return undefined;

    return this.nextBot(threadId);
  }

  /**
   * The first bot message that may go out: reports are passed over while their round is open, unless the user resumed
   * the queue by hand.
   */
  private nextBot(threadId: string): QueuedMessage | undefined {
    const q = this.threads.get(threadId);
    const reportsWait =
      q?.botManualPaused !== false && Boolean(this.deps.roundOpen?.(threadId));

    return q?.messages.find(m => m.botQueue && !(reportsWait && m.report));
  }

  private tryDrainBotQueue(threadId: string): void {
    const q = this.threads.get(threadId);
    if (!q || q.botPaused || this.deps.botHeld?.(threadId)) return;

    if (this.deps.archived?.(threadId)) {
      this.clear(threadId);

      return;
    }

    if (
      this.deps.running(threadId) ||
      this.deps.held(threadId) ||
      this.deps.contextFull?.(threadId)
    )
      return;
    // Regular user messages take priority.
    if (q.messages.some(m => !m.botQueue)) return;
    const next = this.nextBot(threadId);
    if (next) this.send(threadId, next.id);
  }

  /**
   * Computes whether the bot queue should be paused based on:
   * 1. Manual pause (`botManualPaused === true`)
   * 2. User typing in the composer (`composing === true`)
   * 3. Thread actively working (`running` or activity within `stallMs`) unless user explicitly resumed (`botManualPaused === false`)
   * 4. Only reports wait and their round is still open (`children`)
   *
   * Schedules a stall timer to auto-resume when activity stalls and the composer is empty.
   */
  private refreshBotPauseState(threadId: string): void {
    const q = this.threads.get(threadId);

    if (!q || !q.messages.some(m => m.botQueue)) {
      if (q) {
        this.clearStallTimer(q);
        q.botPaused = false;
        q.botPauseReason = undefined;
      }

      return;
    }

    this.clearStallTimer(q);

    if (q.botManualPaused === true) {
      q.botPaused = true;
      q.botPauseReason = 'manual';

      return;
    }

    // If the user explicitly clicked Resume, honor it immediately even if they had draft text or recent activity.
    if (q.botManualPaused === false) {
      q.botPaused = false;
      q.botPauseReason = undefined;

      return;
    }

    if (q.composing) {
      q.botPaused = true;
      q.botPauseReason = 'typing';

      return;
    }

    const isRunning = this.deps.running(threadId);

    if (isRunning) {
      q.botPaused = true;
      q.botPauseReason = 'working';

      return;
    }

    const next = this.nextBot(threadId);

    if (!next) {
      q.botPaused = true;
      q.botPauseReason = 'children';

      return;
    }

    const elapsed =
      q.lastActivityAt !== undefined ? this.now() - q.lastActivityAt : Infinity;

    // A settled round goes out at once: the user typing or a turn running here already held it, and the wait for
    // its round was the quiet time.
    if (elapsed < this.stallMs && !next.report) {
      q.botPaused = true;
      q.botPauseReason = 'working';
      const remaining = Math.max(1, this.stallMs - elapsed);
      q.stallTimer = setTimeout(() => {
        q.stallTimer = undefined;
        this.onStall(threadId);
      }, remaining);

      q.stallTimer.unref?.();

      return;
    }

    q.botPaused = false;
    q.botPauseReason = undefined;
  }

  private onStall(threadId: string): void {
    const q = this.threads.get(threadId);
    if (!q || !q.messages.some(m => m.botQueue)) return;

    if (this.deps.archived?.(threadId)) {
      this.clear(threadId);

      return;
    }

    this.refreshBotPauseState(threadId);
    this.changed(threadId);
    if (!q.botPaused) this.tryDrainBotQueue(threadId);
  }

  private clearStallTimer(q: ThreadQueue): void {
    if (q.stallTimer) {
      clearTimeout(q.stallTimer);
      q.stallTimer = undefined;
    }
  }

  private send(threadId: string, id: string): void {
    const q = this.queue(threadId);
    const message = q.messages.find(m => m.id === id);
    if (!message) return;
    const prevManualPaused = q.botManualPaused;
    // A report takes the others waiting with it: the round is one turn.
    const sent = message.report
      ? q.messages.filter(
          m => m === message || (m.report && !m.steering && !m.interrupting),
        )
      : [message];

    q.messages = q.messages.filter(m => !sent.includes(m));

    if (!q.messages.some(m => m.botQueue)) {
      this.clearStallTimer(q);
      q.botPaused = false;
      q.botPauseReason = undefined;
      q.botManualPaused = undefined;
    }

    try {
      q.drainingBot = Boolean(message.botQueue);
      this.deps.start(
        threadId,
        message.report
          ? joinReports(sent, this.deps.roundNote?.(threadId))
          : message,
      );
    } catch (err) {
      q.drainingBot = false;
      // It stays first in line, for the user to try again.
      q.messages.unshift(...sent);

      if (message.botQueue) {
        q.botManualPaused = prevManualPaused;
        this.refreshBotPauseState(threadId);
      }

      console.error("Couldn't send a queued message:", err);
    }

    this.changed(threadId);
  }

  private queue(threadId: string): ThreadQueue {
    let q = this.threads.get(threadId);

    if (!q) {
      q = {messages: []};
      this.threads.set(threadId, q);
    }

    return q;
  }

  private changed(threadId: string): void {
    this.deps.onChanged(
      threadId,
      [...this.list(threadId)].map(m => ({...m})),
      this.botQueueState(threadId),
    );
  }
}
