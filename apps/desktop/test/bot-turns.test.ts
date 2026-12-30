import assert from 'node:assert/strict';
import {test} from 'node:test';

import type {CoreEvent} from '@n8n-werk/protocol';

import {
  botSteps,
  groupBotItems,
} from '../src/renderer/src/features/transcript/bot-turns.ts';
import {
  groupItems,
  groupItemsCached,
} from '../src/renderer/src/features/transcript/group-items.ts';
import {
  emptyTranscript,
  reduce,
} from '../src/renderer/src/features/transcript/transcript-reducer.ts';

let seq = 0;
const ev = (e: object) => ({sessionId: 't1', seq: seq++, ...e}) as CoreEvent;
const step = {
  inputTokens: 100,
  outputTokens: 20,
  cacheReadTokens: 0,
  cacheWriteTokens: 0,
};

const call = (id: string, tool: string, input: object = {}) => [
  ev({type: 'tool.started', callId: id, tool, input}),
  ev({type: 'tool.finished', callId: id, ok: true, summary: 'ok'}),
];

const working = [
  ev({type: 'turn.started', text: 'what did I do on friday?', at: 1}),
  ev({type: 'assistant.delta', text: 'Checking Linear for Friday.'}),
  ...call('c1', 'mcp__linear__list_issues'),
  ev({type: 'assistant.delta', text: 'Found 12, reading them.'}),
  ...call('c2', 'read_file', {path: 'notes.md'}),
];

const shape = (items: ReturnType<typeof groupBotItems>) =>
  items.map(g =>
    g.kind === 'assistant'
      ? `assistant: ${g.text}`
      : g.kind === 'worked'
        ? `worked: ${g.items.map(i => i.kind).join(', ')}`
        : g.kind,
  );

test("while a bot works, only its first words show; its steps and notes don't", () => {
  const t = reduce(emptyTranscript, {type: 'load', events: working});

  assert.deepEqual(shape(groupBotItems(t.items)), [
    'user',
    'assistant: Checking Linear for Friday.',
  ]);

  assert.deepEqual(botSteps(t.items), [
    'Used linear: list issues',
    'Read 1 file',
  ]);
});

test('the reply a bot is writing shows as it streams', () => {
  const t = reduce(emptyTranscript, {
    type: 'load',
    events: [...working, ev({type: 'assistant.delta', text: 'On Friday you'})],
  });

  assert.deepEqual(
    shape(groupBotItems(t.items)).at(-1),
    'assistant: On Friday you',
  );
});

test('a finished bot turn keeps its first words and answer, with its work folded under the answer', () => {
  const t = reduce(emptyTranscript, {
    type: 'load',
    events: [
      ...working,
      ev({type: 'assistant.delta', text: 'On Friday you closed 3 tickets.'}),
      ev({type: 'turn.finished', status: 'completed', usage: step}),
    ],
  });

  const grouped = groupBotItems(t.items);
  assert.deepEqual(shape(grouped), [
    'user',
    'assistant: Checking Linear for Friday.',
    'assistant: On Friday you closed 3 tickets.',
    'worked: activity, assistant, activity',
    'fork-point',
  ]);

  assert.equal(
    grouped.find(g => g.kind === 'worked' && g.bot) !== undefined,
    true,
  );
});

test('a bot another bot was asked stays in view, before the answer, while the work around it folds', () => {
  const t = reduce(emptyTranscript, {
    type: 'load',
    events: [
      ev({type: 'turn.started', text: 'flights from berlin?', at: 1}),
      ev({type: 'assistant.delta', text: 'Looking that up.'}),
      ...call('c1', 'read_file', {path: 'notes.md'}),
      ...call('c2', 'message_bot', {
        bot: 'Chief of Staff',
        message: 'Find flights',
      }),
      ev({type: 'assistant.delta', text: "I've asked Chief of Staff."}),
      ev({type: 'turn.finished', status: 'completed', usage: step}),
    ],
  });

  assert.deepEqual(shape(groupBotItems(t.items)), [
    'user',
    'assistant: Looking that up.',
    'asked-bot',
    "assistant: I've asked Chief of Staff.",
    'worked: activity',
    'fork-point',
  ]);
});

