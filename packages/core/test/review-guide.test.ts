import assert from 'node:assert/strict';
import {test} from 'node:test';

import {MockLanguageModelV4} from 'ai/test';

import {generateReviewGuideSteps} from '../src/index.ts';

function mock(json: string) {
  return new MockLanguageModelV4({
    doGenerate: async () => ({
      content: [{type: 'text', text: json}],
      finishReason: {unified: 'stop', raw: 'stop'},
      usage: {
        inputTokens: {total: 10, noCache: 10, cacheRead: 0, cacheWrite: 0},
        outputTokens: {total: 5, text: 5, reasoning: 0},
      },
      warnings: [],
    }),
  });
}

const base = {conversation: '', diff: '', paths: []};

test('generateReviewGuideSteps writes the steps and no summary', async () => {
  const model = mock('{"steps":[]}');
  const out = await generateReviewGuideSteps({...base, model});

  assert.deepEqual(out, {steps: []});
  assert.doesNotMatch(
    JSON.stringify(model.doGenerateCalls[0]!.prompt),
    /summary/,
  );
});

test('generateReviewGuideSteps drops a summary the model sends anyway', async () => {
  const out = await generateReviewGuideSteps({
    ...base,
    model: mock('{"summary":"S","steps":[]}'),
  });

  assert.deepEqual(out, {steps: []});
});
