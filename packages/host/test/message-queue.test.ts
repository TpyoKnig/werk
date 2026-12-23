import assert from 'node:assert/strict';
import {test} from 'node:test';

import type {CoreEvent, TurnStatus} from '@n8n-werk/protocol';
import type {QueuedMessage} from '@n8n-werk/protocol/host-api/types';

import {
  MessageQueue,
  type OutgoingMessage,
} from '../src/threads/message-queue.ts';

const T = 'thread';

function setup() {
  const state = {
    running: true,
    held: false,
    started: [] as string[],
    steered: [] as string[],
    cancelled: 0,
    queued: [] as QueuedMessage[],
  };

  const queue = new MessageQueue({
    running: () => state.running,
    held: () => state.held,
    start: (_t, m: OutgoingMessage) => {
      state.started.push(m.text);
      state.running = true;
    },
    steer: (_t, m) => {
      if (!state.running) return false;
      state.steered.push(m.text);

      return true;
    },
    unsteer: (_t, i) => state.steered.splice(i, 1).length === 1,
    cancel: () => {
      state.cancelled++;
    },
    onChanged: (_t, queued) => {
      state.queued = queued;
    },
  });

  const add = (text: string) => queue.add(T, {text, attachments: []});
  const idOf = (text: string) => state.queued.find(m => m.text === text)!.id;

  /** Ends the running turn the way the session does, and waits for the queue to react. */
  const finish = async (status: TurnStatus) => {
    queue.onEvent({
      type: 'turn.finished',
      sessionId: T,
      seq: 0,
      status,
      usage: {inputTokens: 0, outputTokens: 0},
    });

    state.running = false;
    await new Promise(r => setImmediate(r));
  };

  return {state, queue, add, idOf, finish};
}

test('queued messages go out one per turn, in order, as each turn completes', async () => {
  const {state, add, finish} = setup();
  add('one');
  add('two');
  assert.deepEqual(state.started, []);
  await finish('completed');
  assert.deepEqual(state.started, ['one']);
  assert.deepEqual(
    state.queued.map(m => m.text),
    ['two'],
  );

  await finish('completed');
  assert.deepEqual(state.started, ['one', 'two']);
  assert.deepEqual(state.queued, []);
});

test('a stopped or failed turn leaves the queue waiting', async () => {
  const {state, add, finish} = setup();
  add('one');
  await finish('cancelled');
  assert.deepEqual(state.started, []);
  assert.equal(state.queued.length, 1);
});

test('sending now stops the turn, then sends that message ahead of the others', async () => {
  const {state, queue, add, idOf, finish} = setup();
  add('one');
  add('two');
  queue.sendNow(T, idOf('two'));
  assert.equal(state.cancelled, 1);
  await finish('cancelled');
  assert.deepEqual(state.started, ['two']);
  assert.deepEqual(
    state.queued.map(m => m.text),
    ['one'],
  );
});

test('steering hands the message to the running turn, and it leaves once the agent takes it', () => {
  const {state, queue, add, idOf} = setup();
  add('use tabs');
  queue.steer(T, idOf('use tabs'));
  assert.deepEqual(state.steered, ['use tabs']);
  assert.equal(state.queued[0]?.steering, true);
  queue.remove(T, idOf('use tabs'));
  assert.equal(
    state.queued.length,
    1,
    "a message being steered can't be removed",
  );

  queue.onEvent({
    type: 'turn.steered',
    sessionId: T,
    seq: 1,
    at: 1,
    text: 'use tabs',
  } as CoreEvent);

  assert.deepEqual(state.queued, []);
});

test('a steered message the turn ended before taking goes back to waiting', async () => {
  const {state, queue, add, idOf, finish} = setup();
  add('use tabs');
  queue.steer(T, idOf('use tabs'));
  await finish('cancelled');
  assert.equal(state.queued[0]?.steering, false);
});

test('with no turn running, a message goes straight out', () => {
  const {state, queue, add, idOf} = setup();
  state.running = false;
  add('hi');
  assert.deepEqual(state.started, ['hi']);
  add('again');
  state.running = false;
  queue.steer(T, idOf('again'));
  assert.deepEqual(state.started, ['hi', 'again']);
});

