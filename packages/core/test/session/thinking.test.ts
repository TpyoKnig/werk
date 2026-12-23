import assert from 'node:assert/strict';
import {writeFileSync} from 'node:fs';
import path from 'node:path';
import {test} from 'node:test';

import type {
  LanguageModelV4Prompt,
  LanguageModelV4StreamPart,
} from '@ai-sdk/provider';
import {APICallError, simulateReadableStream, type ModelMessage} from 'ai';
import {MockLanguageModelV4} from 'ai/test';
import {z} from 'zod';

import {
  defineTool,
  ok,
  toolFromDef,
} from '../../src/control/capabilities/tools/define-tool.ts';
import {staleThinking} from '../../src/control/loop/errors.ts';
import {dropSignedThinking} from '../../src/control/loop/history.ts';
import {latestObservation, Session, type Tool} from '../../src/index.ts';
import {
  callChunks,
  tempSandbox,
  textChunks,
  textStep,
  thinkingStep,
  usage,
} from '../helpers.ts';

/** The signatures of the thinking in a prompt or a history, in order. */
function signatures(
  messages: LanguageModelV4Prompt | readonly ModelMessage[],
): string[] {
  return messages.flatMap(m =>
    m.role === 'assistant' && Array.isArray(m.content)
      ? m.content.flatMap(p =>
          p.type === 'reasoning'
            ? [String(p.providerOptions?.anthropic?.signature)]
            : [],
        )
      : [],
  );
}

/** Anthropic's refusal of thinking sent back after what came before it changed. */
function staleThinkingError() {
  return new APICallError({
    message:
      'messages.1.content.0: Invalid `signature` in `thinking` block. The block is bound to a different conversation.',
    url: 'https://provider.test',
    requestBodyValues: {},
    statusCode: 400,
    isRetryable: false,
  });
}

/** An Observer that answers every call with the same observations. */
function observer() {
  return new MockLanguageModelV4({
    doStream: async () =>
      textStep('<observations>\n* 🔴 (10:00) User said hello\n</observations>'),
  });
}

const signed = (signature: string) => ({
  type: 'reasoning' as const,
  text: 'hm',
  providerOptions: {anthropic: {signature}},
});

test("dropSignedThinking takes out Anthropic's thinking from an index on, and keeps every message", () => {
  const messages: ModelMessage[] = [
    {role: 'user', content: 'one'},
    {role: 'assistant', content: [signed('a'), {type: 'text', text: 'first'}]},
    {role: 'user', content: 'two'},
    {
      role: 'assistant',
      content: [
        signed('b'),
        {type: 'reasoning', text: 'other', providerOptions: {openai: {}}},
        {type: 'text', text: 'second'},
      ],
    },
    {role: 'assistant', content: [signed('c')]},
    {role: 'assistant', content: 'plain'},
  ];

  const untouched = messages[3];

  assert.equal(dropSignedThinking(messages, 2), 3);
  assert.equal(messages.length, 6);
  // Before the index, and another provider's reasoning, stay.
  assert.deepEqual(signatures(messages), ['a', 'undefined']);
  // A reply that was only thinking still says something: a message can't be empty.
  assert.deepEqual(messages[4]!.content, [{type: 'text', text: '(no reply)'}]);
  // The messages it changes are replaced, not edited: a copy of the history elsewhere keeps what it had.
  assert.equal((untouched!.content as unknown[]).length, 3);
  assert.equal(dropSignedThinking(messages, 2), -1);
});

