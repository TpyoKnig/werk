import assert from 'node:assert/strict';
import {test} from 'node:test';

import {
  bifrostRoute,
  contextLimitOptions,
  formatTokens,
} from '../src/renderer/src/lib/model-format.ts';

test('contextLimitOptions returns only the model window when at or below 200K', () => {
  assert.deepEqual(contextLimitOptions(128_000), [128_000]);
  assert.deepEqual(contextLimitOptions(200_000), [200_000]);
});

test('contextLimitOptions steps in 200K increments up to the model window', () => {
  assert.deepEqual(contextLimitOptions(262_144), [200_000, 262_144]);
  assert.deepEqual(contextLimitOptions(400_000), [200_000, 400_000]);
  assert.deepEqual(contextLimitOptions(524_288), [200_000, 400_000, 524_288]);
  assert.deepEqual(
    contextLimitOptions(1_000_000),
    [200_000, 400_000, 600_000, 800_000, 1_000_000],
  );

  assert.deepEqual(
    contextLimitOptions(1_310_720),
    [200_000, 400_000, 600_000, 800_000, 1_000_000, 1_200_000, 1_310_720],
  );
});

test('contextLimitOptions skips a trailing step within 100K of the full window', () => {
  assert.deepEqual(contextLimitOptions(1_050_000).map(formatTokens), [
    '200K',
    '400K',
    '600K',
    '800K',
    '1.05M',
  ]);

  assert.deepEqual(contextLimitOptions(1_048_576).map(formatTokens), [
    '200K',
    '400K',
    '600K',
    '800K',
    '1.05M',
  ]);
});

test('contextLimitOptions keeps a custom current limit below the model window', () => {
  assert.deepEqual(
    contextLimitOptions(1_050_000, 1_000_000),
    [200_000, 400_000, 600_000, 800_000, 1_000_000, 1_050_000],
  );

  assert.deepEqual(
    contextLimitOptions(1_000_000, 350_000),
    [200_000, 350_000, 400_000, 600_000, 800_000, 1_000_000],
  );
});

test('bifrostRoute names the upstream provider of a Bifrost model', () => {
  const route = (modelId: string, providerId = 'bifrost') =>
    bifrostRoute({providerId, modelId});

  assert.equal(route('anthropic/claude-opus-5-6'), 'Anthropic');
  assert.equal(route('openrouter/anthropic/claude-opus-5-6'), 'OpenRouter');
  assert.equal(route('vertex/claude-opus-5-6'), 'Vertex');
  assert.equal(route('gemini/gemini-3-pro'), 'Gemini');
  assert.equal(route('acme/some-model'), 'Acme');
  assert.equal(route('claude-opus-5-6'), null);
  assert.equal(route('anthropic/claude-opus-5-6', 'openrouter'), null);
});
