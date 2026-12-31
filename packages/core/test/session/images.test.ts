import assert from 'node:assert/strict';
import {test} from 'node:test';
import {crc32, deflateSync} from 'node:zlib';

import type {CoreEvent} from '@n8n-werk/protocol';
import {APICallError, type ModelMessage} from 'ai';
import {MockLanguageModelV4} from 'ai/test';
import {z} from 'zod';

import {
  defineTool,
  ok,
  toolFromDef,
} from '../../src/control/capabilities/tools/define-tool.ts';
import {contextOverflow, refusalLimits} from '../../src/control/loop/errors.ts';
import {historyRefusal, refusedKind} from '../../src/control/loop/refusal.ts';
import {Session, type Tool} from '../../src/index.ts';
import {
  countAttachmentRefs,
  fitImages,
  imagesToDrop,
  toolImageOutput,
} from '../../src/intelligence/attachments.ts';
import {callsStep, tempSandbox, textStep} from '../helpers.ts';

const PNG = new Uint8Array(
  Buffer.from(
    'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==',
    'base64',
  ),
);

/** A conversation of `n` screenshot calls, each answered with one stored image. */
function shots(n: number): ModelMessage[] {
  const messages: ModelMessage[] = [{role: 'user', content: 'look'}];

  for (let i = 0; i < n; i++) {
    messages.push(
      {
        role: 'assistant',
        content: [
          {
            type: 'tool-call',
            toolCallId: `c${i}`,
            toolName: 'read_file',
            input: {path: `frame-${i}.png`},
          },
        ],
      },
      {
        role: 'tool',
        content: [
          {
            type: 'tool-result',
            toolCallId: `c${i}`,
            toolName: 'read_file',
            output: toolImageOutput(`frame ${i}`, [
              {id: `f${i}.png`, mediaType: 'image/png'},
            ]),
          },
        ],
      },
    );
  }

  return messages;
}

test('images are left out in whole batches once over the limit, so the prefix changes rarely', () => {
  assert.equal(imagesToDrop(50, 50), 0);
  // Over 50: 15 at a time (50 down to 70% of it), not one per new image.
  assert.equal(imagesToDrop(51, 50), 15);
  assert.equal(imagesToDrop(65, 50), 15);
  assert.equal(imagesToDrop(66, 50), 30);
  assert.equal(imagesToDrop(3, 1), 2);
  assert.equal(imagesToDrop(5, 0), 5);
});

/** Reads each stored image as `size` bytes, and records which were read. */
function reader(size = PNG.byteLength) {
  const read: string[] = [];

  return {
    read,
    fn: async (id: string) => {
      read.push(id);

      const buf = new Uint8Array(Math.max(size, PNG.byteLength));
      buf.set(PNG);

      return buf;
    },
  };
}

const ANY_BYTES = Number.POSITIVE_INFINITY;

const leftOutFrom = (i: number) =>
  `An image is left out to save room: it came from read_file {"path":"frame-${i}.png"}. Call it again if you need to see it.`;

/** The text of every part of the messages, notes included. */
const texts = (messages: readonly ModelMessage[]) =>
  JSON.stringify(messages, (_k, v: unknown) =>
    v instanceof Uint8Array ? `<${v.length} bytes>` : v,
  ).replaceAll('\\"', '"');

test('fitImages leaves the oldest tool images out by count, naming the call that made them, and never reads them', async () => {
  const {read, fn} = reader();
  const fitted = await fitImages(shots(4), fn, {images: 2, bytes: ANY_BYTES});

  const text = texts(fitted.messages);
  assert.ok(text.includes(leftOutFrom(0)));
  assert.ok(text.includes(leftOutFrom(1)));
  assert.ok(!text.includes(leftOutFrom(2)));
  assert.deepEqual(read, ['f2.png', 'f3.png']);
  assert.deepEqual(fitted.sent, {images: 2, bytes: PNG.byteLength * 2});
  assert.equal(fitted.leftOut, 2);

  // Under the limits, nothing is left out.
  const all = await fitImages(shots(4), fn, {images: 50, bytes: ANY_BYTES});
  assert.equal(all.leftOut, 0);
  assert.ok(!texts(all.messages).includes('left out'));
});