test('a resume that sends earlier steps again sends them without their thinking', async () => {
  const {dir, sandbox} = tempSandbox();
  writeFileSync(path.join(dir, 'a.txt'), 'alpha\n');
  const model = new MockLanguageModelV4({
    doStream: [
      thinkingStep('s1', ...textChunks('Hello.')),
      thinkingStep('s2', ...callChunks(['read_file', {path: 'a.txt'}, 'c1'])),
      thinkingStep('s3', ...textChunks('It says alpha.')),
      thinkingStep('s4', ...callChunks(['read_file', {path: 'a.txt'}, 'c2'])),
      thinkingStep('s5', ...textChunks('Still alpha.')),
    ],
  });

  const session = new Session({
    model,
    contextWindow: 1_000_000,
    // The first turn is observed, and none after it (a whole window of new messages is never reached).
    // The second turn runs while the cache is warm, so its steps are signed against the full history.
    memory: {
      model: {model: observer()},
      cacheTtlMs: 60_000,
      observeAtShare: 0,
      observeNewShare: 1,
    },
    sandbox,
    onEvent: () => {},
  });

  await session.handle({type: 'session.message', text: 'hello'});
  await session.settled();
  assert.equal(latestObservation(session.history)?.observation.covers, 2);

  await session.handle({type: 'session.message', text: 'read a.txt'});
  await session.settled();
  // Within a turn, thinking goes back as it came: the prefix it was signed against is unchanged.
  assert.deepEqual(signatures(model.doStreamCalls[2]!.prompt), ['s1', 's2']);

  // The cache has now expired, so the third turn resumes from the first turn's observation.
  const resumedSession = new Session({
    model,
    history: [...session.history],
    contextWindow: 1_000_000,
    memory: {
      model: {model: observer()},
      cacheTtlMs: -1,
      observeAtShare: 0,
      observeNewShare: 1,
    },
    sandbox,
    onEvent: () => {},
  });

  const result = await resumedSession.run('and now?');
  await resumedSession.settled();
  assert.equal(result.status, 'completed');

  // The third turn starts from the observations and sends the second turn's steps again, after a different prefix.
  const resumed = model.doStreamCalls[3]!.prompt;
  assert.match(JSON.stringify(resumed), /<observations>/);
  assert.match(JSON.stringify(resumed), /"toolCallId":"c1"/);
  assert.deepEqual(signatures(resumed), []);
  // Thinking written after the resume was signed against what's sent now, so it's kept and sent.
  assert.deepEqual(signatures(model.doStreamCalls[4]!.prompt), ['s4']);
  // The history keeps the thinking the observations cover (it isn't sent), and loses what was sent again.
  assert.deepEqual(signatures(resumedSession.history), ['s1', 's4', 's5']);
});

test('a turn that continues from observations of its first steps sends the later ones without their thinking', async () => {
  const {sandbox} = tempSandbox();
  const tools: Record<string, Tool> = {
    dump: toolFromDef(
      defineTool({
        description: 'dumps',
        schema: z.object({}),
        // About 34K tokens in a 50K window: past where a turn observes in the background, short of where it waits.
        run: async () => ok('y'.repeat(120_000), 'dumped'),
      }),
    ),
    ping: toolFromDef(
      defineTool({
        description: 'pings',
        schema: z.object({}),
        run: async () => {
          await new Promise(r => setTimeout(r, 30));

          return ok('pong', 'pinged');
        },
      }),
    ),
  };

  const measuredThinkingStep = (
    sig: string,
    inputTokens: number,
    ...chunks: LanguageModelV4StreamPart[]
  ) => ({
    stream: simulateReadableStream({
      chunks: [
        {type: 'reasoning-start', id: 'r1'},
        {type: 'reasoning-delta', id: 'r1', delta: `thinking ${sig}`},
        {
          type: 'reasoning-end',
          id: 'r1',
          providerMetadata: {anthropic: {signature: sig}},
        },
        ...chunks,
        {
          type: 'finish',
          finishReason: {unified: 'stop', raw: 'end_turn'},
          usage: {
            ...usage,
            inputTokens: {...usage.inputTokens, total: inputTokens},
          },
        },
      ] as LanguageModelV4StreamPart[],
    }),
  });

  const model = new MockLanguageModelV4({
    doStream: [
      thinkingStep('s1', ...callChunks(['dump', {}, 'c1'])),
      measuredThinkingStep('s2', 40_000, ...callChunks(['ping', {}, 'c2'])),
      thinkingStep('s3', ...textChunks('Done.')),
    ],
  });

  const session = new Session({
    model,
    tools,
    contextWindow: 50_000,
    memory: {model: {model: observer()}, observeAtShare: 1, waitAtShare: 0.78},
    sandbox,
    onEvent: () => {},
  });

  const result = await session.run('do the big thing');
  await session.settled();

  assert.equal(result.status, 'completed');
  // The call after the dump still had everything, thinking included.
  assert.deepEqual(signatures(model.doStreamCalls[1]!.prompt), ['s1']);
  // The observation covers up to the dump; the ping step, taken meanwhile, follows the observations now.
  const third = model.doStreamCalls[2]!.prompt;
  assert.match(JSON.stringify(third), /<observations>/);
  assert.match(JSON.stringify(third), /"toolCallId":"c2"/);
  assert.deepEqual(signatures(third), []);
  assert.deepEqual(signatures(session.history), ['s1', 's3']);
});

