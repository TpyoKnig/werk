import assert from 'node:assert/strict';
import {describe, it} from 'node:test';
import {setImmediate as settle} from 'node:timers/promises';

import {
  callRemoteHost,
  HttpHostTransport,
} from '../src/host-api/http-transport.ts';
import {
  API_VERSION_HEADER,
  encodeWire,
  HOST_API_VERSION,
  OUTDATED_CLIENT_MESSAGE,
} from '../src/host-api/wire.ts';

describe('callRemoteHost', () => {
  it('unwraps {ok: true, value} and decodes wire bytes', async () => {
    let seenUrl = '';
    let seenHeaders: Record<string, string> = {};
    let seenBody: unknown;

    const result = await callRemoteHost<{bytes: Uint8Array; count: number}>(
      {
        base: 'https://cloud.test',
        token: 'tok-1',
        fetch: async (url, init) => {
          seenUrl = String(url);
          seenHeaders = (init?.headers ?? {}) as Record<string, string>;
          seenBody = JSON.parse(String(init?.body));

          return new Response(
            JSON.stringify({
              ok: true,
              value: encodeWire({
                bytes: new Uint8Array([1, 2, 3]),
                count: 42,
              }),
            }),
            {status: 200, headers: {'content-type': 'application/json'}},
          );
        },
      },
      'getAppState',
      ['arg1', undefined, undefined],
    );

    assert.equal(seenUrl, 'https://cloud.test/api/call');
    assert.equal(seenHeaders.authorization, 'Bearer tok-1');
    assert.equal(seenHeaders[API_VERSION_HEADER], String(HOST_API_VERSION));
    assert.deepEqual(seenBody, {name: 'getAppState', args: ['arg1']});
    assert.equal(result.count, 42);
    assert.deepEqual(Array.from(result.bytes), [1, 2, 3]);
  });

  it('throws on HTTP 200 {ok: false, error}', async () => {
    await assert.rejects(
      () =>
        callRemoteHost(
          {
            base: 'https://cloud.test',
            token: 'tok-1',
            fetch: async () =>
              new Response(
                JSON.stringify({ok: false, error: 'Bad settings payload'}),
                {status: 200, headers: {'content-type': 'application/json'}},
              ),
          },
          'updateSettings',
          [{gitToken: 'x'}],
        ),
      /Bad settings payload/,
    );
  });

  it('handles 401 and 426 callbacks', async () => {
    let unauthorized = 0;
    let outdatedMsg = '';

    await assert.rejects(
      () =>
        callRemoteHost(
          {
            base: 'https://cloud.test',
            token: 'tok-1',
            fetch: async () => new Response('', {status: 401}),
          },
          'getAppState',
          [],
          {onUnauthorized: () => unauthorized++},
        ),
      /session expired/i,
    );

    assert.equal(unauthorized, 1);

    await assert.rejects(
      () =>
        callRemoteHost(
          {
            base: 'https://cloud.test',
            token: 'tok-1',
            fetch: async () => new Response('', {status: 426}),
          },
          'getAppState',
          [],
          {onOutdated: msg => (outdatedMsg = msg)},
        ),
      new RegExp(
        OUTDATED_CLIENT_MESSAGE.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'),
      ),
    );

    assert.equal(outdatedMsg, OUTDATED_CLIENT_MESSAGE);
  });
});

/** A transport whose first call is held until `release`, then answered with `status`; later ones succeed. */
function typingTransport(status: number) {
  const sent: string[] = [];
  let release = () => {};
  const held = new Promise<void>(resolve => {
    release = resolve;
  });
  let left = () => {};
  const firstLeft = new Promise<void>(resolve => {
    left = resolve;
  });
  let unauthorized = 0;

  const transport = new HttpHostTransport({
    base: 'https://cloud.test',
    token: 'tok-1',
    hangOnUnauthorized: true,
    onUnauthorized: () => unauthorized++,
    fetch: async (_url, init) => {
      // As `fetch` does with a call cancelled before it leaves.
      init?.signal?.throwIfAborted();
      const {args} = JSON.parse(String(init?.body)) as {
        args: [string, string];
      };
      sent.push(args[1]);

      // The first call is the slowest, as when a later one takes another connection.
      if (sent.length === 1) {
        left();
        await held;

        return new Response(JSON.stringify({ok: true}), {status});
      }

      return new Response(JSON.stringify({ok: true}));
    },
  });

  return {
    transport,
    sent,
    firstLeft,
    release,
    unauthorized: () => unauthorized,
    type: (data: string) => transport.call('terminalWrite', ['t1', data]),
  };
}