test("only a request still open shows how the asked bot is getting on; one it answered doesn't", () => {
  const ask = (n: string) => [
    ev({type: 'turn.started', text: 'flights?', at: 1}),
    ...call(`a${n}`, 'message_bot', {bot: 'Scout', message: 'Find flights'}),
    ev({type: 'assistant.delta', text: 'Asked Scout.'}),
    ev({type: 'turn.finished', status: 'completed', usage: step}),
  ];

  const t = reduce(emptyTranscript, {
    type: 'load',
    events: [
      ...ask('1'),
      ev({
        type: 'turn.started',
        text: '[Answer from Scout] TAP at 08:10',
        at: 2,
        intent: {
          kind: 'bot-reply',
          fromId: 'scout',
          fromName: 'Scout',
          chain: [],
          round: 1,
        },
      }),
      ev({type: 'assistant.delta', text: 'Scout found TAP.'}),
      ev({type: 'turn.finished', status: 'completed', usage: step}),
      ...ask('2'),
      ...ask('3'),
      ev({type: 'turn.started', text: 'and?', at: 3}),
    ],
  });

  // The second is still open but older than the third: Scout's state is about the latest, so only that one shows it.
  const cache = {current: null};
  for (const grouped of [
    groupBotItems(t.items),
    groupItemsCached(t.items, cache, groupBotItems),
  ])
    assert.deepEqual(
      grouped.filter(g => g.kind === 'asked-bot').map(g => g.answered ?? false),
      [true, true, false],
    );
});

test('a question or an approval the bot is waiting on stays in view', () => {
  const t = reduce(emptyTranscript, {
    type: 'load',
    events: [
      ...working,
      ev({
        type: 'tool.started',
        callId: 'c3',
        tool: 'mcp__linear__save_issue',
        input: {},
      }),
      ev({
        type: 'approval.request',
        requestId: 'q',
        callId: 'c3',
        action: {kind: 'mcp', server: 'linear', tool: 'save_issue', input: {}},
      }),
    ],
  });

  assert.deepEqual(shape(groupBotItems(t.items)).at(-1), 'approval');
});

test('a card skipped because nobody answered stays in view after the turn, so it can be run now; one refused folds', () => {
  const card = (id: string, expired: boolean) => [
    ev({
      type: 'tool.started',
      callId: `c-${id}`,
      tool: 'run_command',
      input: {},
    }),
    ev({
      type: 'approval.request',
      requestId: id,
      callId: `c-${id}`,
      action: {kind: 'exec', command: 'touch fares.txt', cwd: '/'},
    }),
    ev({
      type: 'approval.resolved',
      requestId: id,
      approved: false,
      ...(expired && {expired: true}),
    }),
    ev({type: 'tool.finished', callId: `c-${id}`, ok: false, summary: 'no'}),
  ];

  const t = reduce(emptyTranscript, {
    type: 'load',
    events: [
      ev({type: 'turn.started', text: 'save the fares', at: 1}),
      ev({type: 'assistant.delta', text: 'Saving the fares.'}),
      ...card('skipped', true),
      ...card('refused', false),
      ev({type: 'assistant.delta', text: 'I skipped saving the fares.'}),
      ev({type: 'turn.finished', status: 'completed', usage: step}),
    ],
  });

  const kept = (items: {kind: string; id?: string}[]) =>
    items.filter(g => g.kind === 'approval').map(g => g.id);

  assert.deepEqual(kept(groupBotItems(t.items)), ['skipped']);
  assert.deepEqual(kept(groupItems(t.items)), ['skipped']);
});

test('messages sent while the bot works show in order, each with its reply', () => {
  const burst = [
    ...working,
    ev({type: 'turn.steered', text: 'and monday?', at: 2}),
    ev({type: 'turn.replied', text: 'Adding Monday.', at: 2}),
    ...call('c3', 'mcp__linear__list_issues'),
    ev({type: 'turn.steered', text: 'tuesday too', at: 3}),
    ev({type: 'assistant.delta', text: 'Tuesday as well, then.'}),
    ...call('c4', 'mcp__linear__list_issues'),
  ];

  const t = reduce(emptyTranscript, {type: 'load', events: burst});
  assert.deepEqual(shape(groupBotItems(t.items)), [
    'user',
    'assistant: Checking Linear for Friday.',
    'user',
    'assistant: Adding Monday.',
    'user',
    'assistant: Tuesday as well, then.',
  ]);

  const done = reduce(t, {
    type: 'events',
    events: [
      ev({type: 'assistant.delta', text: 'Friday 3, Monday 2, Tuesday 4.'}),
      ev({type: 'turn.finished', status: 'completed', usage: step}),
    ],
  });

  const finished = shape(groupBotItems(done.items));
  assert.deepEqual(finished.slice(0, 7), [
    'user',
    'assistant: Checking Linear for Friday.',
    'user',
    'assistant: Adding Monday.',
    'user',
    'assistant: Tuesday as well, then.',
    'assistant: Friday 3, Monday 2, Tuesday 4.',
  ]);
});