test('a request refused over stale thinking is made again without it, once', async () => {
  const {sandbox} = tempSandbox();
  const checkpoints: {at: number; messages: ModelMessage[]}[] = [];
  let calls = 0;
  const model = new MockLanguageModelV4({
    doStream: async () => {
      calls++;
      if (calls === 1) return thinkingStep('s1', ...textChunks('Hello.'));
      // The tools or the system prompt changed between the turns.
      if (calls === 2) throw staleThinkingError();

      return thinkingStep('s2', ...textChunks('Here you go.'));
    },
  });

  const session = new Session({
    model,
    memory: false,
    sandbox,
    onEvent: () => {},
    onCheckpoint: c => checkpoints.push(c),
  });

  await session.run('hello');
  const result = await session.run('go on');

  assert.equal(result.status, 'completed');
  assert.equal(model.doStreamCalls.length, 3);
  assert.deepEqual(signatures(model.doStreamCalls[1]!.prompt), ['s1']);
  assert.deepEqual(signatures(model.doStreamCalls[2]!.prompt), []);
  // What's saved loses it too, so the next turn and a reopened thread don't run into the same refusal.
  assert.deepEqual(signatures(session.history), ['s2']);
  const saved: ModelMessage[] = [];
  for (const c of checkpoints) saved.splice(c.at, saved.length, ...c.messages);
  assert.deepEqual(saved, session.history);
});

test('a second refusal, or one about something else, fails the turn', async () => {
  for (const [error, expected] of [
    [staleThinkingError(), 3],
    [
      new APICallError({
        message: 'messages.1: tool_use ids must be unique',
        url: 'https://provider.test',
        requestBodyValues: {},
        statusCode: 400,
        isRetryable: false,
      }),
      2,
    ],
  ] as const) {
    const {sandbox} = tempSandbox();
    let calls = 0;
    const model = new MockLanguageModelV4({
      doStream: async () => {
        if (calls++ === 0) return thinkingStep('s1', ...textChunks('Hello.'));
        throw error;
      },
    });

    const session = new Session({
      model,
      memory: false,
      sandbox,
      onEvent: () => {},
    });

    await session.run('hello');
    const result = await session.run('go on');

    assert.equal(result.status, 'failed');
    assert.match(
      result.error ?? '',
      /The provider refused the request \(400\)/,
    );

    assert.equal(calls, expected);
  }
});

test('stale thinking with none left to take out fails the turn rather than asking again', async () => {
  const {sandbox} = tempSandbox();
  const model = new MockLanguageModelV4({
    doStream: async () => {
      if (model.doStreamCalls.length === 1) return textStep('Hello.');
      throw staleThinkingError();
    },
  });

  const session = new Session({
    model,
    memory: false,
    sandbox,
    onEvent: () => {},
  });

  await session.run('hello');
  const result = await session.run('go on');

  assert.equal(result.status, 'failed');
  assert.equal(model.doStreamCalls.length, 2);
});

