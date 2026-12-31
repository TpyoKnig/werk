import assert from 'node:assert/strict';
import {
  chmodSync,
  existsSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import {createServer, type ServerResponse} from 'node:http';
import type {AddressInfo} from 'node:net';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {after, before, test} from 'node:test';

import {createAnthropic} from '@ai-sdk/anthropic';
import {createOpenAI} from '@ai-sdk/openai';
import type {LanguageModel} from 'ai';

import {chatgptRefresh, Session} from '../../src/index.ts';
import {
  CHATGPT_API_BASE_URL,
  createChatGptFetch,
} from '../../src/intelligence/models/subscriptions/chatgpt-oauth.ts';
import {createClaudeCodeFetch} from '../../src/intelligence/models/subscriptions/claude-cli.ts';
import {tempSandbox} from '../helpers.ts';

/**
 * Claude and ChatGPT subscriptions losing their provider mid-chat, through the real transports: a local server stands
 * in for Anthropic and OpenAI, and a script for Claude Code. Each fault hits the first call; the next one works.
 */

type Fault =
  | 'none'
  /** The connection drops before any answer. */
  | 'reset'
  /** An HTTP error before any answer. */
  | 'overloaded'
  /** After part of the reply: the socket drops, */
  | 'reset-mid'
  /** the stream ends as if it were complete, */
  | 'cut-mid'
  /** or the provider sends an error event, */
  | 'error-mid'
  /** which for ChatGPT can also be a failed response. */
  | 'failed-mid';

type Provider = 'claude' | 'chatgpt';

const sse = (events: Record<string, unknown>[]) =>
  events
    .map(e => `event: ${String(e.type)}\ndata: ${JSON.stringify(e)}\n\n`)
    .join('');

/** A reply as each provider streams it, split where a fault can hit. */
function reply(provider: Provider, text: string): {start: string; end: string} {
  if (provider === 'claude') {
    return {
      start: sse([
        {
          type: 'message_start',
          message: {
            id: 'msg_1',
            type: 'message',
            role: 'assistant',
            model: 'claude-sonnet-4-6',
            content: [],
            stop_reason: null,
            stop_sequence: null,
            usage: {input_tokens: 5, output_tokens: 1},
          },
        },
        {
          type: 'content_block_start',
          index: 0,
          content_block: {type: 'text', text: ''},
        },
        {
          type: 'content_block_delta',
          index: 0,
          delta: {type: 'text_delta', text},
        },
      ]),
      end: sse([
        {type: 'content_block_stop', index: 0},
        {
          type: 'message_delta',
          delta: {stop_reason: 'end_turn', stop_sequence: null},
          usage: {output_tokens: 4},
        },
        {type: 'message_stop'},
      ]),
    };
  }

  const response = {
    id: 'resp_1',
    object: 'response',
    created_at: 1,
    model: 'gpt-6-sol',
    output: [],
  };

  const item = {id: 'msg_1', type: 'message', role: 'assistant'};
  const part = {type: 'output_text', text, annotations: []};

  return {
    start: sse([
      {
        type: 'response.created',
        response: {...response, status: 'in_progress'},
      },
      {
        type: 'response.output_item.added',
        output_index: 0,
        item: {...item, status: 'in_progress', content: []},
      },
      {
        type: 'response.output_text.delta',
        item_id: 'msg_1',
        output_index: 0,
        content_index: 0,
        delta: text,
      },
    ]),
    end: sse([
      {
        type: 'response.output_item.done',
        output_index: 0,
        item: {...item, status: 'completed', content: [part]},
      },
      {
        type: 'response.completed',
        response: {
          ...response,
          status: 'completed',
          usage: {input_tokens: 5, output_tokens: 4, total_tokens: 9},
        },
      },
    ]),
  };
}

const errorEvent = (provider: Provider) =>
  provider === 'claude'
    ? sse([
        {
          type: 'error',
          error: {type: 'overloaded_error', message: 'Overloaded'},
        },
      ])
    : sse([
        {
          type: 'error',
          sequence_number: 9,
          error: {
            type: 'server_error',
            code: 'server_is_overloaded',
            message: 'Our servers are currently overloaded.',
            param: null,
          },
        },
      ]);

const failedEvent = sse([
  {
    type: 'response.failed',
    sequence_number: 9,
    response: {
      id: 'resp_1',
      status: 'failed',
      error: {code: 'server_error', message: 'The model produced an error.'},
    },
  },
]);

let dir: string;
let origin: string;
let faults: Fault[] = [];
let calls = 0;

function answer(provider: Provider, res: ServerResponse): void {
  const fault = faults[calls] ?? 'none';
  calls += 1;

  if (fault === 'reset') {
    res.socket?.destroy();

    return;
  }

  if (fault === 'overloaded') {
    res.writeHead(provider === 'claude' ? 529 : 503, {
      'content-type': 'application/json',
    });

    res.end(
      JSON.stringify({
        type: 'error',
        error: {type: 'overloaded_error', message: 'Overloaded'},
      }),
    );

    return;
  }

  const {start, end} = reply(
    provider,
    fault === 'none' && calls > 1 ? 'part two.' : 'Part one, ',
  );

  res.writeHead(200, {'content-type': 'text/event-stream'});

  const crashing = provider === 'claude' && existsSync(join(dir, 'crash'));

  if (fault === 'none' && !crashing) {
    res.end(start + end);

    return;
  }

  res.write(start);
  // A reply Claude Code is to crash in the middle of stays unfinished, or it could end before the crash.
  if (provider === 'claude' && existsSync(join(dir, 'crash'))) return;
  // Given time to be read first: a reset can discard what's still in flight.
  setTimeout(() => {
    if (fault === 'reset-mid') res.socket?.destroy();
    else if (fault === 'error-mid') res.end(errorEvent(provider));
    else res.end(fault === 'failed-mid' ? failedEvent : '');
  }, 50);
}

const server = createServer((req, res) => {
  req.resume();
  req.on('end', () =>
    answer(req.url?.includes('/messages') ? 'claude' : 'chatgpt', res),
  );
});

/** Claude Code's part: it replays the conversation and makes the one request. */
const FAKE_CLAUDE = `#!/usr/bin/env node
const args = process.argv.slice(2);
if (args.includes('--version')) { console.log('9.9.9 (Claude Code)'); process.exit(0); }
const fs = require('node:fs');
/** Goes wrong once, where the test asked it to. */
const crash = at => {
  try { if (fs.readFileSync(__dirname + '/crash', 'utf8') !== at) return; fs.rmSync(__dirname + '/crash'); } catch { return; }
  process.kill(process.pid, 'SIGKILL');
};
if (args[0] === 'auth') { crash('status'); console.log(JSON.stringify({loggedIn: true, authMethod: 'claude.ai', email: 'me@example.com'})); process.exit(0); }
const messages = [];
require('node:readline').createInterface({input: process.stdin}).on('line', line => {
  const frame = JSON.parse(line);
  messages.push(frame.message);
  if (frame.shouldQuery === false) crash('replay');
  if (frame.shouldQuery === false && fs.existsSync(__dirname + '/signed-out')) {
    fs.appendFileSync(__dirname + '/signed-out', 'refused;');
    console.log(JSON.stringify({type: 'assistant', error: 'authentication_failed', message: {content: [{type: 'text', text: 'Please sign in'}]}}));
    process.exit(0);
  }
  if (frame.shouldQuery === false) console.log(JSON.stringify({type: 'result', num_turns: 0}));
}).on('close', async () => {
  crash('start');
  const res = await fetch(process.env.ANTHROPIC_BASE_URL + '/v1/messages', {
    method: 'POST',
    headers: {'content-type': 'application/json'},
    body: JSON.stringify({model: 'claude-sonnet-4-6', max_tokens: 100, stream: true, messages}),
  });
  crash('mid');
  await res.text();
});
`;

let token = async () => 'access';
let configs = 0;

const models: Record<Provider, () => LanguageModel> = {
  claude: () =>
    createAnthropic({
      apiKey: 'unused',
      fetch: createClaudeCodeFetch({
        command: join(dir, 'claude'),
        // One of its own each time, since a sign-in that was checked isn't checked again for a while.
        configDir: join(dir, `config-${configs++}`),
        upstream: origin,
      }),
    })('claude-sonnet-4-6'),
  chatgpt: () =>
    createOpenAI({
      apiKey: 'unused',
      baseURL: CHATGPT_API_BASE_URL,
      fetch: createChatGptFetch({
        getAccessToken: token,
        baseFetch: (input, init) =>
          fetch(String(input).replace(CHATGPT_API_BASE_URL, origin), init),
      }),
    })('gpt-6-sol'),
};

before(async () => {
  dir = mkdtempSync(join(tmpdir(), 'loop-recovery-'));
  writeFileSync(join(dir, 'claude'), FAKE_CLAUDE);
  chmodSync(join(dir, 'claude'), 0o755);
  await new Promise<void>(r => server.listen(0, '127.0.0.1', r));
  origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});

after(() => {
  server.closeAllConnections();
  server.close();
  rmSync(dir, {recursive: true, force: true});
});

function chat(provider: Provider, ...hits: Fault[]): Session {
  faults = hits;
  calls = 0;

  return new Session({
    model: models[provider](),
    sandbox: tempSandbox().sandbox,
    retryBackoffMs: [0, 0],
    onEvent: () => {},
  });
}

for (const provider of ['claude', 'chatgpt'] as const) {
  for (const fault of ['reset', 'overloaded'] as const) {
    test(`${provider}: ${fault} before any answer is tried again`, async () => {
      const result = await chat(provider, fault).run('hello');
      assert.equal(result.status, 'completed', result.error);
      assert.equal(result.text, 'part two.');
      assert.equal(calls, 2);
    });
  }

  for (const fault of [
    'reset-mid',
    'cut-mid',
    'error-mid',
    ...(provider === 'chatgpt' ? (['failed-mid'] as const) : []),
  ] as const) {
    test(`${provider}: ${fault} continues the reply where it stopped`, async () => {
      const result = await chat(provider, fault).run('hello');
      assert.equal(result.status, 'completed', result.error);
      assert.equal(result.text, 'Part one, part two.');
      assert.equal(calls, 2);
    });
  }

  test(`${provider}: an outage that lasts ends the turn with what arrived, and the next message works`, async () => {
    const session = chat(provider, 'cut-mid', 'reset', 'reset');
    const failed = await session.run('hello');
    assert.equal(failed.status, 'failed');
    assert.match(failed.error ?? '', /closed the connection.*tried 3 times/);
    assert.equal(calls, 3);

    const next = await session.run('again');
    assert.equal(next.status, 'completed', next.error);
    assert.equal(next.text, 'part two.');
  });
}

for (const at of ['status', 'replay', 'start', 'mid']) {
  test(`claude: Claude Code crashing (${at}) doesn't lose the turn`, async () => {
    const session = chat('claude');
    // Something to replay; the sign-in is only checked on the first message.
    if (at !== 'status') await session.run('first');
    const crash = join(dir, 'crash');
    writeFileSync(crash, at);

    const result = await session.run('hello');
    assert.equal(existsSync(crash), false, 'it crashed');
    assert.equal(result.status, 'completed', result.error);
  });
}

test('claude: a sign-in refused while the history is replayed isn’t tried again', async () => {
  const session = chat('claude');
  await session.run('first');
  const refusals = join(dir, 'signed-out');
  writeFileSync(refusals, '');

  try {
    const result = await session.run('hello');
    assert.equal(result.status, 'failed');
    assert.equal(readFileSync(refusals, 'utf8'), 'refused;');
  } finally {
    rmSync(refusals);
  }
});

test('chatgpt: a cut-off reply is caught however its content type is written', async () => {
  const chatgpt = createChatGptFetch({
    getAccessToken: async () => 'access',
    baseFetch: async () =>
      new Response('data: {}\n\n', {
        headers: {'content-type': 'Text/Event-Stream'},
      }),
  });

  const response = await chatgpt(`${CHATGPT_API_BASE_URL}/responses`, {
    method: 'POST',
    body: JSON.stringify({stream: true}),
  });

  await assert.rejects(response.text(), /ended unexpectedly/);
});

test('chatgpt: a reply cut off inside the event that ends it is caught', async () => {
  const end =
    'event: response.completed\r\ndata: {"type":"response.completed","response":{"id":"resp_1","status":"completed"}}\r\n\r\n';
  // Past where the event says what it is, and before its end.
  const inside = end.indexOf('"response":');

  /** The reply as read, having arrived in these pieces before the connection closed. */
  const read = async (...pieces: string[]) => {
    const chatgpt = createChatGptFetch({
      getAccessToken: async () => 'access',
      baseFetch: async () =>
        new Response(
          new ReadableStream({
            start(controller) {
              for (const piece of pieces)
                controller.enqueue(new TextEncoder().encode(piece));
              controller.close();
            },
          }),
          {headers: {'content-type': 'text/event-stream'}},
        ),
    });

    const response = await chatgpt(`${CHATGPT_API_BASE_URL}/responses`, {
      method: 'POST',
      body: JSON.stringify({stream: true}),
    });

    return response.text();
  };

  // Whole, however it's split on the way: in the middle of what it is, and of the empty line that ends it.
  assert.equal(await read(end), end);
  assert.equal(
    await read(end.slice(0, inside - 12), end.slice(inside - 12, -2), '\r\n'),
    end,
  );
  assert.equal(await read(end.slice(0, -1), '\n'), end);

  // Cut before its end, the event is never read: the reply hasn't ended.
  await assert.rejects(read(end.slice(0, inside)), /ended unexpectedly/);
  await assert.rejects(
    read(end.slice(0, inside), end.slice(inside, -2)),
    /ended unexpectedly/,
  );
});

test('chatgpt: OpenAI failing to renew the sign-in is tried again', async () => {
  const realFetch = globalThis.fetch;

  const outages: (() => Response)[] = [
    () => new Response('busy', {status: 503}),
    () => {
      throw new DOMException('timed out', 'TimeoutError');
    },
    () => {
      throw new TypeError('fetch failed', {
        cause: Object.assign(new Error('getaddrinfo'), {code: 'EAI_AGAIN'}),
      });
    },
  ];

  token = async () =>
    (
      await chatgptRefresh({
        type: 'chatgpt_oauth',
        access: 'old',
        refresh: 'refresh',
        expires: 0,
        accountId: 'user',
        clientId: 'client',
        idToken: 'id',
      })
    ).access;

  try {
    for (const outage of outages) {
      let renewals = 0;
      globalThis.fetch = (async (input, init) => {
        if (!String(input).startsWith('https://auth.openai.com/'))
          return realFetch(input, init);
        renewals += 1;

        return renewals === 1
          ? outage()
          : Response.json({access_token: 'new', expires_in: 3600});
      }) as typeof fetch;

      const result = await chat('chatgpt').run('hello');
      assert.equal(result.status, 'completed', result.error);
      assert.equal(renewals, 2);
    }
  } finally {
    globalThis.fetch = realFetch;
    token = async () => 'access';
  }
});