test('an answer finished before the user wrote again stays in view, and the notes before it fold', () => {
  const t = reduce(emptyTranscript, {
    type: 'load',
    events: [
      ...working,
      ev({type: 'assistant.delta', text: 'You closed 12 issues.'}),
      ev({type: 'turn.steered', text: 'and monday?', at: 2}),
      ev({type: 'assistant.delta', text: 'Checking Monday.'}),
      ...call('c3', 'mcp__linear__list_issues'),
      ev({type: 'assistant.delta', text: 'Monday: 2.'}),
      ev({type: 'turn.finished', status: 'completed', usage: step}),
    ],
  });

  assert.deepEqual(shape(groupBotItems(t.items)).slice(0, -2), [
    'user',
    'assistant: Checking Linear for Friday.',
    'assistant: You closed 12 issues.',
    'user',
    'assistant: Checking Monday.',
    'assistant: Monday: 2.',
  ]);
});

const shownIn = (events: CoreEvent[]) =>
  shape(
    groupBotItems(reduce(emptyTranscript, {type: 'load', events}).items),
  ).filter(s => s.startsWith('assistant') || s === 'user');

test('a note said before a call folds the same after a reload, with a quick reply sent as the call was written', () => {
  const start = {type: 'tool.started', callId: 'c3', tool: 'read_file'};
  const input = {path: 'calendar.md'};
  const events = (calls: {written?: CoreEvent; run: CoreEvent}) => [
    ...working,
    ev({type: 'assistant.delta', text: 'Now the calendar.'}),
    ...(calls.written ? [calls.written] : []),
    ev({type: 'turn.steered', text: 'and monday?', at: 3}),
    ev({type: 'turn.replied', text: 'Adding Monday.', at: 3}),
    calls.run,
    ev({type: 'tool.finished', callId: 'c3', ok: true, summary: 'ok'}),
    ev({type: 'assistant.delta', text: 'Friday 3, Monday 2.'}),
    ev({type: 'turn.finished', status: 'completed', usage: step}),
  ];

  const folded = [
    'user',
    'assistant: Checking Linear for Friday.',
    'user',
    'assistant: Adding Monday.',
    'assistant: Friday 3, Monday 2.',
  ];

  assert.deepEqual(
    shownIn(
      events({
        written: ev({...start, at: 2}),
        run: ev({...start, at: 4, input}),
      }),
    ),
    folded,
  );

  // The saved thread keeps one start, where the call ran, with the time it was first written.
  assert.deepEqual(
    shownIn(events({run: ev({...start, at: 2, input})})),
    folded,
  );
});

test('an answer finished before a quick reply stays in view, whatever the bot does next', () => {
  const events = [
    ...working,
    ev({type: 'assistant.delta', text: 'You closed 12 issues.'}),
    ev({type: 'turn.steered', text: 'and monday?', at: 3}),
    ev({type: 'turn.replied', text: 'Adding Monday.', at: 3}),
    ev({
      type: 'tool.started',
      callId: 'c3',
      tool: 'read_file',
      at: 4,
      input: {},
    }),
    ev({type: 'tool.finished', callId: 'c3', ok: true, summary: 'ok'}),
    ev({type: 'assistant.delta', text: 'Monday: 2.'}),
    ev({type: 'turn.finished', status: 'completed', usage: step}),
  ];

  assert.deepEqual(shownIn(events), [
    'user',
    'assistant: Checking Linear for Friday.',
    'assistant: You closed 12 issues.',
    'user',
    'assistant: Adding Monday.',
    'assistant: Monday: 2.',
  ]);
});

test('other threads group as they always did', () => {
  const t = reduce(emptyTranscript, {
    type: 'load',
    events: [
      ...working,
      ev({type: 'assistant.delta', text: 'Done.'}),
      ev({type: 'turn.finished', status: 'completed', usage: step}),
    ],
  });

  const worked = groupItems(t.items).find(g => g.kind === 'worked');
  assert.ok(worked && worked.kind === 'worked' && !worked.bot);
});