test('dropSignedThinking strips Google, Vertex, and OpenRouter thought signatures while keeping tool calls and text', () => {
  const messages: ModelMessage[] = [
    {role: 'user', content: 'check file'},
    {
      role: 'assistant',
      providerOptions: {
        openrouter: {
          reasoning_details: [{type: 'reasoning.encrypted', data: 'enc0'}],
        },
      },
      content: [
        {
          type: 'reasoning',
          text: 'gemini thought',
          providerOptions: {google: {thoughtSignature: 'sig-r'}},
        },
        {
          type: 'reasoning',
          text: 'vertex thought',
          providerOptions: {vertex: {thoughtSignature: 'sig-v'}},
        },
        {
          type: 'reasoning',
          text: 'openrouter thought',
          providerOptions: {
            openrouter: {
              reasoning_details: [{type: 'reasoning.encrypted', data: 'enc1'}],
            },
          },
        },
        {
          type: 'text',
          text: 'Checking now.',
          providerOptions: {google: {thoughtSignature: 'sig-t'}},
        },
        {
          type: 'tool-call',
          toolCallId: 'c1',
          toolName: 'read_file',
          input: {path: 'a.txt'},
          providerOptions: {
            google: {thoughtSignature: 'sig-call', keepMe: true},
            openrouter: {
              reasoning_details: [{type: 'reasoning.encrypted', data: 'enc2'}],
            },
          },
        },
      ],
    },
  ];

  // Default ('anthropic') compaction scope preserves Gemini and OpenRouter signatures.
  assert.equal(dropSignedThinking(messages, 0), -1);

  const untouched = messages[1];
  assert.equal(dropSignedThinking(messages, 0, 'all'), 1);

  const cleaned = messages[1]!;
  assert.equal(cleaned.providerOptions, undefined);
  assert.deepEqual(cleaned.content, [
    {type: 'text', text: 'Checking now.'},
    {
      type: 'tool-call',
      toolCallId: 'c1',
      toolName: 'read_file',
      input: {path: 'a.txt'},
      providerOptions: {google: {keepMe: true}},
    },
  ]);

  // Original message object was not mutated; calling again is a no-op.
  assert.equal((untouched!.content as unknown[]).length, 5);
  assert.equal(dropSignedThinking(messages, 0, 'all'), -1);
});

test('staleThinking recognizes Gemini and OpenRouter thought-signature errors (HTTP 400 and streamed)', () => {
  assert.equal(
    staleThinking(
      new APICallError({
        message: 'Corrupted thought signature.',
        url: 'https://provider.test',
        requestBodyValues: {},
        statusCode: 400,
        isRetryable: false,
      }),
    ),
    true,
  );

  // Streamed non-APICallError errors from gateways / OpenRouter.
  assert.equal(staleThinking(new Error('Invalid thought signature.')), true);
  assert.equal(
    staleThinking(
      new Error(
        'Gemini models require OpenRouter reasoning details to be preserved in each request. Upstream error: {"error":{"message":"Corrupted thought signature.","code":"invalid_request"}}',
      ),
    ),
    true,
  );

  // 5xx server errors are not treated as stale thinking.
  assert.equal(
    staleThinking(
      new APICallError({
        message: 'Corrupted thought signature.',
        url: 'https://provider.test',
        requestBodyValues: {},
        statusCode: 500,
        isRetryable: true,
      }),
    ),
    false,
  );
});

test('a switched Gemini model that rejects a prior thought signature retries once after stripping signatures', async () => {
  const {sandbox} = tempSandbox();
  let calls = 0;

  const model = new MockLanguageModelV4({
    doStream: async () => {
      calls++;

      if (calls === 1) {
        return {
          stream: simulateReadableStream<LanguageModelV4StreamPart>({
            chunks: [
              {type: 'reasoning-start', id: 'r1'},
              {type: 'reasoning-delta', id: 'r1', delta: 'thinking'},
              {
                type: 'reasoning-end',
                id: 'r1',
                providerMetadata: {google: {thoughtSignature: 'sig-old-model'}},
              },
              {type: 'text-start', id: 't1'},
              {type: 'text-delta', id: 't1', delta: 'First answer.'},
              {
                type: 'text-end',
                id: 't1',
                providerMetadata: {google: {thoughtSignature: 'sig-old-text'}},
              },
              {
                type: 'finish',
                finishReason: {unified: 'stop', raw: 'stop'},
                usage,
              },
            ],
          }),
        };
      }

      if (calls === 2) {
        throw new Error('Invalid thought signature.');
      }

      return textStep('Recovered after switch.');
    },
  });

  const session = new Session({
    model,
    memory: false,
    sandbox,
    onEvent: () => {},
  });

  await session.run('turn 1');
  const result = await session.run('turn 2 after switch');

  assert.equal(result.status, 'completed');
  assert.equal(result.text, 'Recovered after switch.');
  assert.equal(calls, 3);

  // The retry prompt no longer carries the stale Google thoughtSignature.
  const retryPrompt = JSON.stringify(model.doStreamCalls[2]!.prompt);
  assert.doesNotMatch(retryPrompt, /sig-old-model|sig-old-text/);
});
