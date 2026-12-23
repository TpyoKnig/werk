import assert from 'node:assert/strict';
import {test} from 'node:test';

import type {ModelMessage} from 'ai';
import {MockLanguageModelV4, simulateReadableStream} from 'ai/test';

import {
  buildBtwMessages,
  modelHarnessFor,
  streamBtwAnswer,
} from '../../src/index.ts';
import {withContextState} from '../../src/intelligence/context/context-block.ts';

test('buildBtwMessages snapshots history without mutating it and closes unanswered tool calls', () => {
  const history: ModelMessage[] = [
    {role: 'user', content: 'Run the tests'},
    {
      role: 'assistant',
      content: [
        {type: 'text', text: 'Running tests now.'},
        {
          type: 'tool-call',
          toolCallId: 'call-1',
          toolName: 'run_command',
          input: {command: 'pnpm test'},
        },
      ],
    },
  ];

  const beforeLen = history.length;
  const messages = buildBtwMessages(history, 'What package manager is this?');

  // Original history is untouched.
  assert.equal(history.length, beforeLen);

  // Unanswered tool call is closed with a synthetic tool result before the /btw user turn.
  const roles = messages.map(m => m.role);
  assert.deepEqual(roles, ['user', 'assistant', 'tool', 'user']);

  const last = messages.at(-1)!;
  assert.equal(last.role, 'user');
  assert.ok(
    typeof last.content === 'string' &&
      last.content.includes('What package manager is this?') &&
      last.content.includes('/btw'),
  );
});

test('streamBtwAnswer streams deltas without tools and returns full text', async () => {
  let receivedMessages: unknown;
  let receivedTools: unknown;

  const model = new MockLanguageModelV4({
    doStream: async options => {
      receivedMessages = options.prompt;
      receivedTools = options.tools;

      return {
        stream: simulateReadableStream({
          chunks: [
            {type: 'text-start', id: 't1'},
            {type: 'text-delta', id: 't1', delta: 'It uses '},
            {type: 'text-delta', id: 't1', delta: 'pnpm.'},
            {type: 'text-end', id: 't1'},
            {
              type: 'finish',
              finishReason: {unified: 'stop', raw: 'stop'},
              usage: {
                inputTokens: {
                  total: 12,
                  noCache: 12,
                  cacheRead: 0,
                  cacheWrite: 0,
                },
                outputTokens: {total: 4, text: 4, reasoning: 0},
              },
            },
          ],
        }),
      };
    },
  });

  const history: ModelMessage[] = [{role: 'user', content: 'Hello'}];

  const deltas: string[] = [];
  const full = await streamBtwAnswer({
    model,
    history,
    question: 'Which package manager?',
    onDelta: d => deltas.push(d),
  });

  assert.equal(full, 'It uses pnpm.');
  assert.deepEqual(deltas, ['It uses ', 'pnpm.']);
  assert.equal(receivedTools, undefined);
  assert.ok(Array.isArray(receivedMessages) && receivedMessages.length >= 2);
});

test("a side question stands alone, so it asks for no cache points on the thread's workspace", async () => {
  let prompt: unknown;

  const model = new MockLanguageModelV4({
    doStream: async options => {
      prompt = options.prompt;

      return {
        stream: simulateReadableStream({
          chunks: [
            {
              type: 'finish',
              finishReason: {unified: 'stop', raw: 'stop'},
              usage: {
                inputTokens: {
                  total: 1,
                  noCache: 1,
                  cacheRead: 0,
                  cacheWrite: 0,
                },
                outputTokens: {total: 0, text: 0, reasoning: 0},
              },
            },
          ],
        }),
      };
    },
  });

  const text = '<context>\nRules\n\nFiles\n</context>';
  const history = [
    withContextState(
      {role: 'user', content: [{type: 'text', text}]},
      {},
      true,
      text.indexOf('Rules') + 'Rules'.length,
    ),
  ];

  for (const config of [
    {adapter: 'anthropic', providerId: 'anthropic', modelId: 'claude'},
    {adapter: 'openai', providerId: 'openai', modelId: 'gpt-6'},
  ] as const) {
    await streamBtwAnswer({
      model,
      harness: modelHarnessFor(config),
      history,
      question: 'Which rules?',
      onDelta: () => {},
    });

    const first = (
      prompt as {
        role: string;
        content: {text: string; providerOptions?: unknown}[];
      }[]
    ).find(m => m.role === 'user');

    assert.deepEqual(
      first?.content.map(part => [part.text, part.providerOptions]),
      [[text, undefined]],
    );
  }
});

test('buildBtwMessages strips Gemini thoughtSignature and OpenRouter reasoning_details in addition to Anthropic thinking', () => {
  const history: ModelMessage[] = [
    {role: 'user', content: 'Explain this'},
    {
      role: 'assistant',
      content: [
        {
          type: 'reasoning',
          text: 'gemini internal thought',
          providerOptions: {google: {thoughtSignature: 'gem-sig-1'}},
        },
        {
          type: 'text',
          text: 'Here is the explanation.',
          providerOptions: {google: {thoughtSignature: 'gem-sig-2'}},
        },
      ],
      providerOptions: {
        openrouter: {reasoning_details: [{type: 'reasoning.text'}]},
      },
    },
  ];

  const messages = buildBtwMessages(history, 'What did you mean?');
  const assistant = messages.find(m => m.role === 'assistant');
  assert.ok(assistant && assistant.role === 'assistant');
  assert.equal(assistant.providerOptions, undefined);
  assert.ok(Array.isArray(assistant.content));
  assert.equal(assistant.content.length, 1);
  assert.equal(assistant.content[0]?.type, 'text');
  assert.equal(assistant.content[0]?.providerOptions, undefined);
});
