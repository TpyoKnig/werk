import assert from 'node:assert/strict';
import {afterEach, test} from 'node:test';

import type {AdapterId} from '@n8n-werk/protocol';
import type {ModelMessage} from 'ai';

import {modelHarnessFor, Session} from '../../src/index.ts';
import {toolImageOutput} from '../../src/intelligence/attachments.ts';
import {adapters} from '../../src/intelligence/models/adapters/registry.ts';
import {guardedFetch} from '../../src/intelligence/models/adapters/request-guard.ts';
import {
  ATTACHED_INTRO,
  MOVED_NOTE,
  moveToolMedia,
} from '../../src/intelligence/models/harness/tool-media.ts';
import {tempSandbox} from '../helpers.ts';

const PNG = new Uint8Array(
  Buffer.from(
    'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==',
    'base64',
  ),
);

const B64 = Buffer.from(PNG).toString('base64');

const history: ModelMessage[] = [
  {role: 'user', content: 'look at the frame'},
  {
    role: 'assistant',
    content: [
      {
        type: 'tool-call',
        toolCallId: 'c1',
        toolName: 'read_file',
        input: {path: 'frame.png'},
      },
    ],
  },
  {
    role: 'tool',
    content: [
      {
        type: 'tool-result',
        toolCallId: 'c1',
        toolName: 'read_file',
        output: toolImageOutput('frame.png, 1568x980', [
          {id: 'frame.png', mediaType: 'image/png'},
        ]),
      },
    ],
  },
  {role: 'assistant', content: 'A login screen.'},
];

const realFetch = globalThis.fetch;
afterEach(() => {
  globalThis.fetch = realFetch;
});

/**
 * The JSON body the adapter sends for the next turn after `history`, through the harness its provider gets. With
 * `sent: false`, the error the turn ended with instead, for a request that never left.
 */
async function requestBody(
  adapter: AdapterId,
  modelId: string,
  {layers = true} = {},
) {
  return (await turn(adapter, modelId, {layers})).body!;
}

async function turn(
  adapter: AdapterId,
  modelId: string,
  {layers = true, sent = true} = {},
) {
  let body: Record<string, unknown> | undefined;
  let error: string | undefined;
  globalThis.fetch = (async (_url: string, init: RequestInit) => {
    body ??= JSON.parse(String(init.body));

    return new Response(JSON.stringify({error: {message: 'stop here'}}), {
      status: 401,
      headers: {'content-type': 'application/json'},
    });
  }) as typeof fetch;

  const session = new Session({
    model: adapters[adapter].create(modelId, {
      apiKey: 'k',
      baseURL:
        adapter === 'openai-compatible'
          ? 'https://openrouter.example/api/v1'
          : undefined,
      providerName: adapter,
    }),
    ...(layers && {
      modelHarness: modelHarnessFor({adapter, providerId: adapter, modelId}),
    }),
    sandbox: tempSandbox().sandbox,
    history,
    memory: false,
    readAttachment: async () => PNG,
    modelInputs: {image: true, pdf: false},
    onEvent: e => {
      if (e.type === 'turn.finished') error = e.error;
    },
  });

  await session.handle({type: 'session.message', text: 'and now?'});
  if (sent) assert.ok(body, 'the adapter made no request');
  else assert.equal(body, undefined, 'the request was sent');

  return {body, error};
}

test('moveToolMedia moves tool images into a user message after the results, leaving a note', () => {
  const resolved: ModelMessage[] = history.map(m =>
    m.role === 'tool'
      ? {
          ...m,
          content: m.content.map(p =>
            p.type === 'tool-result' && p.output.type === 'content'
              ? {
                  ...p,
                  output: {
                    ...p.output,
                    value: p.output.value.map(item =>
                      item.type === 'file'
                        ? {...item, data: {type: 'data' as const, data: PNG}}
                        : item,
                    ),
                  },
                }
              : p,
          ),
        }
      : m,
  );

  const out = moveToolMedia(resolved);
  assert.deepEqual(
    out.map(m => m.role),
    ['user', 'assistant', 'tool', 'user', 'assistant'],
  );

  const tool = out[2];
  assert.deepEqual(
    tool?.role === 'tool' && tool.content[0]?.type === 'tool-result'
      ? tool.content[0].output
      : undefined,
    {type: 'text', value: `frame.png, 1568x980\n\n${MOVED_NOTE}`},
  );

  assert.deepEqual(out[3], {
    role: 'user',
    content: [
      {type: 'text', text: ATTACHED_INTRO},
      {type: 'file', data: {type: 'data', data: PNG}, mediaType: 'image/png'},
    ],
  });

  // Without tool images, the very same array comes back.
  const plain = history.slice(0, 2);
  assert.equal(moveToolMedia(plain), plain);
});

test('openai-compatible sends a tool image as an image_url in a user message, not as text', async () => {
  const body = await requestBody('openai-compatible', 'google/gemini-4-neon');
  const messages = body.messages as {role: string; content: unknown}[];

  const tool = messages.find(m => m.role === 'tool');
  assert.equal(typeof tool?.content, 'string');
  assert.doesNotMatch(String(tool?.content), new RegExp(B64.slice(0, 8)));
  assert.match(String(tool?.content), /Image attached in the next message/);

  const after = messages[messages.indexOf(tool!) + 1]!;
  assert.equal(after.role, 'user');
  assert.deepEqual((after.content as unknown[])[1], {
    type: 'image_url',
    image_url: {url: `data:image/png;base64,${B64}`},
  });

  // The base64 appears once, as the image itself.
  assert.equal(JSON.stringify(body).split(B64).length - 1, 1);
});