test('fitImages leaves the oldest out by bytes in whole batches, so the prefix changes rarely', async () => {
  // 1,000-byte images, 10,000 allowed: over it, a batch is 3,000 bytes (the limit down to 70% of it).
  const {fn} = reader(1000);
  const fit = async (n: number) =>
    (await fitImages(shots(n), fn, {images: 50, bytes: 10_000})).leftOut;

  assert.equal(await fit(10), 0);
  assert.equal(await fit(11), 3);
  assert.equal(await fit(13), 3);
  assert.equal(await fit(14), 6);
  const fitted = await fitImages(shots(12), fn, {images: 50, bytes: 10_000});
  assert.deepEqual(fitted.sent, {images: 9, bytes: 9000});
});

test('images the current step asked for that are too many on their own get a note asking for fewer', async () => {
  const step: ModelMessage[] = [
    {role: 'user', content: 'look at all of them'},
    {
      role: 'assistant',
      content: [0, 1, 2].map(i => ({
        type: 'tool-call' as const,
        toolCallId: `c${i}`,
        toolName: 'read_file',
        input: {path: `frame-${i}.png`},
      })),
    },
    {
      role: 'tool',
      content: [0, 1, 2].map(i => ({
        type: 'tool-result' as const,
        toolCallId: `c${i}`,
        toolName: 'read_file',
        output: toolImageOutput(`frame ${i}`, [
          {id: `f${i}.png`, mediaType: 'image/png'},
        ]),
      })),
    },
  ];

  const fitted = await fitImages(step, reader().fn, {
    images: 2,
    bytes: ANY_BYTES,
  });

  assert.equal(fitted.leftOut, 1);
  assert.ok(
    texts(fitted.messages).includes(
      'An image from read_file {"path":"frame-0.png"} is left out: the images asked for at once were more than the model takes in one request. Ask for fewer at a time.',
    ),
  );
});

test('fitImages leaves out user attachments too, saying whose they were', async () => {
  const messages: ModelMessage[] = [
    {
      role: 'user',
      content: [
        {type: 'text', text: 'see'},
        {
          type: 'file',
          mediaType: 'image/png',
          filename: 'mock.png',
          data: 'rokura-attachment:mock.png',
        },
      ],
    },
    ...shots(2).slice(1),
  ];

  const fitted = await fitImages(messages, reader().fn, {
    images: 1,
    bytes: ANY_BYTES,
  });

  assert.ok(
    texts(fitted.messages.slice(0, 1)).includes(
      'An image the user attached (mock.png) is left out to save room.',
    ),
  );

  assert.equal(fitted.sent.images, 1);
});

test('refusalLimits reads the limits a provider names, less a tenth of the bytes', () => {
  const apiError = (statusCode: number, body: string) =>
    new APICallError({
      message: body,
      url: 'https://openrouter.ai/api/v1/chat/completions',
      requestBodyValues: {},
      statusCode,
      responseBody: body,
    });

  assert.deepEqual(
    refusalLimits(apiError(413, 'Downloaded image content cannot exceed 30MB')),
    {bytes: 27_000_000},
  );

  assert.deepEqual(
    refusalLimits(
      apiError(
        400,
        'messages: too many images and documents in request. Max: 100',
      ),
    ),
    {images: 100},
  );

  assert.deepEqual(
    refusalLimits(
      apiError(400, 'You can provide at most 500 images per request.'),
    ),
    {images: 500},
  );

  // Anthropic's own words, from a live refusal of 700 images.
  assert.deepEqual(
    refusalLimits(
      apiError(400, 'Too much media: 0 document pages + 700 images > 600'),
    ),
    {images: 600},
  );

  assert.deepEqual(
    refusalLimits(
      apiError(400, 'prompt is too long: 210000 tokens > 200000 maximum'),
    ),
    {},
  );

  assert.deepEqual(refusalLimits(apiError(413, 'Payload Too Large')), {});

  // An image's size in pixels is never a number of images.
  assert.deepEqual(refusalLimits(apiError(400, TOO_MANY_PIXELS)), {edge: 3000});
  assert.deepEqual(
    refusalLimits(
      apiError(400, 'image dimensions exceed max allowed size: 8000 pixels'),
    ),
    {edge: 8000},
  );

  assert.deepEqual(
    refusalLimits(
      apiError(400, 'Image is too large, the maximum is 2048x4096 pixels'),
    ),
    {edge: 2048},
  );

  // The image's own size, named beside the limit, isn't the limit.
  assert.equal(
    refusalLimits(
      apiError(400, 'image dimensions exceed limit: 3220 pixels > 3000 pixels'),
    ).edge,
    3000,
  );
});

