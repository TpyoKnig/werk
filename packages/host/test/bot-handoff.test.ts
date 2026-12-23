import assert from 'node:assert/strict';
import {test} from 'node:test';

import type {CoreEvent} from '@n8n-werk/protocol';
import {MESSAGE_BOT} from '@n8n-werk/protocol/host-api/bots';

import {
  MAX_CHAIN,
  MAX_PER_TURN,
  MAX_ROUNDS,
  botHandoffTools,
  handoffReply,
  type HandoffDeps,
  botRequests,
  currentRequests,
  ENDED_FOR_MS,
  isOpenRequest,
  openRequestsNote,
  refusalsNote,
  refusedForAnswer,
  taskReply,
  withoutAddress,
} from '../src/bots/bot-handoff.ts';
import {botSettingsTools} from '../src/bots/bot-settings-tool.ts';
import type {StoredBot} from '../src/bots/bots.ts';
import type {OutgoingMessage} from '../src/threads/message-queue.ts';

function bot(id: string, name: string): StoredBot {
  return {
    id,
    name,
    job: `${name}'s job.`,
    mcpServers: [],
    access: {},
    rules: [],
    policy: 'ask',
    routines: [],
    projectId: `p-${id}`,
    threadId: `t-${id}`,
    createdAt: 0,
    updatedAt: 0,
  } as unknown as StoredBot;
}

/** The requests `me` handed that are still open, by bot and what they wait on. */
function openRequests(
  me: StoredBot,
  bots: StoredBot[],
  events: (threadId: string) => readonly CoreEvent[],
) {
  return botRequests(me, bots, {events})
    .filter(isOpenRequest)
    .map(r => ({
      name: r.toName,
      ...(r.waitingFor && {waitingFor: r.waitingFor}),
    }));
}

const MIRA = bot('a', 'Mira');
const SCOUT = bot('b', 'Scout');
const WATCH = bot('c', 'Watch');

/** A world of bot threads; what the tool sends is recorded, not run. */
function world(opts: {
  self?: StoredBot;
  bots?: StoredBot[];
  start?: CoreEvent;
  extra?: CoreEvent[];
}) {
  const events = new Map<string, CoreEvent[]>();
  const self = opts.self ?? MIRA;
  events.set(self.threadId, [
    opts.start ?? ({type: 'turn.started', at: 1} as unknown as CoreEvent),
    ...(opts.extra ?? []),
    {
      type: 'tool.started',
      callId: 'now',
      tool: MESSAGE_BOT,
    } as unknown as CoreEvent,
  ]);

  const sent: {threadId: string; message: OutgoingMessage}[] = [];
  const deps: HandoffDeps = {
    self: () => self,
    bots: () => opts.bots ?? [MIRA, SCOUT, WATCH],
    events: id => events.get(id) ?? [],
    send(threadId, message) {
      sent.push({threadId, message});
    },
  };

  return {deps, sent};
}

async function call(deps: HandoffDeps, input: {bot: string; message: string}) {
  const tool = botHandoffTools(deps).tools[MESSAGE_BOT];
  assert.ok(tool, 'the tool is offered');

  return tool.run(input, {
    signal: new AbortController().signal,
  } as never) as Promise<{
    ok: boolean;
    output?: string;
    error?: string;
    content?: string;
    summary?: string;
  }>;
}

const finished = (answer: string): CoreEvent[] =>
  [
    {type: 'turn.started', at: 2},
    {type: 'assistant.delta', text: answer},
    {type: 'turn.finished', status: 'completed', at: 3},
  ] as unknown as CoreEvent[];

const text = (r: object) => JSON.stringify(r);

test('every bot gets the handoff tool, even alone, with a description that lists no bots; other threads get none', () => {
  const {deps} = world({bots: [MIRA]});
  const tool = botHandoffTools(deps).tools[MESSAGE_BOT];
  assert.ok(tool);
  assert.doesNotMatch(String(tool.spec.description), /Scout|Watch/);
  assert.deepEqual(botHandoffTools({...deps, self: () => undefined}).tools, {});
});

/** Asks the bots note as it would be between steps. */
function rosterCheck(deps: HandoffDeps) {
  const source = botHandoffTools(deps).notes?.find(n => n.id === 'bot-roster');
  assert.ok(source);

  return async (last?: string) =>
    source.check({moment: 'step', ...(last !== undefined && {last})});
}

test('with no other bots yet, message_bot says so and how to get one', async () => {
  const {deps, sent} = world({bots: [MIRA]});
  const r = await call(deps, {bot: 'Ledger', message: 'Track my spending'});
  assert.equal(r.ok, false);
  assert.equal(sent.length, 0);
  assert.match(text(r), /no other bots yet/);
  assert.match(text(r), /werk_bots/);
  // And the note has nothing to say until there is one.
  assert.equal(await rosterCheck(deps)(), undefined);
});