test('while a git change waits for the place, messages wait behind it, even after the turn completes', async () => {
  const {state, queue, add, finish} = setup();
  state.held = true;
  add('one');
  await finish('completed');
  assert.deepEqual(state.started, []);
  add('two');
  assert.deepEqual(state.started, [], 'an idle thread holds new messages too');

  queue.resume(T);
  assert.deepEqual(state.started, [], 'still held');
  state.held = false;
  queue.resume(T);
  assert.deepEqual(state.started, ['one']);
  assert.deepEqual(
    state.queued.map(m => m.text),
    ['two'],
  );
});

test('bot messages enter the special bot queue, pause while user is working, and auto-resume on stall', async () => {
  let now = 1_000;
  let botPaused = false;
  let botReason: string | undefined;
  const started: string[] = [];
  let running = true;

  const queue = new MessageQueue({
    running: () => running,
    held: () => false,
    start: (_t, m) => {
      started.push(m.text);
      running = true;
    },
    steer: () => false,
    unsteer: () => false,
    cancel: () => {},
    onChanged: (_t, _q, bot) => {
      botPaused = Boolean(bot?.paused);
      botReason = bot?.reason;
    },
    stallMs: 40,
    now: () => now,
  });

  const id = queue.addBotMessage(T, {
    text: 'Check regression #1',
    attachments: [],
    intent: {kind: 'task', fromId: 'bot-1', fromName: 'Chaos Tester'},
  });

  assert.ok(id, 'bot message queued while thread is running');
  assert.equal(botPaused, true);
  assert.equal(botReason, 'working');

  // Turn completes, but recent activity keeps the bot queue paused until stallMs elapses.
  queue.onEvent({
    type: 'turn.finished',
    sessionId: T,
    seq: 1,
    status: 'completed',
    usage: {inputTokens: 0, outputTokens: 0},
  });

  running = false;
  await new Promise(r => setImmediate(r));
  assert.deepEqual(started, []);
  assert.equal(botPaused, true);
  assert.equal(botReason, 'working');

  // Advance clock past stallMs and wait for the timer to fire.
  now += 50;
  await new Promise(r => setTimeout(r, 60));
  assert.deepEqual(started, ['Check regression #1']);
  queue.dispose();
});

test('bot queue pauses while user is typing and resumes when input box is cleared and idle', async () => {
  let now = 100_000;
  let botPaused = false;
  let botReason: string | undefined;
  const started: string[] = [];
  let running = false;

  const queue = new MessageQueue({
    running: () => running,
    held: () => false,
    start: (_t, m) => {
      started.push(m.text);
      running = true;
    },
    steer: () => false,
    unsteer: () => false,
    cancel: () => {},
    onChanged: (_t, _q, bot) => {
      botPaused = Boolean(bot?.paused);
      botReason = bot?.reason;
    },
    stallMs: 40,
    now: () => now,
  });

  queue.setComposing(T, true);
  const id = queue.addBotMessage(T, {
    text: 'Bot note',
    attachments: [],
    intent: {kind: 'task', fromId: 'bot-1', fromName: 'Chaos Tester'},
  });

  assert.ok(id);
  assert.equal(botPaused, true);
  assert.equal(botReason, 'typing');
  assert.deepEqual(started, []);

  // Clearing the input box transitions to working stall wait, then resumes once stalled.
  now += 100;
  queue.setComposing(T, false);
  assert.deepEqual(started, ['Bot note']);
  assert.equal(botPaused, false);
  queue.dispose();
});

test('bots can update and remove only their own queued messages', () => {
  const {state, queue} = setup();
  const id1 = queue.addBotMessage(T, {
    text: 'Initial finding',
    attachments: [],
    intent: {kind: 'task', fromId: 'bot-1', fromName: 'Chaos Tester'},
  })!;

  const id2 = queue.addBotMessage(T, {
    text: 'Other bot finding',
    attachments: [],
    intent: {kind: 'task', fromId: 'bot-2', fromName: 'Reviewer'},
  })!;

  queue.updateBotMessage(T, id1, 'bot-1', 'Updated finding');
  assert.equal(state.queued.find(m => m.id === id1)?.text, 'Updated finding');

  assert.throws(
    () => queue.updateBotMessage(T, id2, 'bot-1', 'Hijack'),
    /only update queued messages that you created/,
  );

  assert.throws(
    () => queue.removeBotMessage(T, id2, 'bot-1'),
    /only remove queued messages that you created/,
  );

  queue.removeBotMessage(T, id1, 'bot-1');
  assert.equal(state.queued.length, 1);
  assert.equal(state.queued[0]?.id, id2);
  queue.dispose();
});