test('without the harness layer, the request guard stops openai-compatible sending the image as text', async () => {
  // The bug this guards against: ~1.5 MB of frames counted as 10K tokens, sent as 1.46M. The adapter puts the image's
  // bytes in the tool message as a JSON object of numbers; the guard sees that in the body and never sends it.
  const {error} = await turn('openai-compatible', 'google/gemini-4-neon', {
    layers: false,
    sent: false,
  });

  assert.match(error ?? '', /carried an image as text/);
});

test('the request guard lets a file that holds a data URL through', async () => {
  const html = `<img src="data:image/png;base64,${'iVBORw0KGgo'.padEnd(4000, 'A')}">`;
  let sent = false;
  globalThis.fetch = (async () => {
    sent = true;

    return new Response('{}');
  }) as typeof fetch;

  await guardedFetch('https://example.test', {
    method: 'POST',
    body: JSON.stringify({
      messages: [{role: 'tool', content: JSON.stringify({text: html})}],
    }),
  });

  assert.equal(sent, true);
});

test('anthropic sends a tool image inside its tool_result as an image block', async () => {
  const body = await requestBody('anthropic', 'claude-sonnet-5');
  const text = JSON.stringify(body);

  assert.match(
    text,
    new RegExp(
      `"type":"tool_result".*"type":"image","source":\\{"type":"base64","media_type":"image/png","data":"${B64.replace(/[+/=]/g, '\\$&')}"`,
    ),
  );

  assert.doesNotMatch(text, /Image attached in the next message/);
  assert.equal(text.split(B64).length - 1, 1);
});

test('openai sends a tool image inside the function output as an input_image', async () => {
  const body = await requestBody('openai', 'gpt-5.5');
  const text = JSON.stringify(body);

  assert.match(text, /"type":"function_call_output"/);
  assert.match(text, /"type":"input_image"/);
  assert.doesNotMatch(text, /Image attached in the next message/);
  assert.equal(text.split(B64).length - 1, 1);
});

/** Answers over HTTP as the provider does: a 400 naming the image at `path` while it's sent, then a 401 to stop. */
async function refusedImage(
  adapter: AdapterId,
  modelId: string,
  refusal: (body: Record<string, unknown>) => unknown,
) {
  const bodies: string[] = [];
  globalThis.fetch = (async (_url: string, init: RequestInit) => {
    const raw = String(init.body);
    bodies.push(raw);
    const error = raw.includes(B64) ? refusal(JSON.parse(raw)) : undefined;

    return new Response(
      JSON.stringify(error ?? {error: {type: 'x', message: 'stop here'}}),
      {
        status: error ? 400 : 401,
        headers: {'content-type': 'application/json'},
      },
    );
  }) as typeof fetch;

  const other = new Uint8Array([...PNG, 0]);
  const session = new Session({
    model: adapters[adapter].create(modelId, {
      apiKey: 'k',
      baseURL:
        adapter === 'openai-compatible'
          ? 'https://openrouter.example/api/v1'
          : undefined,
      providerName: adapter,
    }),
    modelHarness: modelHarnessFor({adapter, providerId: adapter, modelId}),
    sandbox: tempSandbox().sandbox,
    history: [
      {
        role: 'user',
        content: [
          {type: 'text', text: 'compare'},
          {
            type: 'file',
            mediaType: 'image/png',
            filename: 'other.png',
            data: 'rokura-attachment:other.png',
          },
        ],
      },
      {role: 'assistant', content: 'With what?'},
      ...history,
    ],
    memory: false,
    readAttachment: async id => (id === 'other.png' ? other : PNG),
    modelInputs: {image: true, pdf: false},
    onEvent: () => {},
  });

  await session.handle({type: 'session.message', text: 'go on'});

  return {bodies, other: Buffer.from(other).toString('base64')};
}

/** Where `needle` is in a request, as the keys that lead to it. */
function pathTo(value: unknown, needle: string): string[] | undefined {
  if (typeof value === 'string') return value.endsWith(needle) ? [] : undefined;
  if (!value || typeof value !== 'object') return undefined;

  for (const [key, inner] of Object.entries(value)) {
    const rest = pathTo(inner, needle);
    if (rest) return [key, ...rest];
  }

  return undefined;
}

test('the image a provider names in its refusal is found in the request that was sent, and only it is left out', async () => {
  const cases = [
    {
      adapter: 'anthropic',
      modelId: 'claude-sonnet-5',
      refusal: (body: unknown) => ({
        type: 'error',
        error: {
          type: 'invalid_request_error',
          message: `${pathTo(body, B64)!.join('.')}: Unprocessable image`,
        },
      }),
    },
    {
      adapter: 'openai-compatible',
      modelId: 'some/model',
      refusal: (body: unknown) => ({
        error: {
          message: `Invalid image at ${pathTo(body, B64)!
            .map(k => (/^\d+$/.test(k) ? `[${k}]` : `.${k}`))
            .join('')
            .slice(1)}`,
        },
      }),
    },
  ] as const;

  for (const {adapter, modelId, refusal} of cases) {
    const {bodies, other} = await refusedImage(adapter, modelId, refusal);
    assert.equal(bodies.length, 2, adapter);
    assert.ok(bodies[0]!.includes(B64) && bodies[0]!.includes(other), adapter);
    assert.ok(!bodies[1]!.includes(B64), adapter);
    assert.ok(bodies[1]!.includes(other), adapter);
    assert.match(bodies[1]!, /the model's provider refused it/, adapter);
  }
});
