import assert from 'node:assert/strict';
import {test} from 'node:test';

import type {CoreEvent} from '@n8n-werk/protocol';
import {APICallError, type ModelMessage, StreamProviderError} from 'ai';
import {MockLanguageModelV4, simulateReadableStream} from 'ai/test';

import {
  contextOverflow,
  refusalLimits,
  staleThinking,
  streamedError,
} from '../../src/control/loop/errors.ts';
import {
  historyRefusal,
  refusedKind,
  namedFile,
} from '../../src/control/loop/refusal.ts';
import {Session} from '../../src/index.ts';
import {marksOf} from '../../src/intelligence/memory/marks.ts';
import {tempSandbox, textStep} from '../helpers.ts';

function refusal(
  message: string,
  {
    status = 400,
    body = {},
    param,
  }: {status?: number; body?: unknown; param?: string} = {},
) {
  return new APICallError({
    message,
    url: 'https://api.example.com/v1/messages',
    requestBodyValues: body,
    statusCode: status,
    responseBody: JSON.stringify({error: {message}}),
    data: {error: {message, ...(param && {param})}},
    isRetryable: false,
  });
}

const TOOL_ID = 'messages.1.content.0.tool_use.id: String should match pattern';
const conversation = {messages: [{}, {content: [{id: 'bad id'}]}, {}]};

test('historyRefusal tells what the conversation holds from every other refusal', () => {
  assert.equal(
    historyRefusal(refusal(TOOL_ID, {body: conversation})),
    'history',
  );

  assert.equal(
    historyRefusal(
      refusal('Invalid value', {
        body: conversation,
        param: 'messages[1].content[0].id',
      }),
    ),
    'history',
  );

  // The newest message may be the only one at fault, and some refusals say nothing.
  assert.equal(
    historyRefusal(refusal('messages.2.content: empty', {body: conversation})),
    'unclear',
  );

  assert.equal(historyRefusal(refusal('Bad Request')), 'unclear');

  for (const other of [
    refusal('tools.3.custom.input_schema: JSON schema is invalid'),
    refusal('Invalid schema for function', {param: 'tools[0].parameters'}),
    refusal('max_tokens: 99999 > 8192'),
    refusal('Your credit balance is too low to access the API'),
    refusal('foo/bar is not a valid model ID'),
    refusal('Unsupported parameter: reasoning_effort'),
    refusal("'temperature' does not support 0.2 with this model"),
    refusal('User location is not supported for the API use.'),
    refusal('This organization has been disabled.'),
    refusal('You exceeded your current quota'),
    refusal('reasoning_effort: Input should be low, medium or high'),
    refusal('Invalid API key', {status: 401}),
    refusal('Rate limited', {status: 429}),
    refusal('Overloaded', {status: 529}),
    // Too long is handled on its own.
    refusal('prompt is too long: 210000 tokens > 200000 maximum'),
    new Error('socket hang up'),
  ])
    assert.equal(historyRefusal(other), undefined, other.message);
});

test('namedFile finds the file a refusal points to in the request that was sent', () => {
  const file = (n: number) => Buffer.alloc(60, n);
  const anthropic = {
    messages: [
      {
        role: 'user',
        content: [
          {type: 'text', text: 'see'},
          {
            type: 'image',
            source: {type: 'base64', data: file(1).toString('base64')},
          },
          {
            type: 'image',
            source: {type: 'base64', data: file(2).toString('base64')},
          },
        ],
      },
    ],
  };

  const named = (message: string, body: unknown, param?: string) =>
    namedFile(refusal(message, {body, param}));

  assert.deepEqual(
    named('messages.0.content.2.image.source.base64: bad', anthropic),
    file(2),
  );

  // Two files in what it names: not known which.
  assert.equal(named('messages.0.content: bad', anthropic), undefined);
  assert.equal(named('messages.9.content.0.image: bad', anthropic), undefined);
  assert.equal(named('bad image', anthropic), undefined);

  const openai = {
    messages: [
      {
        content: [
          {
            type: 'image_url',
            image_url: {
              url: `data:image/png;base64,${file(3).toString('base64')}`,
            },
          },
        ],
      },
    ],
  };

  assert.deepEqual(
    named('Invalid image.', openai, 'messages[0].content[0].image_url.url'),
    file(3),
  );
});