describe('HttpHostTransport terminal input', () => {
  it('sends a terminal’s keystrokes in order, one call at a time', async () => {
    const {sent, firstLeft, release, type} = typingTransport(200);
    const typed = [type('a')];
    await firstLeft;
    typed.push(...[...'bcdef'].map(type));
    // Given time to leave, the rest still waits for the first call's answer.
    await settle();
    assert.deepEqual(sent, ['a']);
    release();

    await Promise.all(typed);
    assert.deepEqual(sent, ['a', 'bcdef']);
  });

  it('forgets a terminal once its input is sent', async () => {
    const {transport, release, type} = typingTransport(200);
    release();

    await type('a');
    assert.equal(transport['input'].size, 0);
  });

  it('drops what waited behind a failed call, except Ctrl-C', async () => {
    const {sent, firstLeft, release, type} = typingTransport(502);
    const first = type('rm -rf /tmp/x/');
    await firstLeft;
    const rest = [type('cache'), type('\r')];
    const interrupt = type('\x03');
    release();

    await Promise.all(
      [first, ...rest].map(call => assert.rejects(call, /502/)),
    );
    await interrupt;
    await type('ls\r');
    assert.deepEqual(sent, ['rm -rf /tmp/x/', '\x03', 'ls\r']);
  });

  it('sends Ctrl-C in a call of its own, ahead of what’s typed after it', async () => {
    const {sent, firstLeft, release, type} = typingTransport(200);
    const typed = [type('a')];
    await firstLeft;
    typed.push(type('\x03'), type('ls'), type('\r'));
    release();

    await Promise.all(typed);
    assert.deepEqual(sent, ['a', '\x03', 'ls\r']);
  });

  it('gives up on input its caller cancels, with what waited behind it and nothing else', async () => {
    const {transport, sent, firstLeft, release, type} = typingTransport(200);
    const cancel = new AbortController();
    const first = type('a');
    await firstLeft;
    const cancelled = transport.call(
      'terminalWrite',
      ['t1', 'b'],
      cancel.signal,
    );
    const behind = type('c');
    cancel.abort(new Error('cancelled'));
    release();

    await first;
    await Promise.all(
      [cancelled, behind].map(call => assert.rejects(call, /cancelled/)),
    );
    assert.deepEqual(sent, ['a']);
  });

  // A call that hangs never settles, so only the timeout ends the test.
  it(
    'keeps sending after a 401, though other calls hang on one',
    {timeout: 5_000},
    async () => {
      const {sent, release, unauthorized, type} = typingTransport(401);
      const first = type('a');
      release();

      await assert.rejects(first, /session expired/i);
      await type('b');
      assert.equal(unauthorized(), 1);
      assert.deepEqual(sent, ['a', 'b']);

      // Any other call answered 401 is left hanging, for signing in again to take over.
      const other = typingTransport(401);
      let settled = false;
      void other.transport
        .call('getSettings')
        .catch(() => {})
        .then(() => (settled = true));
      other.release();
      await settle();
      assert.equal(other.unauthorized(), 1);
      assert.equal(settled, false);
    },
  );

  it('gives up on a call with no answer after 10 s, so typing goes on', async t => {
    const deadlines: {ms: number; abort: AbortController}[] = [];
    t.mock.method(AbortSignal, 'timeout', (ms: number) => {
      const abort = new AbortController();
      deadlines.push({ms, abort});

      return abort.signal;
    });
    let left = () => {};
    const firstLeft = new Promise<void>(resolve => (left = resolve));
    let calls = 0;
    const transport = new HttpHostTransport({
      base: 'https://cloud.test',
      token: 'tok-1',
      fetch: async (_url, init) => {
        if (++calls > 1) return new Response(JSON.stringify({ok: true}));
        left();

        return new Promise<Response>((_, reject) =>
          init?.signal?.addEventListener('abort', () =>
            reject(new Error('gave up')),
          ),
        );
      },
    });

    const first = transport.call('terminalWrite', ['t1', 'a']);
    await firstLeft;
    deadlines[0]!.abort.abort();

    await assert.rejects(first, /gave up/);
    await transport.call('terminalWrite', ['t1', 'b']);
    assert.equal(deadlines[0]!.ms, 10_000);
    assert.equal(calls, 2);
  });
});

describe('HttpHostTransport SSE', () => {
  it('streams pushes, unwraps event batches, and fires onReconnect after drop', async () => {
    const pushes: Array<{name: string; payload: unknown}> = [];
    let reconnects = 0;
    let attempt = 0;

    const encoder = new TextEncoder();

    const transport = new HttpHostTransport({
      base: 'https://cloud.test',
      token: 'tok-1',
      initialRetryMs: 10,
      maxRetryMs: 20,
      stallMs: 5_000,
      onReconnect: () => {
        reconnects++;
      },
      fetch: async () => {
        attempt++;
        const stream = new ReadableStream<Uint8Array>({
          start(controller) {
            if (attempt === 1) {
              controller.enqueue(
                encoder.encode(
                  `data: ${JSON.stringify({name: 'event', payload: [{type: 'a'}, {type: 'b'}]})}\n\n`,
                ),
              );

              controller.close();
            } else {
              controller.enqueue(
                encoder.encode(
                  `data: ${JSON.stringify({name: 'botsChanged', payload: null})}\n\n`,
                ),
              );

              // Stop after receiving the second push.
              setTimeout(() => transport.stop(), 10);
            }
          },
        });

        return new Response(stream, {status: 200});
      },
    });

    transport.startEvents((name, payload) => pushes.push({name, payload}));

    await new Promise(resolve => setTimeout(resolve, 120));
    transport.stop();

    assert.equal(reconnects, 1);
    assert.deepEqual(pushes, [
      {name: 'event', payload: {type: 'a'}},
      {name: 'event', payload: {type: 'b'}},
      {name: 'botsChanged', payload: null},
    ]);
  });
});