/** Anthropic's own words, from the refusal that left a thread stuck. */
const TOO_MANY_PIXELS =
  'messages.60.content.0.image.source.base64.data: At least one of the image dimensions exceed max allowed size for many-image requests: 3000 pixels';

test("a refusal for an image's dimensions is about an image, not the length of the conversation", () => {
  const err = dimensionRefusal({});
  assert.equal(refusedKind(err), 'image');
  assert.equal(contextOverflow(err), false);
  assert.equal(historyRefusal(err) !== undefined, true);
});

const dimensionRefusal = (body: unknown, message = TOO_MANY_PIXELS) =>
  new APICallError({
    message,
    url: 'https://api.anthropic.com/v1/messages',
    requestBodyValues: body,
    statusCode: 400,
    responseBody: JSON.stringify({error: {message}}),
    isRetryable: false,
  });

/** A real PNG of this size, with `tag` making its bytes its own. */
function png(width: number, height: number, tag = 0): Uint8Array {
  const chunk = (type: string, data: Buffer) => {
    const body = Buffer.concat([Buffer.from(type, 'latin1'), data]);
    const out = Buffer.alloc(body.length + 8);
    out.writeUInt32BE(data.length, 0);
    body.copy(out, 4);
    out.writeUInt32BE(crc32(body), body.length + 4);

    return out;
  };

  const header = Buffer.alloc(13);
  header.writeUInt32BE(width, 0);
  header.writeUInt32BE(height, 4);
  header[8] = 8;

  return new Uint8Array(
    Buffer.concat([
      Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
      chunk('IHDR', header),
      chunk('IDAT', deflateSync(Buffer.alloc((width + 1) * height, tag))),
      chunk('IEND', Buffer.alloc(0)),
    ]),
  );
}

/** A saved thread of screenshots, sent to a provider that answers `refuse` for as long as it returns an error. */
function savedThread(
  files: Uint8Array[],
  refuse: (sent: Uint8Array[]) => Error | undefined,
  history: ModelMessage[] = [
    ...shots(files.length),
    {role: 'assistant', content: 'seen'},
  ],
  options: Partial<ConstructorParameters<typeof Session>[0]> = {},
) {
  const prompts: ModelMessage[][] = [];
  const sent: Uint8Array[][] = [];
  const events: CoreEvent[] = [];

  const session = new Session({
    model: new MockLanguageModelV4({
      doStream: async ({prompt}) => {
        prompts.push(prompt as ModelMessage[]);
        const images = bytesIn(prompt);
        sent.push(images);
        const err = refuse(images);
        if (err) throw err;

        return textStep('ok');
      },
    }),
    sandbox: tempSandbox().sandbox,
    memory: false,
    readAttachment: async id => files[Number(/\d+/.exec(id)![0])]!,
    modelInputs: {image: true, pdf: false},
    history,
    onEvent: e => events.push(e),
    ...options,
  });

  return {session, prompts, sent, events};
}

function bytesIn(value: unknown): Uint8Array[] {
  if (value instanceof Uint8Array) return [value];

  return value && typeof value === 'object'
    ? Object.values(value).flatMap(bytesIn)
    : [];
}

test('a thread with an oversized image recovers at the next message, wherever the image is', async () => {
  for (const at of [0, 2]) {
    const files = [0, 1, 2].map(i =>
      i === at ? png(2080, 3220) : png(10, 10, i),
    );

    const thread = savedThread(files, images =>
      images.some(b => b.length === files[at]!.length)
        ? dimensionRefusal({})
        : undefined,
    );

    await thread.session.handle({type: 'session.message', text: 'go on'});
    assert.equal(finished(thread.events)?.status, 'completed');
    // Made again once, without the one image and with the others.
    assert.deepEqual(
      thread.sent.map(images => images.length),
      [3, 2],
    );

    assert.ok(
      texts(thread.prompts[1]!).includes(
        `[An image this tool returned is left out: it is 2080x3220 pixels, and the model takes at most 3000 on the longest side. It came from read_file {"path":"frame-${at}.png"}. Call it again if you need to see it.]`,
      ),
    );

    // The limit is remembered: the message after isn't refused at all.
    await thread.session.handle({type: 'session.message', text: 'and now'});
    assert.equal(thread.sent.length, 3);
  }
});