test('refusedKind knows refusals about images, whatever the reason', () => {
  assert.equal(
    refusedKind(
      refusal('No endpoints found that support image input', {status: 404}),
    ),
    'image',
  );

  assert.equal(refusedKind(refusal('image exceeds 5 MB maximum')), 'image');
  assert.equal(refusedKind(refusal('Bad Request')), undefined);
  assert.equal(refusedKind(refusal('image broke', {status: 500})), undefined);

  // "image" in the name of a tool or a model.
  for (const other of [
    refusal('tools.3.custom.name: generate_image is invalid'),
    refusal('Invalid schema for image tool', {param: 'tools[2].parameters'}),
    refusal('model gpt-image-9 not found', {status: 404}),
  ])
    assert.equal(refusedKind(other), undefined, other.message);
});

test('a refusal about something beside a file never blames the file', () => {
  const image = {
    type: 'image',
    source: {type: 'base64', data: Buffer.alloc(60, 9).toString('base64')},
  };

  const at = (path: string, content: unknown[]) =>
    namedFile(refusal(`${path}: bad file`, {body: {messages: [{content}]}}));

  // Another kind of part than the one sent there: the path is into another request.
  assert.equal(at('messages.0.content.0.tool_use.id', [image]), undefined);
  assert.equal(
    at('messages.0.content.0.text', [{type: 'text', text: 'hi'}, image]),
    undefined,
  );

  // Long text that could pass for base64 isn't a file.
  assert.deepEqual(
    at('messages.0.content.0.tool_result', [
      {
        type: 'tool_result',
        content: [{type: 'text', text: 'a'.repeat(64)}, image],
      },
    ]),
    Buffer.alloc(60, 9),
  );

  assert.equal(at('messages.0.content.__proto__', [image]), undefined);
});

test('a huge error is read quickly', () => {
  const started = Date.now();

  for (const text of [
    `image ${'max '.repeat(100_000)}`,
    `image ${'9'.repeat(400_000)}`,
    `messages.1${'.a'.repeat(200_000)}`,
    'reasoning_details '.repeat(20_000),
  ]) {
    const err = refusal(text, {body: conversation});
    staleThinking(err);
    staleThinking(new Error(text));
    contextOverflow(err);
    refusalLimits(err);
    refusedKind(err);
    namedFile(err);
    historyRefusal(err);
  }

  assert.ok(Date.now() - started < 1_000, `${Date.now() - started}ms`);
});

const BAD = 'POISON';

/** A thread whose history holds something the provider refuses with `error` for as long as it's sent. */
function poisoned(
  error: (prompt: ModelMessage[]) => Error,
  {
    memory = true,
    always = false,
    onCall,
  }: {
    memory?: boolean;
    always?: boolean;
    onCall?: (call: number, signal?: AbortSignal) => Promise<void> | void;
  } = {},
) {
  const events: CoreEvent[] = [];
  const prompts: string[] = [];
  let summaries = 0;

  const session = new Session({
    model: new MockLanguageModelV4({
      doStream: async options => {
        const prompt = JSON.stringify(options.prompt);
        prompts.push(prompt);
        await onCall?.(prompts.length, options.abortSignal);
        if (always || prompt.includes(BAD))
          throw error(options.prompt as ModelMessage[]);

        return textStep('ok');
      },
    }),
    sandbox: tempSandbox().sandbox,
    contextWindow: 100_000,
    memory: memory && {
      model: {
        model: new MockLanguageModelV4({
          doStream: async () => {
            summaries++;

            return textStep(
              '<observations>\n* User asked about a file\n</observations>',
            );
          },
        }),
      },
    },
    history: [
      {role: 'user', content: 'earlier question'},
      {role: 'assistant', content: BAD},
    ],
    onEvent: e => events.push(e),
  });

  return {
    session,
    prompts,
    summaries: () => summaries,
    send: async (text: string) => {
      await session.handle({type: 'session.message', text});
      await session.settled();
      const done = events.findLast(e => e.type === 'turn.finished');
      assert.ok(done?.type === 'turn.finished');

      return done;
    },
  };
}

const inHistory = () => refusal(TOOL_ID, {body: conversation});

