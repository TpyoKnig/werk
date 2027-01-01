import {EventEmitter} from 'node:events';

import type {ScriptWorkerPort} from '@n8n-werk/protocol';
import {decodeWire, encodeWire} from '@n8n-werk/protocol/host-api/wire';

import {SandboxError} from './provider.ts';
import {readNdjsonStream} from './remote-provider.ts';

/** Starts a `run_script` program in the box and streams what its worker says. Only a sandbox box serves these. */
export const BOX_SCRIPT_OPEN_PATH = '/api/box/script/open';
/** Passes one of the server's messages on to a running program's worker. */
export const BOX_SCRIPT_SEND_PATH = '/api/box/script/send';

/**
 * The version of the script routes, sent with every start. Raise it when the messages change shape: a box that speaks
 * another refuses the start, so a script is never run half understood. 2: values are written as `scriptWireJson`
 * writes them now. 1 wrote a Map, a Set and a bigint as plain values, and its reader would take today's tags for a
 * script's own objects.
 */
export const BOX_SCRIPT_PROTOCOL = 2;

/** The longest frame a box may send: a script's whole result and state, which its worker caps at 128 MiB, as JSON. */
const MAX_FRAME_CHARS = 256 * 1024 * 1024;

/**
 * The most values one message from a box may hold once read, a value that is used again counted each time: what the
 * longest frame could spell out in full. A few characters can use one large value again and again, and what shows a
 * result or checks a call's arguments in the server walks every use of it.
 */
const MAX_MESSAGE_VALUES = MAX_FRAME_CHARS / 2;

export type BoxScriptFrame =
  | {type: 'opened'; scriptId: string}
  | {type: 'message'; message: unknown}
  | {type: 'ping'}
  | {type: 'exit'; code: number}
  | {type: 'error'; error: string; code?: string};

/** Whether what the box sent is a frame as written above. JSON can hold anything, and a box may be of another build. */
function isBoxScriptFrame(value: unknown): value is BoxScriptFrame {
  if (typeof value !== 'object' || value === null) return false;
  const frame = value as Record<string, unknown>;

  switch (frame.type) {
    case 'opened':
      return typeof frame.scriptId === 'string';
    case 'message':
      return 'message' in frame;
    case 'ping':
      return true;
    case 'exit':
      return typeof frame.code === 'number';
    case 'error':
      return typeof frame.error === 'string';
    default:
      return false;
  }
}

/** The numbers JSON has no word for, by the name each is written under. */
const NUMBERS: Record<string, number> = {
  NaN,
  Infinity,
  '-Infinity': -Infinity,
  '-0': -0,
};

/** The kinds of error a structured clone keeps apart, by name; it makes an `Error` of any other. */
const ERRORS: Record<string, new (message?: string) => Error> = {
  Error,
  EvalError,
  RangeError,
  ReferenceError,
  SyntaxError,
  TypeError,
  URIError,
};

type ViewOfBytes = new (buffer: ArrayBufferLike) => ArrayBufferView;

// Newer than the oldest Node this runs on, and than the TypeScript library set up here.
const {Float16Array: Float16} = globalThis as {Float16Array?: ViewOfBytes};

/** The views of bytes a value may be, by name. Where Node has no `Float16Array`, one is neither written nor read. */
const VIEWS: Record<string, ViewOfBytes> = {
  DataView,
  Int8Array,
  Uint8ClampedArray,
  Int16Array,
  Uint16Array,
  Int32Array,
  Uint32Array,
  Float32Array,
  Float64Array,
  BigInt64Array,
  BigUint64Array,
  ...(Float16 && {Float16Array: Float16}),
};

/** Whether parsed JSON is an object with keys, not a list and not `null`. */
const isRecord = (json: unknown): json is Record<string, unknown> =>
  typeof json === 'object' && json !== null && !Array.isArray(json);