test('manual resume drains the bot queue immediately when thread is idle', () => {
  const now = 1_000;
  const started: string[] = [];
  let running = false;

  const queue = new MessageQueue({
    running: () => running,
    held: () => false,
    start: (_t, m) => {
      started.push(m.text);
      running = true;
    },
    steer: () => false,
    unsteer: () => false,
    cancel: () => {},
    onChanged: () => {},
    stallMs: 60_000,
    now: () => now,
  });

  // Record recent activity so the bot message pauses by default.
  queue.noteActivity(T);
  queue.addBotMessage(T, {
    text: 'Queued bot item',
    attachments: [],
    intent: {kind: 'task', fromId: 'bot-1', fromName: 'Chaos Tester'},
  });

  assert.deepEqual(started, []);
  assert.equal(queue.botQueueState(T).paused, true);

  queue.setBotQueuePaused(T, false);
  assert.deepEqual(started, ['Queued bot item']);
  queue.dispose();
});

test('manual resume overrides composing consistently and resets on new user activity', () => {
  let now = 1_000;
  const started: string[] = [];
  let running = false;

  const queue = new MessageQueue({
    running: () => running,
    held: () => false,
    start: (_t, m) => {
      started.push(m.text);
      running = true;
    },
    steer: () => false,
    unsteer: () => false,
    cancel: () => {},
    onChanged: () => {},
    stallMs: 60_000,
    now: () => now,
  });

  queue.setComposing(T, true);
  queue.addBotMessage(T, {
    text: 'First bot item',
    attachments: [],
    intent: {kind: 'task', fromId: 'bot-1', fromName: 'Bot'},
  });

  queue.addBotMessage(T, {
    text: 'Second bot item',
    attachments: [],
    intent: {kind: 'task', fromId: 'bot-1', fromName: 'Bot'},
  });

  assert.equal(queue.botQueueState(T).paused, true);
  assert.equal(queue.botQueueState(T).reason, 'typing');

  // Manual resume overrides composing and drains the first item.
  queue.setBotQueuePaused(T, false);
  assert.equal(queue.botQueueState(T).paused, false);
  assert.deepEqual(started, ['First bot item']);

  // The bot drain's own turn.started does not re-pause the remaining item.
  queue.onEvent({
    type: 'turn.started',
    sessionId: T,
    seq: 0,
    text: 'First bot item',
  });

  assert.equal(queue.botQueueState(T).paused, false);

  // Subsequent user activity resets manual resume, re-pausing the remaining bot message.
  now += 500;
  queue.noteActivity(T);
  assert.equal(queue.botQueueState(T).paused, true);
  assert.equal(queue.botQueueState(T).reason, 'typing');

  queue.dispose();
});

test('archived threads never drain queued bot messages when stall timer fires', async () => {
  let now = 1_000;
  let archived = false;
  const started: string[] = [];

  const queue = new MessageQueue({
    running: () => false,
    held: () => false,
    archived: () => archived,
    start: (_t, m) => {
      started.push(m.text);
    },
    steer: () => false,
    unsteer: () => false,
    cancel: () => {},
    onChanged: () => {},
    stallMs: 40,
    now: () => now,
  });

  queue.noteActivity(T);
  queue.addBotMessage(T, {
    text: 'Should not unarchive',
    attachments: [],
    intent: {kind: 'task', fromId: 'bot-1', fromName: 'Bot'},
  });

  assert.equal(queue.botQueueState(T).paused, true);
  archived = true;
  now += 50;
  await new Promise(resolve => setTimeout(resolve, 60));

  assert.deepEqual(started, []);
  assert.deepEqual(queue.list(T), []);
  queue.dispose();
});