test('a refusal naming something in the history is recovered from in the same turn', async () => {
  const thread = poisoned(inHistory);

  assert.equal((await thread.send('hello')).status, 'completed');
  assert.equal(thread.prompts.length, 2);
  assert.match(thread.prompts[1]!, /User asked about a file/);
  assert.match(thread.prompts[1]!, /hello/);
  // The full history is kept; only what's sent changed.
  assert.match(JSON.stringify(thread.session.history), /POISON/);

  // And the thread stays usable.
  assert.equal((await thread.send('again')).status, 'completed');
  assert.equal(thread.prompts.length, 3);
});

test('a refusal that explains nothing fails once, and the next message recovers', async () => {
  const thread = poisoned(() => refusal('Bad Request'));

  assert.equal((await thread.send('hello')).status, 'failed');
  assert.equal(thread.summaries(), 0);
  assert.equal((await thread.send('still there?')).status, 'completed');
});

test('a conversation refused whatever is sent ends with what the user can do, without endless tries', async () => {
  const thread = poisoned(inHistory, {always: true});

  const first = await thread.send('hello');
  assert.equal(first.status, 'failed');
  assert.equal(thread.prompts.length, 2);
  const second = await thread.send('again');
  assert.equal(second.status, 'failed');
  // What the observations replaced wasn't it, so the conversation is sent in full again.
  assert.match(thread.prompts.at(-1)!, /earlier question/);
  assert.equal(
    thread.session.history.some(m => marksOf(m).resume),
    false,
  );

  assert.match(second.error ?? '', /String should match pattern/);
  assert.match(second.error ?? '', /edit an earlier message/);
  assert.ok(thread.prompts.length <= 4, `${thread.prompts.length} calls`);
});

test('without memory, a refused conversation still says how to get past it', async () => {
  const thread = poisoned(inHistory, {memory: false});

  await thread.send('hello');
  const done = await thread.send('again');
  assert.equal(thread.prompts.length, 2);
  assert.match(done.error ?? '', /edit an earlier message/);
});

test('a refusal about something else never condenses the conversation', async () => {
  const thread = poisoned(() =>
    refusal('tools.3.custom.input_schema: JSON schema is invalid'),
  );

  await thread.send('hello');
  const done = await thread.send('again');
  assert.equal(done.status, 'failed');
  assert.equal(thread.summaries(), 0);
  assert.doesNotMatch(done.error ?? '', /edit an earlier message/);
});

test('refusedKind tells a PDF from an image, and a file it does not name from neither', () => {
  for (const said of [
    'The PDF specified is password protected.',
    'A maximum of 100 PDF pages may be provided.',
    'Invalid file data: unsupported file',
  ])
    assert.equal(refusedKind(refusal(said)), 'pdf', said);

  assert.equal(refusedKind(refusal('tools.0.pdf_reader: invalid')), undefined);
});

const inReply = (error: {
  message: string;
  type?: string;
  code?: string | number;
  statusCode?: number;
}) => new StreamProviderError({isRetryable: false, data: error, ...error});

test('an error sent inside a reply is read like the error response it stands for', () => {
  // By its status, or by its kind when it has none.
  for (const error of [
    inReply({message: 'Could not process image', statusCode: 400}),
    inReply({
      message: 'Could not process image',
      type: 'invalid_request_error',
    }),
  ])
    assert.equal(refusedKind(streamedError(error)), 'image');

  assert.equal(
    contextOverflow(
      streamedError(
        inReply({message: 'Too long', code: 'context_length_exceeded'}),
      ),
    ),
    true,
  );

  // Nothing says what this is, and these aren't the provider's.
  const unknown = inReply({message: 'Could not process image'});
  assert.equal(streamedError(unknown), unknown);
  const socket = new Error('terminated');
  assert.equal(streamedError(socket), socket);
  assert.equal(streamedError('text'), 'text');
});

