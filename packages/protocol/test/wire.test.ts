import assert from 'node:assert/strict';
import {test} from 'node:test';

import {
  decodeWire,
  encodeWire,
  HOST_API_VERSION,
  MIN_CLIENT_API_VERSION,
  refuseClientVersion,
} from '../src/host-api/wire.ts';

const overJson = (value: unknown) =>
  decodeWire(JSON.parse(JSON.stringify(encodeWire(value))));

test('bytes survive JSON wherever they sit, and nothing else changes', () => {
  const bytes = new Uint8Array([0, 1, 2, 250, 255]);
  const value = {
    text: 'hi',
    n: 3,
    none: null,
    list: [bytes, 'x', {inner: bytes}],
    nested: {data: bytes},
  };

  const back = overJson(value) as typeof value;
  assert.deepEqual(back, value);
  assert.ok(back.nested.data instanceof Uint8Array);
  assert.deepEqual([...back.nested.data], [...bytes]);
});

test('a Buffer, or a view into a larger buffer, sends only its own bytes', () => {
  const big = new Uint8Array([9, 9, 1, 2, 3, 9]);
  const view = big.subarray(2, 5);
  assert.deepEqual([...(overJson(view) as Uint8Array)], [1, 2, 3]);
  assert.deepEqual(
    [...(overJson(Buffer.from('abc')) as Uint8Array)],
    [97, 98, 99],
  );
});

test('an object that merely has a $bytes key among others is left alone', () => {
  const value = {$bytes: 'AAA=', other: 1};
  assert.deepEqual(overJson(value), value);
});

const PROTO = '__proto__';

test('a __proto__ key crosses as an ordinary key, nested, in lists and around bytes', () => {
  const json =
    '{"nested":{"a":1,"__proto__":{"inner":true}},"list":[{"__proto__":[{"__proto__":null}]}]}';

  assert.equal(JSON.stringify(encodeWire(JSON.parse(json))), json);
  assert.equal(JSON.stringify(decodeWire(JSON.parse(json))), json);

  const own = {
    value: {data: new Uint8Array([1, 2])},
    writable: true,
    enumerable: true,
    configurable: true,
  };

  const back = overJson(Object.defineProperty({a: 1}, PROTO, own)) as object;
  assert.deepEqual(Object.keys(back), ['a', PROTO]);
  assert.deepEqual(Object.getOwnPropertyDescriptor(back, PROTO), own);
});

test('decoding never changes the prototype of what it returns at any depth, or of every object', () => {
  const before = Reflect.ownKeys(Object.prototype);

  const assertPlain = (value: unknown, json: string) => {
    if (!value || typeof value !== 'object' || value instanceof Uint8Array)
      return;

    assert.equal(
      Object.getPrototypeOf(value),
      Array.isArray(value) ? Array.prototype : Object.prototype,
      json,
    );

    for (const child of Object.values(value)) assertPlain(child, json);
  };

  for (const inner of ['{"b":2}', 'null', '[1]', '{"$bytes":"AQI="}']) {
    const json = `{"__proto__":${inner}}`;
    const out = decodeWire(JSON.parse(json)) as object;
    assert.deepEqual(Object.keys(out), [PROTO], json);
    assert.equal('b' in out, false);

    for (const at of [json, `{"nested":${json}}`, `[[${json}]]`])
      assertPlain(decodeWire(JSON.parse(at)), at);
  }

  assert.deepEqual(Reflect.ownKeys(Object.prototype), before);
});

test('a $bytes key beside a __proto__ key is not taken for bytes', () => {
  const json = '{"$bytes":"AQI=","__proto__":1}';
  assert.equal(JSON.stringify(overJson(JSON.parse(json))), json);
});

test('constructor and prototype are ordinary keys', () => {
  const json =
    '{"constructor":{"prototype":{"inner":true}},"prototype":{"a":1}}';

  const out = overJson(JSON.parse(json)) as object;
  assert.equal(JSON.stringify(out), json);
  assert.equal(Object.getPrototypeOf(out), Object.prototype);
  assert.equal('inner' in {}, false);
});

test('clients on a contract the host no longer serves are refused, and ones without a version too', () => {
  assert.equal(refuseClientVersion(String(HOST_API_VERSION)), null);
  assert.equal(refuseClientVersion(String(MIN_CLIENT_API_VERSION)), null);
  assert.match(refuseClientVersion(undefined) ?? '', /Update the app/);
  assert.match(
    refuseClientVersion(String(MIN_CLIENT_API_VERSION - 1)) ?? '',
    /too old/,
  );

  assert.match(refuseClientVersion('abc') ?? '', /too old/);
});