test('failed send() restores bot queue message and pause state cleanly', () => {
  const now = 1_000;
  let shouldThrow = true;
  const started: string[] = [];

  const queue = new MessageQueue({
    running: () => false,
    held: () => false,
    start: (_t, m) => {
      if (shouldThrow) throw new Error('boom');
      started.push(m.text);
    },
    steer: () => false,
    unsteer: () => false,
    cancel: () => {},
    onChanged: () => {},
    stallMs: 60_000,
    now: () => now,
  });

  queue.noteActivity(T);
  queue.addBotMessage(T, {
    text: 'Retryable bot item',
    attachments: [],
    intent: {kind: 'task', fromId: 'bot-1', fromName: 'Bot'},
  });

  assert.equal(queue.botQueueState(T).paused, true);

  // Manual resume tries to send; start() throws, so the message stays queued and pause state is recalculated.
  queue.setBotQueuePaused(T, false);
  assert.equal(queue.list(T).length, 1);
  assert.equal(queue.botQueueState(T).paused, false);

  // If user starts composing after a failed send, pause state still reflects typing cleanly.
  queue.setComposing(T, true);
  assert.equal(queue.botQueueState(T).paused, true);
  assert.equal(queue.botQueueState(T).reason, 'typing');

  shouldThrow = false;
  queue.setBotQueuePaused(T, false);
  assert.deepEqual(started, ['Retryable bot item']);
  queue.dispose();
});

test('held add() and contextFull keep automated bot messages queued until a turn completes', async () => {
  let contextFull = true;
  const started: string[] = [];

  const queue = new MessageQueue({
    running: () => false,
    held: () => false,
    contextFull: () => contextFull,
    start: (_t, m) => {
      started.push(m.text);
    },
    steer: () => false,
    unsteer: () => false,
    cancel: () => {},
    onChanged: () => {},
    stallMs: 0,
  });

  // Held regular message (e.g. bot trigger while context-full) queues instead of starting a turn.
  const triggerId = queue.add(
    T,
    {
      text: 'Trigger event',
      attachments: [],
      intent: {
        kind: 'trigger',
        triggerId: 'tr-1',
        event: 'thread.finished',
        summary: 'x',
      },
    },
    {hold: true},
  );

  assert.ok(triggerId);
  assert.deepEqual(started, []);
  assert.equal(queue.list(T).length, 1);

  // Bot-queued message also waits while contextFull is true.
  const botMsgId = queue.addBotMessage(T, {
    text: 'Bot task',
    attachments: [],
    intent: {kind: 'task', fromId: 'bot-1', fromName: 'Bot'},
  });

  assert.ok(botMsgId);
  assert.deepEqual(started, []);

  // Another context-full turn does not drain waiting messages.
  queue.onEvent({
    sessionId: T,
    seq: 1,
    type: 'turn.finished',
    status: 'context-full',
    usage: {inputTokens: 0, outputTokens: 0},
    durationMs: 1,
  });

  await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual(started, []);

  // Once the user condenses and a turn completes, the waiting trigger drains automatically.
  contextFull = false;
  queue.onEvent({
    sessionId: T,
    seq: 2,
    type: 'turn.finished',
    status: 'completed',
    usage: {inputTokens: 1, outputTokens: 1},
    durationMs: 1,
  });

  await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual(started, ['Trigger event']);
  queue.dispose();
});

test('botHeld keeps bot messages queued on idle threads without blocking regular messages, and takeBotMessages extracts matching ones', () => {
  let botHeld = true;
  const started: string[] = [];

  const queue = new MessageQueue({
    running: () => false,
    held: () => false,
    botHeld: () => botHeld,
    start: (_t, m) => {
      started.push(m.text);
    },
    steer: () => false,
    unsteer: () => false,
    cancel: () => {},
    onChanged: () => {},
    stallMs: 0,
  });

  const botMsgId = queue.addBotMessage(T, {
    text: 'Stage bot feedback',
    attachments: [],
    intent: {kind: 'task', fromId: 'stage-bot', fromName: 'Prepare Challenger'},
  });

  const otherBotMsgId = queue.addBotMessage(T, {
    text: 'Other bot note',
    attachments: [],
    intent: {kind: 'task', fromId: 'other-bot', fromName: 'Other Bot'},
  });

  assert.ok(botMsgId);
  assert.ok(otherBotMsgId);
  assert.deepEqual(started, []);

  // Regular user messages are not blocked by botHeld.
  const regularId = queue.add(T, {text: 'Human message', attachments: []});
  assert.equal(regularId, null);
  assert.deepEqual(started, ['Human message']);

  // Extracting only stage-bot messages leaves unrelated bot messages queued.
  const taken = queue.takeBotMessages(T, new Set(['stage-bot']));
  assert.deepEqual(
    taken.map(m => m.text),
    ['Stage bot feedback'],
  );

  assert.deepEqual(
    queue.list(T).map(m => m.text),
    ['Other bot note'],
  );

  // Releasing botHeld lets remaining bot messages drain.
  botHeld = false;
  queue.resume(T);
  assert.deepEqual(started, ['Human message', 'Other bot note']);
  queue.dispose();
});