test('an oversized image the user just attached is left out in the same turn', async () => {
  const thread = savedThread(
    [png(2080, 3220)],
    images => (images.length ? dimensionRefusal({}) : undefined),
    [],
  );

  await thread.session.handle({
    type: 'session.message',
    text: 'see',
    attachments: [
      {id: 'f0.png', name: 'big.png', mediaType: 'image/png', size: 1},
    ],
  });

  assert.equal(finished(thread.events)?.status, 'completed');
  assert.match(
    texts(thread.prompts[1]!),
    /An image the user attached \(big\.png\) is left out: it is 2080x3220 pixels/,
  );
});

test('an image a refusal points to is left out on its own, though no limit is named', async () => {
  const files = [0, 1, 2].map(i => png(10, 10, i));
  const bad = Buffer.from(files[1]!);
  const thread = savedThread(files, images => {
    const at = images.findIndex(b => bad.equals(b));
    if (at === -1) return undefined;

    return dimensionRefusal(
      {
        messages: images.map(b => ({
          content: [
            {
              type: 'image',
              source: {
                type: 'base64',
                data: Buffer.from(b).toString('base64'),
              },
            },
          ],
        })),
      },
      `messages.${at}.content.0.image.source.base64: Unprocessable image`,
    );
  });

  await thread.session.handle({type: 'session.message', text: 'go on'});
  assert.equal(finished(thread.events)?.status, 'completed');
  assert.deepEqual(
    thread.sent.map(images => images.length),
    [3, 2],
  );

  assert.match(
    texts(thread.prompts[1]!),
    /the model's provider refused it\. It came from read_file {"path":"frame-1\.png"}/,
  );
});

test('an image refusal that repeats goes on without images, then ends with the error', async () => {
  const files = [png(10, 10, 0), png(10, 10, 1)];
  const recovering = savedThread(files, images =>
    images.length ? dimensionRefusal({}) : undefined,
  );

  // The size it names rules out none of them, so it's all of them.
  await recovering.session.handle({type: 'session.message', text: 'go on'});
  assert.equal(finished(recovering.events)?.status, 'completed');
  assert.deepEqual(
    recovering.sent.map(images => images.length),
    [2, 0],
  );

  const failing = savedThread(files, () => dimensionRefusal({}));
  await failing.session.handle({type: 'session.message', text: 'go on'});
  assert.equal(failing.sent.length, 2);
  assert.equal(finished(failing.events)?.status, 'failed');
  assert.match(finished(failing.events)?.error ?? '', /3000 pixels/);
});

test('a size limit that no image sent is over is never kept for other threads', async () => {
  const learnedLimits: NonNullable<
    ConstructorParameters<typeof Session>[0]['learnedLimits']
  > = new Map();

  const {session, events} = snapSession(
    call => (call === 2 ? dimensionRefusal({}) : textStep('ok')),
    {learnedLimits},
  );

  await session.handle({type: 'session.message', text: 'look'});
  assert.equal(finished(events)?.status, 'completed');
  assert.equal(learnedLimits.size, 0);
});

test("an image's own size is never kept as the model's limit", async () => {
  for (const [said, limit] of [
    ['Image is larger than allowed: got 1200x2000 pixels', undefined],
    ['Image exceeds limit: 1200x2000 pixels, maximum 1500x1500 pixels', 1500],
    // One side of the image is the limit itself.
    ['image dimensions exceed max allowed size: 1,200 pixels', 1200],
  ] as const) {
    const learnedLimits: NonNullable<
      ConstructorParameters<typeof Session>[0]['learnedLimits']
    > = new Map();

    const big = png(1200, 2000);
    const {session, events} = savedThread(
      [big],
      sent => (sent.length ? dimensionRefusal({}, said) : undefined),
      undefined,
      {learnedLimits},
    );

    await session.handle({type: 'session.message', text: 'go on'});
    assert.equal(finished(events)?.status, 'completed');
    assert.equal(learnedLimits.get('')?.edge, limit, said);
  }
});

