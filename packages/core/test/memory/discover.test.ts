import assert from 'node:assert/strict';
import {test} from 'node:test';

import {MockLanguageModelV4} from 'ai/test';

import {
  discoverProjectKnowledge,
  parseDiscovery,
} from '../../src/intelligence/memory/discover.ts';

const fact = {text: 'Rollbacks need a second approver.', thread: 't1'};

test('a reply is read as JSON, bare, fenced, among prose or as a bare array', () => {
  const object = JSON.stringify({
    facts: [{...fact, reversedBy: 't2'}],
    reversed: [{id: 'c1', thread: 't2'}],
  });

  const expected = {
    facts: [{...fact, reversedBy: 't2'}],
    reversed: [{id: 'c1', thread: 't2'}],
  };

  assert.deepEqual(parseDiscovery(object), expected);
  assert.deepEqual(parseDiscovery('```json\n' + object + '\n```'), expected);
  assert.deepEqual(
    parseDiscovery('Here you go:\n' + object + '\nDone.'),
    expected,
  );

  assert.deepEqual(parseDiscovery(JSON.stringify([fact])), {
    facts: [fact],
    reversed: [],
  });
});

test('malformed replies give what can be read, and nothing rather than an error', () => {
  assert.deepEqual(parseDiscovery(''), {facts: [], reversed: []});
  assert.deepEqual(parseDiscovery('I found nothing worth keeping.'), {
    facts: [],
    reversed: [],
  });

  assert.deepEqual(parseDiscovery('{"facts": [{"text": "cut off'), {
    facts: [],
    reversed: [],
  });

  // Rows without their text or thread, and rows that are not objects, are dropped.
  assert.deepEqual(
    parseDiscovery(
      JSON.stringify({
        facts: [
          fact,
          {text: 'No thread.'},
          {thread: 't1'},
          'text',
          null,
          {text: 7, thread: 't2'},
          {text: '  Spaced\n out. ', threadId: 't3', reversedBy: ''},
        ],
        reversed: [{id: 'c1'}, 'x'],
      }),
    ),
    {facts: [fact, {text: 'Spaced out.', thread: 't3'}], reversed: []},
  );

  assert.deepEqual(
    parseDiscovery(
      [
        'Facts:',
        '- [t1] Rollbacks need a second approver.',
        '2. T2: We ship on Fridays (reversed by t3)',
        'not a fact',
      ].join('\n'),
    ),
    {
      facts: [
        fact,
        {text: 'We ship on Fridays', thread: 't2', reversedBy: 't3'},
      ],
      reversed: [],
    },
  );
});

function model(text: string, seen: string[] = []) {
  return new MockLanguageModelV4({
    doGenerate: async ({prompt}) => {
      seen.push(JSON.stringify(prompt));

      return {
        content: [{type: 'text', text}],
        finishReason: {unified: 'stop', raw: 'stop'},
        usage: {
          inputTokens: {total: 10, noCache: 10, cacheRead: 0, cacheWrite: 0},
          outputTokens: {total: 5, text: 5, reasoning: 0},
        },
        warnings: [],
      };
    },
  });
}

const threads = [{id: 't1', title: 'Release "rules"', text: 'User: hello'}];

test('one call shows the threads, what is known and noted, and caps the facts', async () => {
  const seen: string[] = [];
  const calls: unknown[] = [];
  const many = Array.from({length: 5}, (_, i) => ({
    text: `Fact ${i}.`,
    thread: 't1',
    reversedBy: '',
  }));

  const result = await discoverProjectKnowledge({
    model: {
      model: model(JSON.stringify({facts: many, reversed: []}), seen),
      onCall: call => calls.push(call.kind),
    },
    threads,
    known: ['We ship on Fridays.'],
    noted: [{id: 'c1', text: 'QA signs off by Thursday.'}],
    max: 2,
  });

  assert.deepEqual(
    result.facts.map(f => f.text),
    ['Fact 0.', 'Fact 1.'],
  );

  assert.match(seen[0]!, /<known>\\n- We ship on Fridays\./);
  assert.match(seen[0]!, /<noted>\\n- c1: QA signs off by Thursday\./);
  assert.match(seen[0]!, /<thread id=\\"t1\\"/);
  assert.match(seen[0]!, /at most 2 facts/);
  assert.deepEqual(calls, ['review']);
});

test('a reply that is not the schema is still read from its text', async () => {
  const result = await discoverProjectKnowledge({
    model: {model: model('- [t1] Rollbacks need a second approver.')},
    threads,
    max: 8,
  });

  assert.deepEqual(result, {facts: [fact], reversed: []});
  assert.deepEqual(
    await discoverProjectKnowledge({
      model: {model: model('Nothing.')},
      threads,
      max: 8,
    }),
    {facts: [], reversed: []},
  );
});

test('a stopped call throws, so the caller can tell it from an empty review', async () => {
  const stop = new AbortController();
  stop.abort();

  await assert.rejects(
    discoverProjectKnowledge({
      model: {model: model('{}')},
      threads,
      max: 8,
      signal: stop.signal,
    }),
  );
});
