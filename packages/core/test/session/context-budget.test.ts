import assert from 'node:assert/strict';
import {test} from 'node:test';

import type {ModelMessage} from 'ai';

import {ContextBudget} from '../../src/control/loop/context-budget.ts';
import {ROLE} from '../../src/index.ts';
import {IMAGE_CHARS} from '../../src/intelligence/attachments.ts';
import {
  contextBreakdown,
  textLength,
} from '../../src/intelligence/context/context-breakdown.ts';
import {estimateTokens} from '../../src/shared/units.ts';

const imageMessage = (id: string): ModelMessage => ({
  role: ROLE.user,
  content: [
    {
      type: 'file',
      data: `rokura-attachment:${id}`,
      mediaType: 'image/png',
    },
  ],
});

test('sentTokens subtracts images left out by maxImages and by acceptsImages=false', () => {
  const messages: ModelMessage[] = [
    imageMessage('1'),
    imageMessage('2'),
    imageMessage('3'),
  ];

  const unlimited = new ContextBudget({
    messages,
    systemPrompt: () => 'sys',
    contextWindow: () => 100_000,
    maxImages: () => 10,
    acceptsImages: () => true,
  });

  const capped = new ContextBudget({
    messages,
    systemPrompt: () => 'sys',
    contextWindow: () => 100_000,
    maxImages: () => 1,
    acceptsImages: () => true,
  });

  const noImages = new ContextBudget({
    messages,
    systemPrompt: () => 'sys',
    contextWindow: () => 100_000,
    maxImages: () => 10,
    acceptsImages: () => false,
  });

  const twoImages = estimateTokens(2 * IMAGE_CHARS);
  const threeImages = estimateTokens(3 * IMAGE_CHARS);
  assert.ok(
    unlimited.sentTokens(messages.length) -
      capped.sentTokens(messages.length) >=
      twoImages - 1,
  );

  assert.ok(
    unlimited.sentTokens(messages.length) -
      noImages.sentTokens(messages.length) >=
      threeImages - 1,
  );
});

test('measured nextRequestTokens counts only net newly kept images and includes pending messages', () => {
  const messages: ModelMessage[] = [imageMessage('1'), imageMessage('2')];
  let acceptsImages = true;

  const budget = new ContextBudget({
    messages,
    systemPrompt: () => 'sys',
    contextWindow: () => 100_000,
    maxImages: () => 2,
    acceptsImages: () => acceptsImages,
  });

  // Measure after 2 images were kept.
  budget.measure(10_000, messages.length, 2);

  // Adding a 3rd image evicts image 1 under maxImages=2 -> net kept images stays 2, so delta is only text/overhead, not +IMAGE_CHARS.
  messages.push(imageMessage('3'));
  const afterEviction = budget.nextRequestTokens();
  assert.ok(
    afterEviction < 10_000 + estimateTokens(IMAGE_CHARS),
    `expected evicted image not to inflate measured tokens, got ${afterEviction}`,
  );

  // When acceptsImages is false, a newly added image adds 0 image tokens (only tiny JSON wrapper text, not IMAGE_CHARS).
  acceptsImages = false;
  budget.measure(10_000, messages.length, 0);
  messages.push(imageMessage('4'));
  assert.ok(
    budget.nextRequestTokens() < 10_000 + estimateTokens(IMAGE_CHARS),
    'expected acceptsImages=false not to add image tokens',
  );

  // Pending tool results are counted live on top of the measured baseline.
  const pending: ModelMessage[] = [
    {
      role: ROLE.tool,
      content: [
        {
          type: 'tool-result',
          toolCallId: 'c1',
          toolName: 'read_file',
          output: {type: 'text', value: 'x'.repeat(3_500)},
        },
      ],
    },
  ];

  assert.ok(
    budget.nextRequestTokens(pending) >= 10_000 + 1_000,
    'expected pending tool result tokens to be included live',
  );
});

test('textLength and contextBreakdown ignore provider thinking signatures and custom metadata parts', () => {
  const plain: ModelMessage[] = [
    {role: ROLE.user, content: 'hello world'},
    {
      role: ROLE.assistant,
      content: [
        {type: 'text', text: 'working on it'},
        {
          type: 'tool-call',
          toolCallId: 'c1',
          toolName: 'run_script',
          input: {code: 'return 1'},
        },
      ],
    },
  ];

  const withMetadata: ModelMessage[] = [
    {role: ROLE.user, content: 'hello world'},
    {
      role: ROLE.assistant,
      content: [
        {
          type: 'custom',
          kind: 'anthropic.message_start',
          providerOptions: {anthropic: {usage: {input_tokens: 100000}}},
        } as never,
        {
          type: 'reasoning',
          text: 'visible thinking '.repeat(5_000),
          providerOptions: {anthropic: {signature: 'A'.repeat(200_000)}},
        },
        {
          type: 'reasoning',
          text: '',
          providerOptions: {
            openai: {reasoningEncryptedContent: 'B'.repeat(100_000)},
          },
        },
        {type: 'text', text: 'working on it'},
        {
          type: 'tool-call',
          toolCallId: 'c1',
          toolName: 'run_script',
          input: {code: 'return 1'},
          providerOptions: {google: {thoughtSignature: 'C'.repeat(50_000)}},
        },
      ],
    },
  ];

  assert.equal(textLength(withMetadata), textLength(plain));

  const sizes = {system: 30_000, rules: 0, tools: 20_000};
  const bPlain = contextBreakdown(sizes, plain, 20_000, 500);
  const bMeta = contextBreakdown(sizes, withMetadata, 20_000, 500);
  assert.deepEqual(bMeta, bPlain);
});
