import assert from 'node:assert/strict';
import {test} from 'node:test';

import {
  BOX_SCRIPT_OPEN_PATH,
  BOX_SCRIPT_PROTOCOL,
  boxScriptWorker,
  scriptWireJson,
  scriptWireValue,
} from '../src/cloud/box-script.ts';
import {SandboxError} from '../src/cloud/provider.ts';
import {readNdjsonStream} from '../src/cloud/remote-provider.ts';

/** A reply's body arriving in these pieces. Left open unless `close`, as a running script's stream is. */
function body(pieces: string[], close = true) {
  return new ReadableStream<Uint8Array>({
    start(controller) {
      for (const piece of pieces)
        controller.enqueue(new TextEncoder().encode(piece));
      if (close) controller.close();
    },
  });
}

test('a frame longer than can be kept is refused, when it arrives whole too', async () => {
  const frames: unknown[] = [];
  const read = (...pieces: string[]) =>
    readNdjsonStream(body(pieces), frame => frames.push(frame), 7);

  // As long as is kept, each: read.
  await read('{"a":1}\n{"b":2}\n');
  assert.deepEqual(frames, [{a: 1}, {b: 2}]);

  // One piece holding a longer frame and its newline: the one before it is read, and it is not.
  await assert.rejects(
    read('{"c":3}\n{"long":true}\n'),
    /more than can be kept/,
  );
  assert.deepEqual(frames, [{a: 1}, {b: 2}, {c: 3}]);

  // Nor is one whose newline hasn't come yet.
  await assert.rejects(read('{"long":', 'true}\n'), /more than can be kept/);
  assert.equal(frames.length, 3);
});

/**
 * A script worker whose box answers a start with `frames`. `onSend` is told, with each message sent to the box after
 * it, the answers the ones before got; what it throws is what sending the message fails with.
 */
function worker(
  frames: string[],
  onSend: (earlier: Response[]) => void = () => {},
) {
  const answers: Response[] = [];

  const port = boxScriptWorker({
    url: 'http://box.test',
    token: 'token',
    fetch: async input => {
      if (String(input).endsWith(BOX_SCRIPT_OPEN_PATH))
        return new Response(body(frames, false));
      onSend([...answers]);
      answers.push(new Response('{"ok":true}'));

      return answers.at(-1)!;
    },
  });

  /** How it ended: the error it failed with, if any, and its exit code. */
  const ended = new Promise<{error?: Error; code: number}>(resolve => {
    let error: Error | undefined;
    port.on('error', err => (error = err as Error));
    port.on('exit', (code: number) => resolve({error, code}));
  });

  port.postMessage({type: 'start', payload: {code: 'return 1'}});

  return {port, ended};
}

/** A value as the other side of the script routes reads it. */
const crossed = (value: unknown) =>
  scriptWireValue(JSON.parse(scriptWireJson(value)));