/** A thread whose first message attached a file, on a provider that answers `refuse` for as long as it's sent. */
function withFile(mediaType: string, refuse: () => unknown) {
  const events: CoreEvent[] = [];
  const sentFile: boolean[] = [];
  const bytes = mediaType.startsWith('image/')
    ? Buffer.from(
        'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==',
        'base64',
      )
    : Buffer.from('%PDF-1.4');

  const session = new Session({
    model: new MockLanguageModelV4({
      doStream: async ({prompt}) => {
        const has = JSON.stringify(prompt).includes('"type":"file"');
        sentFile.push(has);
        if (!has) return textStep('ok');
        const error = refuse();
        if (error instanceof APICallError) throw error;

        return {
          stream: simulateReadableStream({
            chunks: [
              {type: 'stream-start', warnings: []},
              {type: 'error', error},
            ],
          }),
        };
      },
    }),
    sandbox: tempSandbox().sandbox,
    retryBackoffMs: [0],
    readAttachment: async () => bytes,
    modelInputs: {image: true, pdf: true},
    onEvent: e => events.push(e),
  });

  return {
    sentFile,
    send: async (text: string, attach = false) => {
      await session.handle({
        type: 'session.message',
        text,
        ...(attach && {
          attachments: [{id: 'f', name: 'f', mediaType, size: bytes.length}],
        }),
      });

      const done = events.findLast(e => e.type === 'turn.finished');
      assert.ok(done?.type === 'turn.finished');

      return done;
    },
  };
}

for (const [name, mediaType, refuse] of [
  [
    'a PDF it cannot read',
    'application/pdf',
    () => refusal('The PDF specified is password protected.'),
  ],
  [
    'an image, called a file',
    'image/png',
    () => refusal('Invalid file data: unsupported file'),
  ],
  [
    'an image, inside a reply',
    'image/png',
    () => ({code: 400, message: 'Could not process image'}),
  ],
  [
    'a PDF, inside a reply',
    'application/pdf',
    () => ({type: 'invalid_request_error', message: 'The PDF was not valid.'}),
  ],
] as const)
  test(`a thread goes on after the provider refuses ${name}`, async () => {
    const thread = withFile(mediaType, refuse);
    assert.equal((await thread.send('look', true)).status, 'completed');
    assert.deepEqual(thread.sentFile, [true, false]);
    assert.equal((await thread.send('still there?')).status, 'completed');
  });

test('a streamed sign-in error is never taken for a refused conversation', () => {
  for (const error of [
    inReply({message: 'Incorrect key provided', code: 'invalid_api_key'}),
    inReply({
      message: 'Incorrect key provided',
      type: 'invalid_request_error',
      code: 'invalid_api_key',
    }),
    inReply({message: 'Failed', type: 'invalid_authentication_error'}),
    inReply({message: 'Token expired', code: 'invalid_grant'}),
  ])
    assert.equal(historyRefusal(streamedError(error)), undefined);

  // Not a status an error response has.
  const odd = inReply({message: 'odd', statusCode: 200});
  assert.equal(streamedError(odd), odd);
});

test('a refusal naming a message that cannot be found is not blamed on the history', () => {
  const at = (path: string) =>
    streamedError(
      inReply({message: `${path}: bad`, type: 'invalid_request_error'}),
    );

  // What was sent isn't known here, so neither is whether it's the newest message.
  assert.equal(historyRefusal(at('messages.1.content')), 'unclear');
  // Nor with a path into another request than ours.
  assert.equal(
    historyRefusal(refusal('messages.9.content: bad', {body: conversation})),
    'unclear',
  );
});

test('a recovery that no call confirmed is taken back when the next message is refused too', async () => {
  let calls = 0;
  const thread = poisoned(
    () =>
      ++calls === 2 ? refusal('Rate limited', {status: 429}) : inHistory(),
    {always: true},
  );

  assert.equal((await thread.send('hello')).status, 'failed');
  assert.equal(calls, 2);
  assert.equal((await thread.send('again')).status, 'failed');
  assert.equal(
    thread.session.history.some(m => marksOf(m).resume),
    false,
  );
});

test('stopping a turn that was recovering leaves the next one free to recover', async () => {
  const thread = poisoned(inHistory, {
    onCall: (call, signal) => {
      if (call !== 2) return;
      void thread.session.handle({type: 'session.cancel'});

      return new Promise((_, reject) => {
        const stop = () => reject(new Error('aborted'));
        if (signal?.aborted) stop();
        else signal?.addEventListener('abort', stop);
      });
    },
  });

  assert.equal((await thread.send('hello')).status, 'cancelled');
  assert.equal((await thread.send('hello again')).status, 'completed');
});