test('images left out on their own take no room from those that can be sent', async () => {
  const {fn} = reader(1000);
  const fitted = await fitImages(
    shots(3),
    fn,
    {images: 50, bytes: 2000},
    undefined,
    {ids: new Set(['f1.png'])},
  );

  assert.deepEqual(fitted.sent, {images: 2, bytes: 2000});
  assert.equal(fitted.leftOut, 0);
});

test('images attached before switching to a model that takes none become notes', async () => {
  const fitted = await fitImages(
    [
      {
        role: 'user',
        content: [
          {
            type: 'file',
            mediaType: 'image/png',
            filename: 'mock.png',
            data: 'rokura-attachment:mock.png',
          },
        ],
      },
    ],
    reader().fn,
    {images: 50, bytes: ANY_BYTES},
    {image: false, pdf: false},
  );

  assert.match(texts(fitted.messages), /this model doesn't take images/);
});

test('contextOverflow knows a too-large request from other refusals', () => {
  const apiError = (statusCode: number, body: string, data?: unknown) =>
    new APICallError({
      message: body,
      url: 'https://openrouter.ai/api/v1/chat/completions',
      requestBodyValues: {},
      statusCode,
      responseBody: body,
      data,
    });

  assert.equal(contextOverflow(apiError(413, 'Payload Too Large')), true);
  assert.equal(
    contextOverflow(
      apiError(400, 'Too much media: 0 document pages + 700 images > 600'),
    ),
    true,
  );

  assert.equal(
    contextOverflow(
      apiError(
        400,
        "This endpoint's maximum context length is 1048576 tokens. However, you requested about 1460000 tokens",
      ),
    ),
    true,
  );

  assert.equal(
    contextOverflow(
      apiError(400, 'prompt is too long: 210000 tokens > 200000 maximum'),
    ),
    true,
  );

  assert.equal(
    contextOverflow(apiError(400, 'Too many images in request. Max is 100.')),
    true,
  );

  assert.equal(
    contextOverflow(
      apiError(400, '{}', {error: {code: 'context_length_exceeded'}}),
    ),
    true,
  );

  assert.equal(contextOverflow(apiError(401, 'Invalid API key')), false);
  assert.equal(
    contextOverflow(apiError(502, 'context window overloaded')),
    false,
  );

  assert.equal(contextOverflow(new Error('maximum context length')), false);
});

const snap: Tool = toolFromDef(
  defineTool({
    description: 'snap',
    schema: z.object({}),
    run: async () => ({
      ...ok('snapped', 'snap'),
      images: [{data: PNG, mediaType: 'image/png'}],
    }),
  }),
);

const tooLarge = () =>
  new APICallError({
    message: 'Request too large',
    url: 'https://openrouter.ai/api/v1/chat/completions',
    requestBodyValues: {},
    statusCode: 413,
    responseBody: 'Payload Too Large',
    isRetryable: false,
  });

/** A refusal that names how many bytes of images the provider takes. */
const imagesTooHeavy = (limit: string) =>
  new APICallError({
    message: `Downloaded image content cannot exceed ${limit}`,
    url: 'https://openrouter.ai/api/v1/chat/completions',
    requestBodyValues: {},
    statusCode: 413,
    responseBody: `{"error":{"message":"Downloaded image content cannot exceed ${limit}"}}`,
    isRetryable: false,
  });

/** A session whose model calls snap twice, then answers as `rest` says: a step, or an error to throw. */
function snapSession(
  rest: (call: number) => ReturnType<typeof textStep> | Error,
  {
    maxImages,
    modelId = `model-${Math.random()}`,
    learnedLimits,
  }: {
    maxImages?: number;
    modelId?: string;
    learnedLimits?: NonNullable<
      ConstructorParameters<typeof Session>[0]['learnedLimits']
    >;
  } = {},
) {
  const stored = new Map<string, Uint8Array>();
  const events: CoreEvent[] = [];
  const prompts: ModelMessage[][] = [];
  let calls = 0;
  const model = new MockLanguageModelV4({
    doStream: async options => {
      const call = calls++;
      prompts.push(options.prompt as ModelMessage[]);
      if (call === 0) return callsStep(['snap', {}, 'c1']);
      if (call === 1) return callsStep(['snap', {}, 'c2']);
      const next = rest(call);
      if (next instanceof Error) throw next;

      return next;
    },
  });

  let n = 0;
  const session = new Session({
    model,
    sandbox: tempSandbox().sandbox,
    loadTools: async () => ({tools: {snap}}),
    memory: false,
    readAttachment: async id => stored.get(id)!,
    saveImage: async ({data, mediaType}) => {
      const id = `shot-${n++}.png`;
      stored.set(id, data);

      return {id, mediaType};
    },
    modelInputs: {image: true, pdf: false},
    ...(maxImages !== undefined && {maxImages}),
    ...(learnedLimits !== undefined && {learnedLimits}),
    modelId,
    onEvent: e => events.push(e),
  });

  const images = (call: number) =>
    JSON.stringify(prompts[call]).match(/"mediaType":"image\/png"/g)?.length ??
    0;

  return {session, events, prompts, images};
}

const finished = (events: CoreEvent[]) => {
  const done = events.findLast(e => e.type === 'turn.finished');

  return done?.type === 'turn.finished' ? done : undefined;
};

test('the images-per-request setting caps what the model sees, oldest first', async () => {
  const {session, prompts, images} = snapSession(() => textStep('ok'), {
    maxImages: 1,
  });

  await session.handle({type: 'session.message', text: 'look'});

  assert.equal(prompts.length, 3);
  assert.equal(images(1), 1);
  // Two screenshots, one allowed: the first is a note naming the call.
  assert.equal(images(2), 1);
  assert.match(
    JSON.stringify(prompts[2]),
    /An image is left out to save room: it came from snap \{\}/,
  );

  // History keeps both references; only the request left one out.
  assert.equal(countAttachmentRefs(session.history), 2);
});

test('a too-large refusal naming no limit is made again with half the images, never unchanged', async () => {
  const {session, events, prompts, images} = snapSession(call =>
    call === 2 ? tooLarge() : textStep('ok'),
  );

  await session.handle({type: 'session.message', text: 'look'});

  assert.equal(prompts.length, 4);
  assert.equal(images(2), 2);
  assert.equal(images(3), 1);
  assert.equal(finished(events)?.status, 'completed');
});

test('a limit the provider names is kept in a shared learnedLimits map without leaking to isolated sessions', async () => {
  const modelId = `heavy-${Math.random()}`;
  const learnedLimits: NonNullable<
    ConstructorParameters<typeof Session>[0]['learnedLimits']
  > = new Map();

  // 0.14 KB less a tenth: 126 bytes, room for one 70-byte screenshot of two.
  const first = snapSession(
    call => (call === 2 ? imagesTooHeavy('0.14KB') : textStep('ok')),
    {modelId, learnedLimits},
  );

  await first.session.handle({type: 'session.message', text: 'look'});
  assert.equal(first.prompts.length, 4);
  assert.equal(first.images(2), 2);
  assert.equal(first.images(3), 1);
  assert.equal(finished(first.events)?.status, 'completed');

  const second = snapSession(() => textStep('ok'), {modelId, learnedLimits});
  await second.session.handle({type: 'session.message', text: 'look'});
  // No refusal this time: the second screenshot's request already leaves the first out.
  assert.equal(second.prompts.length, 3);
  assert.equal(second.images(2), 1);

  // Another tenant/session without the shared map does not inherit the learned limit.
  const isolated = snapSession(() => textStep('ok'), {modelId});
  await isolated.session.handle({type: 'session.message', text: 'look'});
  assert.equal(isolated.prompts.length, 3);
  assert.equal(isolated.images(2), 2);
});

test('a request still too large with fewer images ends the turn as context-full', async () => {
  const {session, events, prompts, images} = snapSession(() => tooLarge());

  await session.handle({type: 'session.message', text: 'look'});

  // The refused call with two images, again with one, again with none, and nothing after.
  assert.equal(prompts.length, 5);
  assert.deepEqual([images(2), images(3), images(4)], [2, 1, 0]);
  const done = finished(events);
  assert.equal(done?.status, 'context-full');
  assert.match(done?.error ?? '', /too large for the model \(413\)/);
});
