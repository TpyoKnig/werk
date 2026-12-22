import assert from 'node:assert/strict';
import {test} from 'node:test';

import {MockLanguageModelV4} from 'ai/test';

import {generateBotDraft} from '../../src/index.ts';

const mockDraft = (schedules: unknown[]) =>
  new MockLanguageModelV4({
    doGenerate: async () => ({
      content: [
        {
          type: 'text',
          text: JSON.stringify({
            name: 'Release prep',
            job: 'You prepare releases.',
            apps: ['linear', 'unknown'],
            routines: schedules.map(schedule => ({
              prompt: 'Brief me',
              schedule,
            })),
          }),
        },
      ],
      finishReason: {unified: 'stop', raw: 'stop'},
      usage: {
        inputTokens: {total: 10, noCache: 10, cacheRead: 0, cacheWrite: 0},
        outputTokens: {total: 10, text: 10, reasoning: 0},
      },
      warnings: [],
    }),
  });

const draft = (model: MockLanguageModelV4) =>
  generateBotDraft({model, need: 'Prepare releases', apps: ['linear']});

test('the draft schema uses anyOf, since OpenAI strict mode rejects oneOf', async () => {
  const model = mockDraft([]);
  await draft(model);

  const format = model.doGenerateCalls[0]?.responseFormat;
  assert.ok(format?.type === 'json');
  const schema = JSON.stringify(format.schema);
  assert.doesNotMatch(schema, /"oneOf"/);
  assert.match(schema, /"anyOf"/);
});

test('a draft keeps every kind of schedule and only the connected apps', async () => {
  const schedules = [
    {kind: 'daily', time: '09:00'},
    {kind: 'weekdays', time: '08:30'},
    {kind: 'weekly', day: 1, time: '10:00'},
    {kind: 'hourly', minute: 15},
    {kind: 'once', date: '2027-01-15', time: '14:00'},
  ];

  for (const schedule of schedules) {
    const result = await draft(mockDraft([schedule]));
    assert.deepEqual(result.apps, ['linear']);
    assert.deepEqual(result.routines, [{prompt: 'Brief me', schedule}]);
  }
});

test('a draft with a schedule of no known shape is rejected', async () => {
  await assert.rejects(draft(mockDraft([{kind: 'monthly', time: '09:00'}])));
});