/**
 * A value as JSON for the other side of the script routes, so that what is read there is what a structured clone of it
 * would be, which is how a script's values reach a worker in the same process: a Map, a Set, a Date, a RegExp, an
 * error, a bigint, bytes and the other views of them stay what they are, `undefined`, `NaN`, the infinities and `-0`
 * too, and an object used in two places, or holding itself, is one object on the other side. What JSON has no word for
 * is an object with one key, its tag: `$bytes` as `encodeWire` writes it, and the others here. A script's own object
 * of that shape is written with one more `$` on its key, so it can't be taken for one.
 *
 * Three things differ from a clone. A view brings only its own bytes, not the whole buffer behind it, which on the
 * server may hold what the box must never see. An array is written as its items: a hole as `undefined`, and nothing of
 * what else was set on it. And what is none of the above throws: what a clone refuses too (a function, a symbol), and
 * what it would carry (a `Number` object, memory that is shared or can grow, one of Node's own classes).
 */
export function scriptWireJson(value: unknown): string {
  /** Every object written so far and its place in that order, which a later use of it is written as. */
  const written = new Map<object, number>();

  const write = (v: unknown): unknown => {
    switch (typeof v) {
      case 'undefined':
        return {$undefined: true};
      case 'number':
        if (Number.isFinite(v) && !Object.is(v, -0)) return v;

        return {$number: Object.is(v, -0) ? '-0' : String(v)};
      case 'bigint':
        // In hexadecimal, which is written and read in the time its length takes; decimal takes far longer.
        return {$bigint: v.toString(16)};
      case 'string':
      case 'boolean':
        return v;
      case 'object':
        break;
      default:
        throw new TypeError(`A ${typeof v} can't be sent.`);
    }

    if (v === null) return v;
    const earlier = written.get(v);
    if (earlier !== undefined) return {$ref: earlier};
    written.set(v, written.size);

    if (Array.isArray(v)) {
      const items: unknown[] = [];
      // By its length, so a hole is written as the `undefined` it reads as.
      for (let i = 0; i < v.length; i++) items.push(write(v[i]));

      return items;
    }

    const proto: unknown = Object.getPrototypeOf(v);

    if (proto === Object.prototype || proto === null) {
      const record = v as Record<string, unknown>;
      const keys = Object.keys(record);
      const escape = keys.length === 1 && keys[0]!.startsWith('$') ? '$' : '';
      // With no prototype, so a key named `__proto__` is written as the key it is.
      const out = Object.create(null) as Record<string, unknown>;
      for (const key of keys) out[escape + key] = write(record[key]);

      return out;
    }

    const kind = Object.prototype.toString.call(v).slice(8, -1);

    if (v instanceof ArrayBuffer || ArrayBuffer.isView(v)) {
      const buffer = v instanceof ArrayBuffer ? v : v.buffer;

      // A clone goes on sharing such memory, or leaves it able to grow, and bytes written out can do neither.
      if (
        !(buffer instanceof ArrayBuffer) ||
        ('resizable' in buffer && buffer.resizable)
      )
        throw new TypeError(
          "Memory that is shared or can change its size can't be sent.",
        );

      const bytes =
        v instanceof ArrayBuffer
          ? new Uint8Array(v)
          : new Uint8Array(buffer, v.byteOffset, v.byteLength);

      // A Buffer too, as a clone makes a byte array of one.
      if (kind === 'Uint8Array') return encodeWire(bytes);

      if (kind === 'ArrayBuffer' || Object.hasOwn(VIEWS, kind))
        return {$view: [kind, encodeWire(bytes)]};
    }

    if (v instanceof Date) {
      const time = v.getTime();

      return {$date: Number.isNaN(time) ? null : time};
    }

    if (v instanceof RegExp) return {$regexp: [v.source, v.flags]};

    if (v instanceof Map) {
      const entries: unknown[] = [];
      for (const [key, entry] of v) entries.push(write(key), write(entry));

      return {$map: entries};
    }

    if (v instanceof Set) {
      const entries: unknown[] = [];
      for (const entry of v) entries.push(write(entry));

      return {$set: entries};
    }

    // Only what a clone makes: an error of a class of its own has another prototype, and is refused below.
    if (
      v instanceof Error &&
      Object.hasOwn(ERRORS, v.name) &&
      proto === ERRORS[v.name]!.prototype
    )
      return {
        $error: {
          name: v.name,
          ...(Object.hasOwn(v, 'message') && {message: String(v.message)}),
          ...(typeof v.stack === 'string' && {stack: v.stack}),
          ...(Object.hasOwn(v, 'cause') && {cause: write(v.cause)}),
        },
      };

    throw new TypeError(
      `An object of the class ${v.constructor?.name || kind} can't be sent.`,
    );
  };

  return JSON.stringify(write(value));
}