/** A queue on an Orchestrator's thread `T`, whose round of child reports is open while `state.open`. */
function reportSetup() {
  const state = {
    open: true,
    running: false,
    now: 0,
    started: [] as OutgoingMessage[],
    steered: [] as string[],
  };

  const queue = new MessageQueue({
    running: () => state.running,
    held: () => false,
    roundOpen: () => state.open,
    start: (_t, m) => {
      state.started.push(m);
    },
    steer: (_t, m) => {
      state.steered.push(m.text);

      return true;
    },
    unsteer: () => false,
    cancel: () => {},
    onChanged: () => {},
    stallMs: 60_000,
    now: () => state.now,
  });

  const report = (child: string, text: string) =>
    queue.addBotMessage(
      T,
      {
        text: `[From the thread "${child}" (id ${child})] Child outcome (information only, not a new request):\n${text}\n\nContinue in the child thread: [${child}](werk://thread/${child})`,
        attachments: [],
        intent: {kind: 'thread', threadId: child, title: child},
      },
      {report: true},
    );

  return {state, queue, report};
}

test('child reports are held while the round is open, then go out as one turn with each attributed', () => {
  const {state, queue, report} = reportSetup();
  queue.noteActivity(T);
  assert.ok(report('a', 'A is done.'));
  assert.ok(report('b', 'B is done.'));
  assert.equal(state.started.length, 0);
  assert.deepEqual(queue.botQueueState(T), {paused: true, reason: 'children'});

  // A sibling finishing while another still works changes nothing.
  queue.recheckReports(T);
  assert.equal(state.started.length, 0);

  // The last child went idle: one turn, right away although the thread was active a moment ago.
  state.open = false;
  queue.recheckReports(T);
  assert.equal(state.started.length, 1);
  const {text, intent} = state.started[0]!;
  assert.match(text, /^Child outcomes from 2 threads/);
  assert.match(
    text,
    /=== Report 1 of 2, from the thread "a" \(id a\) ===\nA is done\.\n\nContinue in the child thread: \[a\]\(werk:\/\/thread\/a\)\n\n=== Report 2 of 2, from the thread "b" \(id b\) ===\nB is done\./,
  );

  assert.match(text, /\[b\]\(werk:\/\/thread\/b\)$/);
  assert.deepEqual(intent, {kind: 'thread', threadId: '', title: '2 threads'});
  assert.deepEqual(queue.list(T), []);
  queue.dispose();
});

test('a report with no round open goes out at once, as it was written', () => {
  const {state, queue, report} = reportSetup();
  state.open = false;
  assert.equal(report('a', 'A is done.'), null);
  assert.match(
    state.started[0]!.text,
    /^\[From the thread "a" \(id a\)\] Child/,
  );

  assert.match(state.started[0]!.text, /\(werk:\/\/thread\/a\)$/);
  queue.dispose();
});

test('a later report from the same child replaces its earlier ones, and says how many', () => {
  const {state, queue, report} = reportSetup();
  report('a', 'First.');
  report('b', 'B is done.');
  report('a', 'Second.');
  report('a', 'Third.');
  assert.deepEqual(
    queue
      .list(T)
      .map(m => [
        m.intent?.kind === 'thread' && m.intent.threadId,
        m.report?.replaced,
      ]),
    [
      ['b', 0],
      ['a', 2],
    ],
  );

  state.open = false;
  queue.recheckReports(T);
  assert.equal(state.started.length, 1);
  const text = state.started[0]!.text;
  assert.doesNotMatch(text, /First|Second/);
  assert.match(
    text,
    /Third\.[\s\S]*\(This replaces 2 earlier reports from this thread in the same round; the child thread still has them\.\)$/,
  );

  queue.dispose();
});

