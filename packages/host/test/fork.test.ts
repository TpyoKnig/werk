import assert from 'node:assert/strict';
import {test} from 'node:test';

import {type CoreEvent, STEERED} from '@n8n-werk/protocol';

import type {History} from '../src/stores/workspace-store.ts';
import {forkThreadData, rewindThreadData} from '../src/threads/fork.ts';
import {threadUsage} from '../src/usage.ts';

let seq = 0;
const ev = (e: object) => ({sessionId: 'src', seq: seq++, ...e}) as CoreEvent;
const usage = {inputTokens: 1, outputTokens: 1};
const turn = (text: string, input: number) => [
  ev({type: 'turn.started', text, at: 1}),
  ev({
    type: 'context.updated',
    contextTokens: input,
    step: {
      inputTokens: input,
      outputTokens: 0,
      cacheReadTokens: 0,
      cacheWriteTokens: 0,
    },
  }),
  ev({type: 'assistant.delta', text: `re: ${text}`}),
  ev({type: 'turn.finished', status: 'completed', usage}),
];

const events = [...turn('one', 10), ...turn('two', 20), ...turn('three', 30)];
const history: History = [
  {role: 'user', content: 'one'},
  {
    role: 'assistant',
    content: [
      {type: 'tool-call', toolCallId: 'c1', toolName: 'read_file', input: {}},
    ],
  },
  {
    role: 'tool',
    content: [
      {
        type: 'tool-result',
        toolCallId: 'c1',
        toolName: 'read_file',
        output: {type: 'text', value: 'x'},
      },
    ],
  },
  {role: 'assistant', content: 're: one'},
  {role: 'user', content: 'two'},
  {role: 'assistant', content: 're: two'},
  {role: 'user', content: 'three'},
  {role: 'assistant', content: 're: three'},
];

test('a fork keeps the turns up to the chosen point, renamed to the new thread', () => {
  const fork = forkThreadData({history, events}, 2, 'new');
  assert.equal(fork.events.length, 8);
  assert.equal(fork.events.at(-1)?.type, 'turn.finished');
  assert.ok(fork.events.every(e => e.sessionId === 'new'));
  assert.deepEqual(
    fork.history.map(m => m.role),
    ['user', 'assistant', 'tool', 'assistant', 'user', 'assistant'],
  );

  // The source is left alone.
  assert.equal(events[0]!.sessionId, 'src');
});

test('a message the user steered a turn with stays in that turn', () => {
  const steered: History = [
    ...history.slice(0, 3),
    {role: 'user', content: 'use tabs', providerOptions: STEERED},
    ...history.slice(3),
  ];

  const fork = forkThreadData({history: steered, events}, 1, 'new');
  assert.deepEqual(
    fork.history.map(m => m.role),
    ['user', 'assistant', 'tool', 'user', 'assistant'],
  );
});

test('forking after the last turn copies the whole thread', () => {
  const fork = forkThreadData({history, events}, 3, 'new');
  assert.equal(fork.events.length, events.length);
  assert.equal(fork.history.length, history.length);
});

test("a turn that hasn't finished can't be forked from", () => {
  const running = [...events, ev({type: 'turn.started', text: 'four'})];
  assert.throws(() =>
    forkThreadData(
      {history: [...history, {role: 'user', content: 'four'}], events: running},
      4,
      'n',
    ),
  );

  assert.throws(() => forkThreadData({history, events}, 0, 'n'));
});

test("history that doesn't line up with the turns is refused rather than cut wrongly", () => {
  assert.throws(
    () => forkThreadData({history: history.slice(4), events}, 1, 'n'),
    /matched/,
  );
});

test("a fork's usage leaves out the turns it inherited", () => {
  const fork = forkThreadData({history, events}, 2, 'new');
  const more = [...fork.events, ...turn('four', 40)];
  const meta = {
    id: 'new',
    projectId: 'p',
    createdAt: 1,
    updatedAt: 1,
    inheritedTurns: 2,
  };

  const [entry] = threadUsage(meta, more);
  assert.equal(entry?.calls, 1);
  assert.equal(entry?.usage.inputTokens, 40);
});

test('rewindThreadData cuts events and history in place while keeping the session id', () => {
  const cut = rewindThreadData({history, events}, 1);
  assert.equal(cut.events.length, 4);
  assert.equal(cut.events.at(-1)?.type, 'turn.finished');
  assert.ok(cut.events.every(e => e.sessionId === 'src'));
  assert.deepEqual(
    cut.history.map(m => m.role),
    ['user', 'assistant', 'tool', 'assistant'],
  );
});

test('rewindThreadData to 0 clears all turns so the first message can be edited', () => {
  const cut = rewindThreadData({history, events}, 0);
  assert.deepEqual(cut.events, []);
  assert.deepEqual(cut.history, []);
});

test('rewindThreadData rejects negative or unfinished turn counts', () => {
  assert.throws(() => rewindThreadData({history, events}, -1));
  const running = [...events, ev({type: 'turn.started', text: 'four'})];
  assert.throws(() =>
    rewindThreadData(
      {history: [...history, {role: 'user', content: 'four'}], events: running},
      4,
    ),
  );
});

test('forkThreadData strips provider-signed thinking blocks bound to the source conversation', () => {
  const signedHistory: History = [
    {role: 'user', content: 'one'},
    {
      role: 'assistant',
      content: [
        {
          type: 'reasoning',
          text: 'thought',
          providerOptions: {anthropic: {signature: 'ant-sig'}},
        },
        {
          type: 'text',
          text: 'done',
          providerOptions: {google: {thoughtSignature: 'gem-sig'}},
        },
      ],
    },
  ];

  const singleTurnEvents = [
    ev({type: 'turn.started', text: 'one'}),
    ev({type: 'turn.finished'}),
  ];

  const forked = forkThreadData(
    {history: signedHistory, events: singleTurnEvents},
    1,
    'fork-1',
  );

  const assistant = forked.history[1]!;
  assert.equal(assistant.role, 'assistant');
  assert.ok(Array.isArray(assistant.content));
  assert.equal(assistant.content.length, 1);
  assert.equal(assistant.content[0]?.type, 'text');
  assert.equal(assistant.content[0]?.providerOptions, undefined);
});