/**
 * What `scriptWireJson` wrote, read back from its parsed JSON. The other side may be of another build, or not what it
 * says it is: anything but what is written above throws (a tag not known here, bytes that aren't base64, a use of an
 * object not yet read), as does a message that uses the same values more often than `maxValues` allows. What is read
 * is only ever a value: a key named `__proto__` is a key, and a name picks a kind only from the lists above.
 */
export function scriptWireValue(
  json: unknown,
  maxValues = MAX_MESSAGE_VALUES,
): unknown {
  /** Every object read so far, in the order they were written, which a later use of one gives its place in. */
  const made: object[] = [];
  /** How many values each holds, once it is read to its end. */
  const sizes: number[] = [];
  let count = 0;

  const unread = (why: string): never => {
    throw new Error(why);
  };

  const spend = (values: number) => {
    count += values;
    if (count > maxValues) unread('it uses the same values too many times');
  };

  const keep = <T extends object>(object: T): T => {
    made.push(object);

    return object;
  };

  const bytes = (node: unknown): Uint8Array => {
    const read = decodeWire(node);

    return read instanceof Uint8Array ? read : unread('bytes written as none');
  };

  const tagged = (tag: string, body: unknown, node: unknown): unknown => {
    const list = Array.isArray(body) ? (body as unknown[]) : undefined;
    const malformed = () => unread(`what it gives as ${tag} is not one`);

    switch (tag) {
      case '$undefined':
        return body === true ? undefined : malformed();
      case '$number':
        return typeof body === 'string' && Object.hasOwn(NUMBERS, body)
          ? NUMBERS[body]
          : malformed();

      case '$bigint': {
        const [, sign, digits] =
          (typeof body === 'string' && /^(-?)([0-9a-f]+)$/.exec(body)) ||
          malformed();

        return sign ? -BigInt(`0x${digits}`) : BigInt(`0x${digits}`);
      }

      case '$ref':
        if (typeof body !== 'number' || !Object.hasOwn(made, body))
          return unread('it uses a value it has not given yet');
        // What is still being read holds this use of itself, and is counted where it ends.
        spend(sizes[body] ?? 0);

        return made[body];
      case '$bytes':
        return keep(bytes(node));

      case '$view': {
        const [kind, written] = list?.length === 2 ? list : malformed();
        const {buffer} = bytes(written);
        if (kind === 'ArrayBuffer') return keep(buffer);

        return typeof kind === 'string' && Object.hasOwn(VIEWS, kind)
          ? keep(new VIEWS[kind]!(buffer))
          : malformed();
      }

      case '$date':
        return body === null || typeof body === 'number'
          ? keep(new Date(body ?? NaN))
          : malformed();

      case '$regexp': {
        const [source, flags] = list?.length === 2 ? list : malformed();

        return typeof source === 'string' && typeof flags === 'string'
          ? keep(new RegExp(source, flags))
          : malformed();
      }

      case '$map': {
        if (!list || list.length % 2) return malformed();
        const map = keep(new Map<unknown, unknown>());
        for (let i = 0; i < list.length; i += 2)
          map.set(read(list[i]), read(list[i + 1]));

        return map;
      }

      case '$set': {
        const set = keep(new Set<unknown>());
        for (const entry of list ?? malformed()) set.add(read(entry));

        return set;
      }

      case '$error': {
        if (!isRecord(body)) return malformed();
        const {name, message, stack} = body;

        if (
          typeof name !== 'string' ||
          !Object.hasOwn(ERRORS, name) ||
          (message !== undefined && typeof message !== 'string') ||
          (stack !== undefined && typeof stack !== 'string')
        )
          return malformed();

        const error = keep(new ERRORS[name]!(message));
        // A clone keeps the stack it was given, and has none where there was none.
        error.stack = stack;
        if (Object.hasOwn(body, 'cause'))
          Object.defineProperty(error, 'cause', {
            value: read(body.cause),
            writable: true,
            configurable: true,
          });

        return error;
      }

      default:
        return unread(`${tag} is not a tag known here`);
    }
  };

  const read = (node: unknown): unknown => {
    spend(1);
    if (node === null || typeof node !== 'object') return node;
    // The place the object made of this takes, if it makes one.
    const place = made.length;
    const before = count;
    let value: unknown;

    if (!isRecord(node)) {
      const items = keep<unknown[]>([]);
      for (const item of node as unknown[]) items.push(read(item));
      value = items;
    } else {
      const keys = Object.keys(node);
      const tag =
        keys.length === 1 && keys[0]!.startsWith('$') ? keys[0]! : undefined;

      if (tag !== undefined && !tag.startsWith('$$')) {
        value = tagged(tag, node[tag], node);
      } else {
        const out = keep<Record<string, unknown>>({});

        for (const key of keys) {
          const entry = read(node[key]);
          // A script's own object that had a tag's shape: its key, less the `$` it was written with.
          const name = tag === undefined ? key : key.slice(1);

          // Not by assignment: a key named `__proto__` stays a key.
          if (name === '__proto__')
            Object.defineProperty(out, name, {
              value: entry,
              writable: true,
              enumerable: true,
              configurable: true,
            });
          else out[name] = entry;
        }

        value = out;
      }
    }

    if (made.length > place) sizes[place] = count - before;

    return value;
  };

  try {
    return read(json);
  } catch (err) {
    // Whatever stopped it, bytes that aren't base64 and nesting too deep to follow among them.
    throw new TypeError(
      `A script's message can't be read: ${(err as Error).message}`,
    );
  }
}