test('the bots note lists the others, and is told again only when they change', async () => {
  const bots = [MIRA, SCOUT];
  const {deps} = world({bots});
  const check = rosterCheck({...deps, bots: () => bots});

  const first = await check();
  assert.ok(first);
  assert.match(first.text, /Scout \(Scout's job\.\)/);
  assert.doesNotMatch(first.text, /Mira/);
  assert.equal(await check(first.key), undefined);

  bots.push(WATCH);
  const second = await check(first.key);
  assert.ok(second);
  assert.match(second.text, /Scout.*Watch/);

  bots.splice(1);
  assert.match((await check(second.key))?.text ?? '', /no other bots now/);
});

test('a bot makes another bot, then hands it work in the same turn', async () => {
  const me = {...MIRA, canCreateBots: true, policy: 'yolo'} as StoredBot;
  const LEDGER = bot('l', 'Ledger');
  const bots: StoredBot[] = [me];
  const {deps, sent} = world({self: me});
  const handoffDeps: HandoffDeps = {...deps, bots: () => bots};
  const ctx = {signal: new AbortController().signal} as never;

  // Both tools are built once, at the start of the turn, while Mira is alone.
  const handoff = botHandoffTools(handoffDeps);
  const settings = botSettingsTools({
    self: () => me,
    bots: () => bots,
    events: deps.events,
    save(_id, input) {
      const made = {...LEDGER, name: input.name, job: input.job};
      bots.push(made);

      return made;
    },
    apps: () => [],
    knownModel: () => true,
    rebuild() {},
  }).tools.werk_bots!;

  const roster = handoff.notes!.find(n => n.id === 'bot-roster')!;
  assert.equal(await roster.check({moment: 'turn'}), undefined);

  const make = {action: 'create', name: 'Ledger', job: 'Tracks spending.'};
  const a = await settings.policy.approval?.(make, ctx);
  assert.ok(a && a.action.kind === 'app');
  const made = (await settings.run(make, {
    ...(ctx as object),
    approved: {kind: 'app', proposal: a.action.proposal},
  } as never)) as {ok: boolean; output?: string};

  assert.ok(made.ok);
  assert.match(text(made), /message_bot now/);

  // The next step's note names the new bot…
  const note = await roster.check({moment: 'step', step: 1});
  assert.match(note?.text ?? '', /Ledger \(Tracks spending\.\)/);

  // …and the tool built before it existed reaches it.
  const r = (await handoff.tools[MESSAGE_BOT]!.run(
    {bot: 'Ledger', message: 'Track my October spending'},
    ctx,
  )) as {ok: boolean};

  assert.equal(r.ok, true);
  assert.equal(sent.length, 1);
  assert.equal(sent[0]!.threadId, LEDGER.threadId);
  assert.match(sent[0]!.message.text, /Track my October spending/);
});

test('names the target by id as well as by name', async () => {
  const {deps, sent} = world({});
  const r = await call(deps, {bot: WATCH.id, message: 'x'});
  assert.equal(r.ok, true);
  assert.equal(sent[0]!.threadId, WATCH.threadId);
});

test("hands the message to the named bot, marked as from the sender, and doesn't wait for it", async () => {
  const {deps, sent} = world({});
  const r = await call(deps, {bot: 'scout', message: 'Find flights to Lisbon'});

  assert.equal(sent.length, 1);
  assert.equal(sent[0]!.threadId, SCOUT.threadId);
  assert.match(sent[0]!.message.text, /Mira/);
  assert.match(sent[0]!.message.text, /Find flights to Lisbon/);
  assert.deepEqual(sent[0]!.message.intent, {
    kind: 'bot',
    fromId: MIRA.id,
    fromName: 'Mira',
    chain: [MIRA.id],
  });

  assert.equal(r.ok, true);
  assert.match(text(r), /arrives as a new message/);
});

test('refuses an unknown bot and names the ones there are', async () => {
  const {deps, sent} = world({});
  const r = await call(deps, {bot: 'Ledger', message: 'x'});
  assert.equal(sent.length, 0);
  assert.match(text(r), /no other bot called Ledger/);
  assert.match(text(r), /Scout, Watch/);
});

test("won't send a request back to a bot already on it", async () => {
  const {deps, sent} = world({
    self: SCOUT,
    start: {
      type: 'turn.started',
      at: 1,
      intent: {
        kind: 'bot',
        fromId: MIRA.id,
        fromName: 'Mira',
        chain: [MIRA.id],
      },
    } as unknown as CoreEvent,
  });

  const r = await call(deps, {bot: 'Mira', message: 'which dates?'});
  assert.equal(sent.length, 0);
  assert.match(text(r), /already working on this request/);
});

test('an answer to what a bot asked in an earlier turn goes back as its answer, not a new request', async () => {
  const asked = {
    type: 'turn.started',
    at: 0,
    intent: {
      kind: 'bot',
      fromId: MIRA.id,
      fromName: 'Mira',
      chain: [MIRA.id],
    },
  } as unknown as CoreEvent;

  // Scout finished Mira's request earlier; now a thread it started reports back.
  const {deps, sent} = world({
    self: SCOUT,
    start: {
      type: 'turn.started',
      at: 5,
      intent: {kind: 'task-reply', threadId: 't1', title: 'Flights'},
    } as unknown as CoreEvent,
  });

  const events = deps.events;
  deps.events = id =>
    id === SCOUT.threadId ? [asked, ...events(id)] : events(id);

  const r = await call(deps, {
    bot: 'Mira',
    message: 'Here are the rest of the flights.',
    answering: true,
  } as never);

  assert.equal(r.ok, true);
  assert.equal(sent.length, 1);
  assert.equal(sent[0]!.threadId, MIRA.threadId);
  assert.match(sent[0]!.message.text, /^\[Answer from Scout\] Here are/);
  assert.deepEqual(sent[0]!.message.intent, {
    kind: 'bot-reply',
    fromId: SCOUT.id,
    fromName: 'Scout',
    chain: [],
    round: 1,
  });
});

test('reporting back to a bot that asked, when work came back, is an answer even without saying so', async () => {
  const asked = {
    type: 'turn.started',
    at: 0,
    intent: {kind: 'bot', fromId: MIRA.id, fromName: 'Mira', chain: [MIRA.id]},
  } as unknown as CoreEvent;

  const {deps, sent} = world({
    self: SCOUT,
    start: {
      type: 'turn.started',
      at: 5,
      intent: {kind: 'task-reply', threadId: 't1', title: 'Flights'},
    } as unknown as CoreEvent,
  });

  const events = deps.events;
  deps.events = id =>
    id === SCOUT.threadId ? [asked, ...events(id)] : events(id);

  const r = await call(deps, {
    bot: 'Mira',
    message: 'Here are the rest of the flights.',
  } as never);

  assert.equal(r.ok, true);
  assert.match(sent[0]!.message.text, /^\[Answer from Scout\]/);
  assert.equal(sent[0]!.message.intent?.kind, 'bot-reply');
});

test('answering refuses a bot that never asked, and one asking in this very turn', async () => {
  const never = world({self: SCOUT});
  const r1 = await call(never.deps, {
    bot: 'Mira',
    message: 'x',
    answering: true,
  } as never);

  assert.equal(never.sent.length, 0);
  assert.match(text(r1), /never asked you/);

  const now = world({
    self: SCOUT,
    start: {
      type: 'turn.started',
      at: 1,
      intent: {
        kind: 'bot',
        fromId: MIRA.id,
        fromName: 'Mira',
        chain: [MIRA.id],
      },
    } as unknown as CoreEvent,
  });

  const r2 = await call(now.deps, {
    bot: 'Mira',
    message: 'x',
    answering: true,
  } as never);

  assert.equal(now.sent.length, 0);
  assert.match(text(r2), /goes back to it on its own/);
});

test('allows multi-hop chains up to MAX_CHAIN, blocks cycles, and stops once MAX_CHAIN is reached', async () => {
  const bots = Array.from({length: MAX_CHAIN + 1}, (_, i) =>
    bot(`b${i}`, `Bot${i}`),
  );

  // A 4-level hierarchy A -> B -> C -> D succeeds (chain length 3 < MAX_CHAIN).
  const level3 = world({
    self: bots[2]!,
    bots,
    start: {
      type: 'turn.started',
      at: 1,
      intent: {
        kind: 'bot',
        fromId: bots[1]!.id,
        fromName: bots[1]!.name,
        chain: [bots[0]!.id, bots[1]!.id],
      },
    } as unknown as CoreEvent,
  });

  const okHop = await call(level3.deps, {bot: bots[3]!.name, message: 'x'});
  assert.equal(okHop.ok, true);
  assert.equal(level3.sent.length, 1);
  assert.deepEqual(level3.sent[0]!.message.intent, {
    kind: 'bot',
    fromId: bots[2]!.id,
    fromName: bots[2]!.name,
    chain: [bots[0]!.id, bots[1]!.id, bots[2]!.id],
  });

  // Cycle back to an earlier bot in the 4-level chain is still blocked.
  const cycle = await call(level3.deps, {bot: bots[0]!.name, message: 'x'});
  assert.equal(cycle.ok, false);
  assert.match(text(cycle), /already working on this request/);

  // Once the request has already passed through MAX_CHAIN bots, the next hop is refused.
  const atLimit = world({
    self: bots[MAX_CHAIN - 1]!,
    bots,
    start: {
      type: 'turn.started',
      at: 1,
      intent: {
        kind: 'bot',
        fromId: bots[MAX_CHAIN - 2]!.id,
        fromName: bots[MAX_CHAIN - 2]!.name,
        chain: bots.slice(0, MAX_CHAIN - 1).map(b => b.id),
      },
    } as unknown as CoreEvent,
  });

  const refused = await call(atLimit.deps, {
    bot: bots[MAX_CHAIN]!.name,
    message: 'x',
  });

  assert.equal(refused.ok, false);
  assert.equal(atLimit.sent.length, 0);
  assert.match(text(refused), new RegExp(`went through ${MAX_CHAIN} bots`));
});

const completedHandoff = (callId: string, ok = true): CoreEvent[] =>
  [
    // Mirrors real streaming + ToolRunner: two tool.started events per call, then tool.finished.
    {type: 'tool.started', callId, tool: MESSAGE_BOT},
    {type: 'tool.started', callId, tool: MESSAGE_BOT, input: {bot: 'Scout'}},
    {type: 'tool.finished', callId, ok, summary: ok ? 'Asked Scout' : 'Failed'},
  ] as unknown as CoreEvent[];

test('allows a set number of accepted handoffs per turn, then refuses', async () => {
  const before = Array.from({length: MAX_PER_TURN}, (_, i) =>
    completedHandoff(`c${i}`, true),
  ).flat();

  const {deps, sent} = world({extra: before});
  const r = await call(deps, {bot: 'Scout', message: 'x'});
  assert.equal(r.ok, false);
  assert.equal(sent.length, 0);
  assert.match(text(r), new RegExp(`handed off ${MAX_PER_TURN} times`));

  const fine = world({extra: before.slice(3)});
  const okRes = await call(fine.deps, {bot: 'Scout', message: 'x'});
  assert.equal(okRes.ok, true);
  assert.equal(fine.sent.length, 1);
});

test('parallel fan-out with pre-emitted tool.started events succeeds up to MAX_PER_TURN and only rejects overflow', async () => {
  const reports = Array.from({length: MAX_PER_TURN + 3}, (_, i) =>
    bot(`em-${i}`, `EM${i}`),
  );

  const events: CoreEvent[] = [
    {
      type: 'turn.started',
      seq: 1,
      at: 10,
      intent: {
        kind: 'bot',
        fromId: WATCH.id,
        fromName: 'Watch',
        chain: [WATCH.id],
      },
    } as unknown as CoreEvent,
    // Streaming emits tool.started (without input) for every parallel call in the step before any run() executes,
    // and ToolRunner emits a second tool.started (with input) when each call runs.
    ...reports.map(
      (b, i) =>
        ({
          type: 'tool.started',
          callId: `p${i}`,
          tool: MESSAGE_BOT,
        }) as unknown as CoreEvent,
    ),
    ...reports.map(
      (b, i) =>
        ({
          type: 'tool.started',
          callId: `p${i}`,
          tool: MESSAGE_BOT,
          input: {bot: b.name, message: 'status?'},
        }) as unknown as CoreEvent,
    ),
  ];

  const sent: {threadId: string; message: OutgoingMessage}[] = [];
  const tool = botHandoffTools({
    self: () => MIRA,
    bots: () => [MIRA, WATCH, ...reports],
    events: id => (id === MIRA.threadId ? events : []),
    send(threadId, message) {
      sent.push({threadId, message});
    },
  }).tools[MESSAGE_BOT]!;

  const ctx = {signal: new AbortController().signal} as never;
  const results = (await Promise.all(
    reports.map(b => tool.run({bot: b.name, message: 'status?'}, ctx)),
  )) as {ok: boolean; output?: string; error?: string}[];

  assert.equal(sent.length, MAX_PER_TURN);
  assert.equal(results.filter(r => r.ok).length, MAX_PER_TURN);
  const rejected = results.filter(r => !r.ok);
  assert.equal(rejected.length, 3);

  for (const r of rejected) {
    assert.match(text(r), new RegExp(`handed off ${MAX_PER_TURN} times`));
  }
});

test('failed message_bot calls do not consume handoff budget', async () => {
  const reports = Array.from({length: MAX_PER_TURN}, (_, i) =>
    bot(`em-${i}`, `EM${i}`),
  );

  // Prior failed message_bot calls in the event log should not count.
  const events: CoreEvent[] = [
    {type: 'turn.started', seq: 1, at: 1} as unknown as CoreEvent,
    ...Array.from({length: MAX_PER_TURN}, (_, i) =>
      completedHandoff(`fail-${i}`, false),
    ).flat(),
  ];

  const sent: {threadId: string; message: OutgoingMessage}[] = [];
  const tool = botHandoffTools({
    self: () => MIRA,
    bots: () => [MIRA, ...reports],
    events: id => (id === MIRA.threadId ? events : []),
    send(threadId, message) {
      sent.push({threadId, message});
    },
  }).tools[MESSAGE_BOT]!;

  const ctx = {signal: new AbortController().signal} as never;

  // Live failed calls (unknown bot) also must not consume budget.
  for (let i = 0; i < 4; i++) {
    const bad = (await tool.run({bot: 'Nobody', message: 'x'}, ctx)) as {
      ok: boolean;
    };

    assert.equal(bad.ok, false);
  }

  // All MAX_PER_TURN valid calls still succeed.
  for (const b of reports) {
    const r = (await tool.run({bot: b.name, message: 'go'}, ctx)) as {
      ok: boolean;
    };

    assert.equal(r.ok, true);
  }

  assert.equal(sent.length, MAX_PER_TURN);
});

test('a fresh [From <bot>] turn gets a clean per-turn handoff budget on the same tool instance', async () => {
  const reports = Array.from({length: 8}, (_, i) => bot(`em-${i}`, `EM${i}`));
  const events: CoreEvent[] = [
    {
      type: 'turn.started',
      seq: 1,
      at: 1,
      intent: {
        kind: 'bot',
        fromId: WATCH.id,
        fromName: 'Watch',
        chain: [WATCH.id],
      },
    } as unknown as CoreEvent,
  ];

  const sent: {threadId: string; message: OutgoingMessage}[] = [];
  const tool = botHandoffTools({
    self: () => MIRA,
    bots: () => [MIRA, WATCH, ...reports],
    events: id => (id === MIRA.threadId ? events : []),
    send(threadId, message) {
      sent.push({threadId, message});
    },
  }).tools[MESSAGE_BOT]!;

  const ctx = {signal: new AbortController().signal} as never;

  // Turn 1: exhaust the full budget.
  for (let i = 0; i < MAX_PER_TURN; i++) {
    const b = reports[i % reports.length]!;
    const r = (await tool.run({bot: b.name, message: `t1-${i}`}, ctx)) as {
      ok: boolean;
    };

    assert.equal(r.ok, true);
    events.push(...completedHandoff(`t1-${i}`, true));
  }

  const over = (await tool.run(
    {bot: reports[0]!.name, message: 'overflow'},
    ctx,
  )) as {ok: boolean};

  assert.equal(over.ok, false);
  assert.equal(sent.length, MAX_PER_TURN);

  // Turn 2: brand-new [From Watch] turn resets the budget cleanly.
  events.push({
    type: 'turn.started',
    seq: 100,
    at: 2,
    intent: {
      kind: 'bot',
      fromId: WATCH.id,
      fromName: 'Watch',
      chain: [WATCH.id],
    },
  } as unknown as CoreEvent);

  const batch2 = (await Promise.all(
    reports.map(b => tool.run({bot: b.name, message: 't2'}, ctx)),
  )) as {ok: boolean}[];

  assert.equal(
    batch2.every(r => r.ok),
    true,
  );

  assert.equal(sent.length, MAX_PER_TURN + reports.length);
});

const handoff = (chain: string[], round?: number): CoreEvent =>
  ({
    type: 'turn.started',
    at: 2,
    intent: {
      kind: 'bot',
      fromId: MIRA.id,
      fromName: 'Mira',
      chain,
      ...(round && {round}),
    },
  }) as unknown as CoreEvent;

test('when the other bot finishes, its answer goes back to the sender as a new message', () => {
  const [, ...rest] = finished('Three flights under €300.');
  const reply = handoffReply(
    SCOUT,
    [handoff([MIRA.id]), ...rest],
    [MIRA, SCOUT],
  );

  assert.ok(reply);
  assert.equal(reply.threadId, MIRA.threadId);
  assert.match(
    reply.message.text,
    /^\[Answer from Scout\] Three flights under €300\./,
  );

  assert.deepEqual(reply.message.intent, {
    kind: 'bot-reply',
    fromId: SCOUT.id,
    fromName: 'Scout',
    chain: [],
    round: 1,
  });
});

test('says so when the other bot failed, and stays quiet when the user stopped it', () => {
  const failed = handoffReply(
    SCOUT,
    [
      handoff([MIRA.id]),
      {
        type: 'turn.finished',
        status: 'failed',
        error: 'no key',
        at: 3,
      } as unknown as CoreEvent,
    ],
    [MIRA, SCOUT],
  );

  assert.match(failed!.message.text, /couldn't finish this: no key/);
  assert.equal(
    failed!.message.intent?.kind === 'bot-reply' &&
      failed!.message.intent.failed,
    true,
  );

  const stopped = handoffReply(
    SCOUT,
    [
      handoff([MIRA.id]),
      {
        type: 'turn.finished',
        status: 'cancelled',
        at: 3,
      } as unknown as CoreEvent,
    ],
    [MIRA, SCOUT],
  );

  assert.equal(stopped, null);
  // A turn the user started gets no reply sent anywhere.
  assert.equal(handoffReply(SCOUT, finished('hi'), [MIRA, SCOUT]), null);
});

test('a request cut off by the app closing still answers the sender once the resumed turn finishes', () => {
  const cut = [
    handoff([MIRA.id]),
    {
      type: 'approval.request',
      requestId: 'r1',
      action: {kind: 'mcp', server: 'browser', tool: 'browser_open'},
    },
    {type: 'turn.finished', status: 'interrupted', at: 3},
  ] as unknown as CoreEvent[];

  // Cut off: nothing goes back yet.
  assert.equal(handoffReply(SCOUT, cut, [MIRA, SCOUT]), null);

  const resumed = [
    ...cut,
    {type: 'turn.started', at: 4, intent: {kind: 'resume'}},
  ] as unknown as CoreEvent[];

  const ev = () => resumed;
  // While the resumed turn runs, the sender still sees the request open.
  assert.deepEqual(openRequests(MIRA, [MIRA, SCOUT], ev), [{name: 'Scout'}]);

  resumed.push(
    {
      type: 'assistant.delta',
      text: 'Two flights on Monday.',
    } as unknown as CoreEvent,
    {type: 'turn.finished', status: 'completed', at: 5} as unknown as CoreEvent,
  );

  const reply = handoffReply(SCOUT, resumed, [MIRA, SCOUT]);
  assert.equal(reply?.threadId, MIRA.threadId);
  assert.match(
    reply!.message.text,
    /^\[Answer from Scout\] Two flights on Monday\./,
  );

  assert.deepEqual(openRequests(MIRA, [MIRA, SCOUT], ev), []);
});

test('with the answer back, the sender can ask again, but only so many rounds', async () => {
  const back = (round: number): CoreEvent =>
    ({
      type: 'turn.started',
      at: 4,
      intent: {
        kind: 'bot-reply',
        fromId: SCOUT.id,
        fromName: 'Scout',
        chain: [],
        round,
      },
    }) as unknown as CoreEvent;

  const again = world({start: back(1)});
  await call(again.deps, {bot: 'Scout', message: 'and in May?'});
  assert.equal(again.sent.length, 1);
  assert.deepEqual(again.sent[0]!.message.intent, {
    kind: 'bot',
    fromId: MIRA.id,
    fromName: 'Mira',
    chain: [MIRA.id],
    round: 1,
  });

  const done = world({start: back(MAX_ROUNDS)});
  const r = await call(done.deps, {bot: 'Scout', message: 'and June?'});
  assert.equal(done.sent.length, 0);
  assert.match(text(r), /back and forth/);
});

const TASK = {id: 'task-1', title: 'Explore sidebar designs'};

const briefed = {
  type: 'turn.started',
  at: 2,
  intent: {kind: 'task', fromId: MIRA.id, fromName: 'Mira'},
} as unknown as CoreEvent;

test("a thread a bot started sends its answer back to the bot, titled, once it's done", () => {
  const [, ...rest] = finished('Three options, in pages/sidebar.');
  const posted: {threadId: string; text: string}[] = [];
  const reply = taskReply(TASK, [briefed, ...rest], MIRA, (threadId, m) =>
    posted.push({threadId, text: m.text}),
  );

  assert.ok(reply);
  assert.equal(reply.threadId, MIRA.threadId);
  // Given somewhere to post, it sends the same answer there, once.
  assert.deepEqual(posted, [
    {threadId: MIRA.threadId, text: reply.message.text},
  ]);

  assert.equal(
    reply.message.text,
    '[Message from Explore sidebar designs] Three options, in pages/sidebar.',
  );

  assert.deepEqual(reply.message.intent, {
    kind: 'task-reply',
    threadId: TASK.id,
    title: TASK.title,
  });
});

test('a resumed task still answers; a later turn the user started there, or a stopped one, does not', () => {
  const resumed = [
    briefed,
    {type: 'turn.finished', status: 'interrupted', at: 3},
    {type: 'turn.started', at: 4, intent: {kind: 'resume'}},
    {type: 'assistant.delta', text: 'Done.'},
    {type: 'turn.finished', status: 'completed', at: 5},
  ] as unknown as CoreEvent[];

  assert.match(taskReply(TASK, resumed, MIRA)!.message.text, /Done\.$/);

  const [, ...rest] = finished('ok');
  assert.equal(
    taskReply(TASK, [briefed, ...rest, ...finished('more')], MIRA),
    null,
  );

  const stopped = [
    briefed,
    {type: 'turn.finished', status: 'cancelled', at: 3},
  ] as unknown as CoreEvent[];

  assert.equal(taskReply(TASK, stopped, MIRA), null);
  // Started by another bot than the one whose thread started it: not sent.
  assert.equal(taskReply(TASK, [briefed, ...rest], SCOUT), null);
});

test("a bot learns that a bot it asked is stuck on the user's go-ahead, and on what, until it answers", () => {
  const asked = {
    type: 'turn.started',
    at: 5,
    text: '[From Mira] Find flights',
    intent: {kind: 'bot', fromId: MIRA.id, fromName: 'Mira', chain: [MIRA.id]},
  };

  const card = {
    type: 'approval.request',
    requestId: 'r1',
    action: {
      kind: 'mcp',
      server: 'browser',
      tool: 'browser_open',
      summary: 'open Google Flights for Berlin to Chennai',
    },
  };

  const scout: CoreEvent[] = [asked, card] as unknown as CoreEvent[];
  const watch: CoreEvent[] = [{...asked, at: 6}] as unknown as CoreEvent[];
  const threads = new Map([
    [SCOUT.threadId, scout],
    [WATCH.threadId, watch],
  ]);

  const ev = (id: string) => threads.get(id) ?? [];

  const open = openRequests(MIRA, [MIRA, SCOUT, WATCH], ev);
  assert.deepEqual(open, [
    {
      name: 'Scout',
      waitingFor: 'open Google Flights for Berlin to Chennai',
    },
    {name: 'Watch'},
  ]);

  const note = openRequestsNote(
    botRequests(MIRA, [MIRA, SCOUT, WATCH], {events: ev}),
  )!;

  assert.match(
    note,
    /Scout \("Find flights"\) is waiting on the user's go-ahead.*Google Flights/,
  );

  assert.match(note, /Watch \("Find flights"\) is still working on it/);

  // Approved: working again. Answered: no longer open. Another bot's request: not this one's.
  scout.push({
    type: 'approval.resolved',
    requestId: 'r1',
    approved: true,
  } as unknown as CoreEvent);

  assert.deepEqual(openRequests(MIRA, [MIRA, SCOUT], ev), [{name: 'Scout'}]);
  scout.push({
    type: 'turn.finished',
    status: 'completed',
  } as unknown as CoreEvent);

  assert.deepEqual(openRequests(MIRA, [MIRA, SCOUT], ev), []);
  assert.deepEqual(openRequests(SCOUT, [SCOUT, WATCH], ev), []);
  assert.equal(openRequestsNote([]), undefined);
});

test('a bot reading an answer is told what the user refused there, as fact', () => {
  const asked = {
    type: 'turn.started',
    at: 5,
    intent: {kind: 'bot', fromId: MIRA.id, fromName: 'Mira', chain: [MIRA.id]},
  };

  const card = (requestId: string, path: string) => ({
    type: 'approval.request',
    requestId,
    action: {kind: 'write', path, preview: ''},
  });

  const scout = [
    // An earlier request's refusal isn't this answer's.
    {...asked, at: 1},
    card('old', 'old.js'),
    {type: 'approval.resolved', requestId: 'old', approved: false},
    {type: 'turn.finished', status: 'completed'},
    asked,
    card('r1', 'cart.js'),
    {type: 'approval.resolved', requestId: 'r1', approved: false},
    card('r2', 'cart.js'),
    {type: 'approval.resolved', requestId: 'r2', approved: false},
    card('r3', 'notes.md'),
    {type: 'approval.resolved', requestId: 'r3', approved: true},
    // Nobody answered, or the script that asked ended first: not the user saying no.
    card('r4', 'skipped.js'),
    {
      type: 'approval.resolved',
      requestId: 'r4',
      approved: false,
      expired: true,
    },
    card('r5', 'withdrawn.js'),
    {
      type: 'approval.resolved',
      requestId: 'r5',
      approved: false,
      cancelled: true,
    },
    {type: 'turn.finished', status: 'completed'},
  ] as unknown as CoreEvent[];

  const answer = {
    type: 'turn.started',
    at: 9,
    intent: {kind: 'bot-reply', fromId: SCOUT.id, fromName: 'Scout', chain: []},
  };

  const mira: CoreEvent[] = [] as CoreEvent[];
  const threads = new Map([
    [SCOUT.threadId, scout],
    [MIRA.threadId, mira],
  ]);

  const ev = (id: string) => threads.get(id) ?? [];

  // A turn the user started reads no answer.
  assert.equal(refusedForAnswer(MIRA, [MIRA, SCOUT], ev), undefined);

  mira.push(answer as unknown as CoreEvent);
  const refused = refusedForAnswer(MIRA, [MIRA, SCOUT], ev);
  assert.deepEqual(refused, {name: 'Scout', asks: ['write cart.js']});
  assert.match(
    refusalsNote(refused!),
    /the user said no to its asking to write cart\.js/,
  );

  assert.match(refusalsNote(refused!), /at the foot of yours/);
});

test("an answer loses the asker's name it opens with, and nothing else", () => {
  assert.equal(
    withoutAddress("Mira, I haven't made it.", 'Mira'),
    "I haven't made it.",
  );

  assert.equal(withoutAddress('mira: done', 'Mira'), 'Done');
  assert.equal(
    withoutAddress('Mirage is a band.', 'Mira'),
    'Mirage is a band.',
  );

  assert.equal(
    withoutAddress('I asked Mira, then left.', 'Mira'),
    'I asked Mira, then left.',
  );
});

test('every request a bot handed out has a state read from the other conversation: stopped, failed, done, queued', () => {
  const ask = (seq: number, text: string, at: number) =>
    ({
      type: 'turn.started',
      seq,
      at,
      text: `[From Mira] ${text}`,
      intent: {
        kind: 'bot',
        fromId: MIRA.id,
        fromName: 'Mira',
        chain: [MIRA.id],
      },
    }) as unknown as CoreEvent;

  const end = (status: string) =>
    ({type: 'turn.finished', status}) as unknown as CoreEvent;

  const scout = [
    ask(1, 'Fix the totals', 100),
    end('completed'),
    ask(3, 'Add MAX_QTY', 200),
    end('cancelled'),
    ask(5, 'Run the tests', 300),
    end('failed'),
    // The user's own message: not a request.
    {type: 'turn.started', seq: 7, at: 400, text: 'hi'} as unknown as CoreEvent,
  ];

  const queued: OutgoingMessage[] = [
    {
      text: '[From Mira] Check VAT',
      attachments: [],
      intent: {
        kind: 'bot',
        fromId: MIRA.id,
        fromName: 'Mira',
        chain: [MIRA.id],
      },
    },
    {text: 'From the user', attachments: []},
  ];

  const all = botRequests(MIRA, [MIRA, SCOUT], {
    events: id => (id === SCOUT.threadId ? scout : []),
    queued: id => (id === SCOUT.threadId ? queued : []),
  });

  assert.deepEqual(
    all.map(r => [r.text, r.state]),
    [
      ['Fix the totals', 'done'],
      ['Add MAX_QTY', 'stopped'],
      ['Run the tests', 'failed'],
      ['Check VAT', 'queued'],
    ],
  );

  // Answered ones drop out; ended ones stay a day.
  assert.deepEqual(
    currentRequests(all, 1000).map(r => r.state),
    ['stopped', 'failed', 'queued'],
  );

  assert.deepEqual(
    currentRequests(all, 300 + ENDED_FOR_MS).map(r => r.state),
    ['queued'],
  );

  // The asking bot learns the stopped one won't answer, and the queued one hasn't started.
  const note = openRequestsNote(currentRequests(all, 1000))!;
  assert.match(note, /Scout \("Check VAT"\) hasn't started it yet/);
  assert.match(
    note,
    /stopped before they were answered[^]*Scout \("Add MAX_QTY"\)/,
  );

  assert.doesNotMatch(note, /Run the tests/);
});

test('a request cut off and never picked up counts as stopped once other work starts there', () => {
  const scout = [
    {
      type: 'turn.started',
      seq: 1,
      at: 1,
      text: '[From Mira] Fix it',
      intent: {
        kind: 'bot',
        fromId: MIRA.id,
        fromName: 'Mira',
        chain: [MIRA.id],
      },
    },
    {type: 'turn.started', seq: 2, at: 2, text: 'something else'},
  ] as unknown as CoreEvent[];

  assert.deepEqual(
    botRequests(MIRA, [MIRA, SCOUT], {events: () => scout}).map(r => r.state),
    ['stopped'],
  );
});

test("a working request carries the other bot's status line", () => {
  const scout = [
    {
      type: 'turn.started',
      seq: 1,
      at: 1,
      text: '[From Mira] Fix it',
      intent: {
        kind: 'bot',
        fromId: MIRA.id,
        fromName: 'Mira',
        chain: [MIRA.id],
      },
    },
  ] as unknown as CoreEvent[];

  const [r] = botRequests(MIRA, [MIRA, SCOUT], {
    events: id => (id === SCOUT.threadId ? scout : []),
    status: id => (id === SCOUT.id ? 'Reading cart.js' : undefined),
  });

  assert.equal(r?.state, 'working');
  assert.equal(r?.status, 'Reading cart.js');
  assert.equal(r?.id, `${SCOUT.id}:1`);
});