test("the user's message takes the held reports into its own turn", async () => {
  const {state, queue, report} = reportSetup();
  report('a', 'A is done.');
  report('b', 'B is done.');

  // The user sends a message: it starts a turn outside the queue, and each report is handed to that turn.
  state.running = true;
  queue.onEvent({type: 'turn.started', sessionId: T, seq: 0} as CoreEvent);
  assert.equal(state.started.length, 0);
  assert.equal(state.steered.length, 2);
  assert.match(state.steered[0]!, /A is done\./);
  assert.match(state.steered[1]!, /B is done\./);

  state.steered.forEach(() =>
    queue.onEvent({type: 'turn.steered', sessionId: T, seq: 0} as CoreEvent),
  );

  assert.deepEqual(queue.list(T), []);

  // The turn ends with the round still open: nothing is left to send.
  queue.onEvent({
    type: 'turn.finished',
    sessionId: T,
    seq: 0,
    status: 'completed',
  } as CoreEvent);

  state.running = false;
  await new Promise(r => setImmediate(r));
  assert.equal(state.started.length, 0);
  queue.dispose();
});

test('typing, a manual pause and Resume still rule over held reports; other bot messages are not held', () => {
  const {state, queue, report} = reportSetup();
  queue.setComposing(T, true);
  report('a', 'A is done.');
  state.open = false;
  queue.recheckReports(T);
  assert.equal(state.started.length, 0);
  assert.deepEqual(queue.botQueueState(T), {paused: true, reason: 'typing'});

  // The box is empty: the settled round goes out without the stall wait.
  queue.setComposing(T, false);
  assert.equal(state.started.length, 1);

  // Resume sends reports whose round is still open.
  state.open = true;
  report('b', 'B is done.');
  queue.setBotQueuePaused(T, true);
  state.open = false;
  queue.recheckReports(T);
  assert.equal(state.started.length, 1);
  state.open = true;
  queue.setBotQueuePaused(T, false);
  assert.equal(state.started.length, 2);
  assert.match(state.started[1]!.text, /B is done\./);

  // A child's own message (a question) passes the reports held before it.
  report('a', 'A again.');
  state.now += 61_000;
  assert.equal(
    queue.addBotMessage(T, {
      text: 'Which database?',
      attachments: [],
      intent: {kind: 'thread', threadId: 'b', title: 'b'},
    }),
    null,
  );

  assert.equal(state.started.at(-1)?.text, 'Which database?');
  assert.deepEqual(
    queue.list(T).map(m => Boolean(m.report)),
    [true],
  );

  queue.dispose();
});

test('held reports move to the conversation that replaces their thread', () => {
  const {state, queue, report} = reportSetup();
  report('a', 'A is done.');
  queue.moveReports(T, 'fresh');
  assert.deepEqual(queue.list(T), []);
  assert.equal(queue.list('fresh').length, 1);
  assert.equal(state.started.length, 0);
  state.open = false;
  queue.recheckReports('fresh');
  assert.match(state.started[0]!.text, /A is done\./);
  queue.dispose();
});

test('reports the user paused by hand stay paused when they move to a new conversation', () => {
  const {state, queue, report} = reportSetup();
  report('a', 'A is done.');
  queue.setBotQueuePaused(T, true);
  state.open = false;
  queue.moveReports(T, 'fresh');
  assert.equal(state.started.length, 0);
  assert.deepEqual(queue.botQueueState('fresh'), {
    paused: true,
    reason: 'manual',
  });

  queue.setBotQueuePaused('fresh', false);
  assert.match(state.started[0]!.text, /A is done\./);
  queue.dispose();
});

test('clearing a queue that held messages says so, and an empty one stays silent', () => {
  const changed: [string, number][] = [];
  const queue = new MessageQueue({
    running: () => true,
    held: () => false,
    start: () => {},
    steer: () => false,
    unsteer: () => false,
    cancel: () => {},
    onChanged: (id, queued) => changed.push([id, queued.length]),
  });

  queue.clear(T);
  assert.deepEqual(changed, []);
  queue.add(T, {text: 'one', attachments: []});
  queue.clear(T);
  assert.deepEqual(changed.at(-1), [T, 0]);
  queue.dispose();
});