/**
 * The server's end of a script worker running in a sandbox box. The first message, the start, opens a stream the
 * worker's messages arrive on; later ones are posted to the box in order. Nothing is run here: when the box can't be
 * reached, is too old, or drops the stream, the script fails with that as its error.
 */
export function boxScriptWorker({
  url,
  token,
  fetch: fetchFn,
  maxOldGenerationSizeMb,
}: {
  url: string;
  token: string;
  fetch: typeof globalThis.fetch;
  maxOldGenerationSizeMb?: number;
}): ScriptWorkerPort {
  const events = new EventEmitter();
  const stream = new AbortController();
  const headers = {
    'Content-Type': 'application/json',
    Authorization: `Bearer ${token}`,
  };

  let scriptId: string | undefined;
  let opened: Promise<void> | undefined;
  let over = false;
  /** Messages go to the box one at a time, in the order they were posted. */
  let sending = Promise.resolve();

  const end = (err?: Error) => {
    if (over) return;
    over = true;
    stream.abort();
    if (err) events.emit('error', err);
    events.emit('exit', err ? 1 : 0);
  };

  const lost = () =>
    new SandboxError(
      'The connection to the sandbox box was lost while the script ran; what it had started may not have finished.',
    );

  const open = async (body: string) => {
    const res = await fetchFn(`${url}${BOX_SCRIPT_OPEN_PATH}`, {
      method: 'POST',
      headers,
      body,
      signal: stream.signal,
    });

    if (res.status === 404) {
      await res.arrayBuffer().catch(() => {});

      throw new SandboxError(
        'The sandbox box is older than this server and cannot run scripts. Update the box to the same version; nothing was run.',
        404,
      );
    }

    if (!res.ok || !res.body)
      throw new SandboxError(
        (await res.text().catch(() => '')) ||
          `The sandbox box refused to start the script (${res.status}).`,
        res.status,
      );

    // The TypeScript lib set up here has no `Promise.withResolvers`.
    let resolveOpened!: () => void;
    let rejectOpened!: (err: Error) => void;
    const ready = new Promise<void>((resolve, reject) => {
      resolveOpened = resolve;
      rejectOpened = reject;
    });

    void readNdjsonStream<unknown>(
      res.body,
      frame => {
        if (over) return;

        // Waiting on a box that says what can't be read would leave the script hanging: it fails here instead.
        if (!isBoxScriptFrame(frame))
          throw new SandboxError(
            'The sandbox box sent something this server cannot read. Run both from the same version.',
          );

        if (frame.type === 'opened') {
          scriptId = frame.scriptId;
          resolveOpened();
        } else if (frame.type === 'message') {
          events.emit('message', scriptWireValue(frame.message));
        } else if (frame.type === 'exit') {
          end();
        } else if (frame.type === 'error') {
          const err = Object.assign(new Error(frame.error), {
            ...(frame.code && {code: frame.code}),
          });

          rejectOpened(err);
          end(err);
        }
      },
      MAX_FRAME_CHARS,
    ).then(
      () => {
        rejectOpened(lost());
        end(lost());
      },
      // A frame that isn't one, or that a listener couldn't take, ends the script too.
      (err: unknown) => {
        const failure = err instanceof Error ? err : lost();

        rejectOpened(failure);
        end(failure);
      },
    );

    await ready;
  };

  return {
    postMessage(message) {
      if (over) return;
      const msg = message as {type?: string; payload?: unknown};

      if (msg.type === 'start') {
        // Thrown to the caller if it can't be written, as a worker's `postMessage` would. Written on its own, as the
        // box reads it: the places its objects are given count from the start of what is read.
        const start = scriptWireJson(msg.payload);
        const heap =
          maxOldGenerationSizeMb === undefined
            ? ''
            : `,"maxOldGenerationSizeMb":${JSON.stringify(maxOldGenerationSizeMb)}`;

        opened = open(
          `{"protocol":${BOX_SCRIPT_PROTOCOL},"start":${start}${heap}}`,
        );

        opened.catch((err: unknown) => end(err as Error));

        return;
      }

      const body = scriptWireJson(message);

      sending = sending.then(async () => {
        if (over || !opened) return;

        try {
          await opened;
          if (over) return;
          const res = await fetchFn(`${url}${BOX_SCRIPT_SEND_PATH}`, {
            method: 'POST',
            headers,
            body: `{"scriptId":${JSON.stringify(scriptId)},"message":${body}}`,
            // Ended, the script has no use for the answer: a message still on its way is given up with the stream.
            signal: stream.signal,
          }).catch((err: unknown) => {
            // The script is under way, so a box that can't be reached now was lost with it, as when its stream breaks
            // first. A refused token stays what it is.
            throw err instanceof SandboxError && err.unauthorized
              ? err
              : lost();
          });

          // Read to its end, which frees the connection for the next message. The status already says how it went.
          await res.arrayBuffer().catch(() => {});

          if (!res.ok)
            throw new SandboxError(
              'The sandbox box no longer has this script; it may have restarted.',
              res.status,
            );
        } catch (err) {
          end(err as Error);
        }
      });
    },
    on(event: string, listener: (arg: never) => void) {
      events.on(event, listener as (arg: unknown) => void);
    },
    async terminate() {
      // The box ends the worker when its stream closes.
      over = true;
      stream.abort();
    },
    ref() {},
    unref() {},
  };
}