test('what a script keeps or returns crosses as a structured clone of it would be: every kind, and each inside the others', () => {
  const bytes = () => new Uint8Array([1, 2, 255]);

  const kinds: Record<string, unknown> = {
    map: new Map<unknown, unknown>([
      ['a', 1],
      [{k: 1}, new Set<unknown>([1n, 'x'])],
      [2, new Map([[null, undefined]])],
    ]),
    set: new Set<unknown>([1, 'a', new Map([['b', bytes()]]), [new Set()]]),
    bigints: [123456789012345678901234567890n, -5n, 0n, -(2n ** 64n)],
    dates: [new Date(86_400_000), new Date(NaN)],
    regexps: [/a+b/gi, /\//u, new RegExp('')],
    numbers: [NaN, Infinity, -Infinity, -0, 0, 1.5, 2 ** 53, 1e21, 5e-324],
    views: [
      new Float64Array([1.5, NaN, -0]),
      new Int8Array([-1]),
      new Uint8ClampedArray([300, 1]),
      new Int16Array([-1, 2]),
      new Uint16Array(0),
      new Int32Array([7]),
      new Uint32Array([8]),
      new Float32Array([0.5]),
      new BigInt64Array([1n, -2n]),
      new BigUint64Array([5n]),
      new DataView(new Uint8Array([1, 2, 3, 4]).buffer),
      new Uint8Array([9, 8, 7]).buffer,
    ],
    errors: [
      new TypeError('boom', {cause: new RangeError('inner')}),
      new Error(),
      new EvalError('e'),
      new ReferenceError('r'),
      new SyntaxError('s'),
      new URIError('u'),
      new Error('with no cause but the word', {cause: undefined}),
    ],
    // A key a script cleared, an argument it left out, and `null`, which is a value of its own.
    undefineds: {
      cleared: undefined,
      args: ['a', undefined, {timeout: undefined}, null, {a: null}],
      map: new Map([[undefined, undefined]]),
      set: new Set([undefined]),
    },
    plain: [{}, [], '', 'a\u0000b\ud800\u2028', true, false],
    // Bytes stay bytes in a Map or a Set, however deep.
    bytes: new Map<string, unknown>([
      ['direct', bytes()],
      ['deep', {list: [bytes()]}],
      ['inner', new Map([['set', new Set([bytes()])]])],
    ]),
  };

  for (const [name, value] of Object.entries(kinds))
    assert.deepStrictEqual(crossed(value), structuredClone(value), name);

  // On their own too, not only inside something.
  for (const value of [undefined, null, NaN, -0, Infinity, 42n, 'text', 7])
    assert.ok(Object.is(crossed(value), value), `${String(value)} alone`);

  // An error keeps the stack it had, and one given none has none.
  const failed = new TypeError('boom');
  const stackless = Object.assign(new Error('bare'), {stack: undefined});
  const [kept, bare] = crossed([failed, stackless]) as Error[];
  assert.equal(kept!.stack, failed.stack);
  assert.equal(bare!.stack, undefined);
  // What a clone does with a value is what's written, so a Buffer arrives as the byte array a clone makes of it.
  const buffer = crossed(Buffer.from('abc'));
  assert.deepStrictEqual(buffer, new Uint8Array([97, 98, 99]));
});

test('an object used in two places is one object on the other side, and one that holds itself still does', () => {
  const shared = {n: 1};
  const items = [{id: 1}, {id: 2}];
  const [date, view, error, regexp] = [
    new Date(5),
    new Uint8Array([1]),
    new Error('e'),
    /x/,
  ];

  const out = crossed({
    a: shared,
    b: shared,
    list: [shared],
    items,
    byId: new Map(items.map(item => [item.id, item])),
    leaves: [date, date, view, view, error, error, regexp, regexp],
  }) as {
    a: object;
    b: object;
    list: object[];
    items: object[];
    byId: Map<number, object>;
    leaves: object[];
  };
  assert.equal(out.a, out.b);
  assert.equal(out.list[0], out.a);
  assert.equal(out.byId.get(2), out.items[1]);
  assert.notEqual(out.items[0], out.items[1]);
  for (const i of [0, 2, 4, 6]) assert.equal(out.leaves[i], out.leaves[i + 1]);

  const self: Record<string, unknown> = {name: 'self'};
  self.self = self;
  const list: unknown[] = [1];
  list.push(list);
  const map = new Map<unknown, unknown>();
  map.set('me', map).set(map, 'key');
  const set = new Set<unknown>();
  set.add(set);
  const loop = new Error('loop');
  loop.cause = loop;
  const child: Record<string, unknown> = {};
  const parent = {children: [child]};
  child.parent = parent;
  const held = {self, list, map, set, parent};
  const back = crossed(held) as typeof held;
  // On its own: `deepStrictEqual` can't follow an error that is its own cause.
  const looped = crossed(loop) as Error;

  assert.equal(looped.cause, looped);
  assert.equal(back.self.self, back.self);
  assert.equal(back.list[1], back.list);
  assert.equal(back.map.get('me'), back.map);
  assert.equal(back.map.get(back.map), 'key');
  assert.ok(back.set.has(back.set));
  assert.equal(back.parent.children[0]!.parent, back.parent);
  assert.deepStrictEqual(back, structuredClone(held));
});

test('a script’s own object that looks like a tag is not taken for one', () => {
  const own = [
    {$bytes: 'AQID'},
    {$undefined: true},
    {$ref: 0},
    {$number: 'NaN'},
    {$bigint: 'ff'},
    {$view: ['ArrayBuffer', {$bytes: ''}]},
    {$date: 0},
    {$regexp: ['a', 'g']},
    {$map: [1, 2]},
    {$set: [1]},
    {$error: {name: 'Error'}},
    {$unknown: 1},
    {$: 1},
    {$$bytes: 'AQID'},
    {$$$: {$bytes: 'AQID'}},
    // Not one key, so never a tag.
    {$bytes: 'AQID', other: 1},
    {'': 1},
  ];

  assert.deepStrictEqual(crossed(own), own);
  for (const value of own) assert.deepStrictEqual(crossed(value), value);
  // Written with one more `$`, which the reader takes off again.
  assert.equal(scriptWireJson({$bytes: 'AQID'}), '{"$$bytes":"AQID"}');
  assert.equal(scriptWireJson({$$bytes: 1}), '{"$$$bytes":1}');
  assert.equal(scriptWireJson(new Uint8Array([1, 2, 3])), '{"$bytes":"AQID"}');
});

test('a key named as an object’s prototype or its constructor is a key, written and read', () => {
  const named = JSON.parse(
    '{"__proto__": {"polluted": true}, "constructor": {"prototype": {"polluted": true}}, "toString": 3}',
  ) as Record<string, unknown>;

  const lone = JSON.parse('{"__proto__": {"polluted": true}}') as object;
  // Written too, as the key it is.
  assert.equal(scriptWireJson(lone), '{"__proto__":{"polluted":true}}');

  const read = crossed({named, lone, map: new Map([['__proto__', named]])}) as {
    named: Record<string, unknown>;
    lone: object;
    map: Map<string, object>;
  };

  assert.deepStrictEqual(Object.keys(read.named), [
    '__proto__',
    'constructor',
    'toString',
  ]);

  assert.deepStrictEqual(Object.keys(read.lone), ['__proto__']);
  assert.deepStrictEqual(Object.keys(read.map.get('__proto__')!), [
    '__proto__',
    'constructor',
    'toString',
  ]);

  // The same from a side that writes such keys itself, under a tag's escape too.
  const sent = scriptWireValue(
    JSON.parse(
      '{"__proto__": {"polluted": true}, "in": {"$$__proto__": {"polluted": true}}, "list": [{"__proto__": null}]}',
    ),
  ) as {in: object; list: object[]};

  assert.deepStrictEqual(Object.keys(sent), ['__proto__', 'in', 'list']);
  assert.deepStrictEqual(Object.keys(sent.in), ['$__proto__']);

  for (const object of [read.named, read.lone, sent, sent.in, sent.list[0]!])
    assert.equal(Object.getPrototypeOf(object), Object.prototype);

  assert.equal(({} as {polluted?: boolean}).polluted, undefined);
  assert.equal(Object.prototype.constructor, Object);
});

test('what the other side sends that is no value as written is refused, not guessed at', () => {
  for (const sent of [
    // A tag from a build this one doesn't know.
    '{"$nope": 1}',
    '[{"a": {"$holes": 3}}]',
    // A use of an object that isn't there, or not yet.
    '{"$ref": 0}',
    '[{"$ref": 1}]',
    '[{"$ref": -1}]',
    '[{"$ref": 0.5}]',
    '[{"$ref": "0"}]',
    '[{"$ref": "length"}]',
    // Tags whose bodies aren't what they say.
    '{"$undefined": false}',
    '{"$number": "1"}',
    '{"$number": "constructor"}',
    '{"$bigint": "0x10"}',
    '{"$bigint": "12n"}',
    '{"$bigint": ""}',
    '{"$bigint": 12}',
    '{"$bytes": "%"}',
    '{"$bytes": 1}',
    '{"$view": ["Function", {"$bytes": ""}]}',
    '{"$view": ["constructor", {"$bytes": ""}]}',
    '{"$view": ["Uint8Array", {"$bytes": ""}]}',
    '{"$view": ["Float64Array", {"$bytes": "AQ=="}]}',
    '{"$view": ["Float64Array", "AQ=="]}',
    '{"$view": ["Float64Array"]}',
    '{"$date": "1970-01-01"}',
    '{"$regexp": ["(", ""]}',
    '{"$regexp": ["a", "zz"]}',
    '{"$regexp": "a"}',
    '{"$map": [1]}',
    '{"$map": {"a": 1}}',
    '{"$set": {"a": 1}}',
    '{"$error": {"name": "constructor"}}',
    '{"$error": {"name": "Function", "message": "return process"}}',
    '{"$error": {"name": "Error", "message": 1}}',
    '{"$error": {"name": "Error", "stack": {}}}',
    '{"$error": "Error"}',
  ])
    assert.throws(
      () => scriptWireValue(JSON.parse(sent)),
      /A script's message can't be read/,
      sent,
    );
});

test('a few characters that use one value over and over are not read out into more than a frame could hold', () => {
  // Forty lists, each holding the one before it twice: a thousand characters that would be read as 2^40 values.
  let doubled: unknown[] = [0];
  for (let i = 0; i < 40; i++) doubled = [doubled, doubled];
  const written = scriptWireJson(doubled);

  assert.ok(written.length < 1_000, `${written.length} characters`);
  assert.throws(
    () => scriptWireValue(JSON.parse(written)),
    /uses the same values too many times/,
  );

  // The box, which passes what it reads to a worker as a clone, reads it as the forty lists it is.
  let levels = 0;
  for (
    let list = scriptWireValue(JSON.parse(written), Infinity) as unknown[];
    list.length === 2 && list[0] === list[1];
    list = list[0] as unknown[]
  )
    levels++;
  assert.equal(levels, 40);

  // Using many small values again is what an index does, and is read.
  const items = Array.from({length: 10_000}, (_, id) => ({id}));
  const index = crossed({
    items,
    again: items,
    byId: Object.fromEntries(items.map(item => [item.id, item])),
  }) as {items: object[]; again: object[]; byId: Record<string, object>};

  assert.equal(index.again, index.items);
  assert.equal(index.byId[9_999], index.items[9_999]);
});

test('a view brings its own bytes and nothing else of the buffer behind it', () => {
  const behind = Buffer.from('a secret beside it');
  const view = behind.subarray(0, 2);

  assert.equal(scriptWireJson(view), '{"$bytes":"YSA="}');
  assert.equal(
    scriptWireJson(new Uint16Array(behind.buffer, behind.byteOffset, 1)),
    '{"$view":["Uint16Array",{"$bytes":"YSA="}]}',
  );

  const pool = new Uint8Array([1, 2, 3, 4, 5, 6]);
  const [part, wide, whole] = crossed([
    new Uint8Array(pool.buffer, 1, 3),
    new Uint16Array(pool.buffer, 2, 2),
    pool.buffer,
  ]) as [Uint8Array, Uint16Array, ArrayBuffer];

  assert.deepStrictEqual(part, new Uint8Array([2, 3, 4]));
  assert.deepStrictEqual([part.byteOffset, part.buffer.byteLength], [0, 3]);
  assert.deepStrictEqual(wide, new Uint16Array(pool.buffer.slice(2, 6)));
  assert.deepStrictEqual([wide.byteOffset, wide.buffer.byteLength], [0, 4]);
  // A buffer given as itself is given whole.
  assert.deepStrictEqual(whole, pool.buffer);
  assert.notEqual(wide.buffer, whole);
});

test('what can’t be written is refused with its name, where a clone would refuse it and where a clone would carry it', () => {
  class Point {
    x = 1;
  }

  for (const [value, named] of [
    // A clone refuses these too.
    [() => 1, /A function can't be sent/],
    [Symbol('s'), /A symbol can't be sent/],
    [Promise.resolve(1), /the class Promise can't be sent/],
    [new SharedArrayBuffer(4), /the class SharedArrayBuffer can't be sent/],
    // These a clone carries, and nothing here is written for them.
    [Object(5), /the class Number can't be sent/],
    [Object('s'), /the class String can't be sent/],
    [new DOMException('x'), /the class DOMException can't be sent/],
    [new Int32Array(new SharedArrayBuffer(8)), /shared or can change its size/],
    [
      Reflect.construct(ArrayBuffer, [2, {maxByteLength: 8}]),
      /shared or can change its size/,
    ],
    // A clone makes plain objects and errors of these, which the server does before it writes what it's refused.
    [new Point(), /An object of the class Point can't be sent/],
    [new (class Mine extends Error {})('mine'), /the class Mine can't be sent/],
  ] as const)
    assert.throws(() => scriptWireJson({in: [value]}), named);
});

const OPENED = '{"type":"opened","scriptId":"s1"}\n';
const PING = '{"type":"ping"}\n';

// Waiting on what isn't a frame is what's being ruled out, so the test is given an end of its own.
test(
  'what a box sends that isn’t a frame fails the script, where waiting on it would hang',
  {timeout: 5_000},
  async () => {
    for (const unread of [
      '{"type":"finished","code":0}\n',
      '{"type":"exit"}\n',
      '{"type":"opened"}\n',
      'null\n',
      '"exit"\n',
    ]) {
      const {error, code} = await worker([OPENED, PING, unread]).ended;
      assert.match(error?.message ?? '', /cannot read/, unread);
      assert.equal(code, 1);
    }

    // A box saying it's still there is read past: the script ends as the box then says it did.
    assert.deepEqual(
      await worker([OPENED, PING, '{"type":"exit","code":0}\n']).ended,
      {error: undefined, code: 0},
    );
  },
);

test('the answer to a message is read to its end before the next is sent, so the connection can carry it', async () => {
  const sent = new Promise<boolean[]>(resolve => {
    const {port} = worker([OPENED], earlier => {
      // The second message is on its way.
      if (earlier.length === 1) {
        resolve(earlier.map(answer => answer.bodyUsed));
        void port.terminate();
      }
    });

    port.postMessage({type: 'rpc-ok', id: 1, value: 'one'});
    port.postMessage({type: 'rpc-ok', id: 2, value: 'two'});
  });

  assert.deepEqual(await sent, [true]);
});

test('ending a script gives up on a message still on its way to the box', async () => {
  let left = () => {};
  const onItsWay = new Promise<void>(resolve => (left = resolve));
  let sending: AbortSignal | null | undefined;

  const port = boxScriptWorker({
    url: 'http://box.test',
    token: 'token',
    fetch: async (input, init) => {
      if (String(input).endsWith(BOX_SCRIPT_OPEN_PATH))
        return new Response(body([OPENED], false));
      sending = init?.signal;
      left();

      // A box that never answers.
      return new Promise<Response>(() => {});
    },
  });

  port.postMessage({type: 'start', payload: {code: 'return 1'}});
  port.postMessage({type: 'rpc-ok', id: 1, value: 'one'});
  await onItsWay;
  assert.equal(sending?.aborted, false);
  await port.terminate();
  assert.equal(sending?.aborted, true);
});

test('a box that is gone when a message is sent was lost while the script ran, whichever notices first', async () => {
  // As the box's provider says of one it can't connect to, which for a script not yet started means nothing ran.
  const gone = worker([OPENED], () => {
    throw new SandboxError(
      "The sandbox can't be reached at http://box.test.",
      503,
    );
  });

  gone.port.postMessage({type: 'rpc-ok', id: 1, value: 'one'});
  assert.match(
    (await gone.ended).error?.message ?? '',
    /connection to the sandbox box was lost while the script ran/,
  );

  // A token the box refuses is still said to be that.
  const refused = worker([OPENED], () => {
    throw new SandboxError("The sandbox refused the server's token.", 401);
  });

  refused.port.postMessage({type: 'rpc-ok', id: 1, value: 'one'});
  assert.match((await refused.ended).error?.message ?? '', /refused/);
});

test('a start is written as the box reads it: on its own, with the version and the heap limit beside it', async () => {
  let sent: (body: string) => void = () => {};

  const body = new Promise<string>(resolve => (sent = resolve));

  const port = boxScriptWorker({
    url: 'http://box.test',
    token: 'token',
    maxOldGenerationSizeMb: 64,
    fetch: async (_input, init) => {
      sent(String(init?.body));

      return new Response(new ReadableStream());
    },
  });

  const shared = {n: 1};

  port.postMessage({
    type: 'start',
    payload: {code: 'return 1', initialState: {a: shared, b: shared, n: 5n}},
  });

  const start = JSON.parse(await body) as Record<string, unknown>;
  assert.equal(start.protocol, BOX_SCRIPT_PROTOCOL);
  assert.equal(start.maxOldGenerationSizeMb, 64);
  // Read alone, as the box reads it, what was one object is one object: its place is counted from where this starts.
  const {code, initialState} = scriptWireValue(start.start) as {
    code: string;
    initialState: {a: object; b: object; n: bigint};
  };

  assert.equal(code, 'return 1');
  assert.equal(initialState.a, initialState.b);
  assert.deepStrictEqual(initialState, {a: shared, b: shared, n: 5n});
  await port.terminate();
});

// Taken for a value, what can't be read would leave the script waiting: the test is given an end of its own.
test(
  'a message from the box that can’t be read fails the script, and one that can arrives as what it was',
  {timeout: 5_000},
  async () => {
    const unread = worker([
      OPENED,
      '{"type":"message","message":{"type":"done","result":{"$nope":1}}}\n',
    ]);

    const {error, code} = await unread.ended;
    assert.match(error?.message ?? '', /can't be read: \$nope is not a tag/);
    assert.equal(code, 1);

    const read = worker([
      OPENED,
      `{"type":"message","message":${scriptWireJson({type: 'done', result: new Map([[1n, new Date(0)]])})}}\n`,
      '{"type":"exit","code":0}\n',
    ]);

    const messages: unknown[] = [];
    read.port.on('message', (message: unknown) => messages.push(message));
    assert.deepEqual(await read.ended, {error: undefined, code: 0});
    assert.deepStrictEqual(messages, [
      {type: 'done', result: new Map([[1n, new Date(0)]])},
    ]);
  },
);
