import {serialize as v8Serialize} from 'node:v8';
import {Worker} from 'node:worker_threads';

import type {
  ScriptWorkerExitReason,
  ScriptWorkerMetrics,
  ScriptWorkerPort,
} from '@n8n-werk/protocol';

import type {PausableTimeout, PausableTimeoutSnapshot} from './vm-helpers.ts';

interface SerializedError {
  name: string;
  message: string;
  stack?: string;
  code?: string | number;
}

interface WorkerHeapSnapshot {
  heapUsedMb: number;
  heapTotalMb: number;
}

type WorkerToHostMessage =
  | {type: 'started'}
  | {type: 'state-sync-ack'; version: number}
  | {
      type: 'rpc';
      id: number;
      target: 'fs' | 'sh' | 'bg' | 'history' | 'call';
      method?: string;
      args: unknown[];
    }
  | {type: 'log'; line: string}
  | {
      type: 'done';
      result: unknown;
      state: Record<string, unknown>;
      deletedKeys: string[];
      baselineVersion: number;
      heap?: WorkerHeapSnapshot;
    }
  | {
      type: 'error';
      error: SerializedError;
      state?: Record<string, unknown>;
      deletedKeys?: string[];
      baselineVersion?: number;
      heap?: WorkerHeapSnapshot;
      uncaughtAsync?: boolean;
    };

interface WorkerStartPayload {
  code: string;
  timeoutMs: number;
  cwd: string;
  initialState: Record<string, unknown>;
  hasHistory: boolean;
  namespaces: string[];
  clockSab: SharedArrayBuffer | null;
  clockEpoch: number;
  deadlineMarginMs: number;
  maxMessageBytes: number;
  /** For a worker in another process, which can't share `clockSab`: the script's time left, to keep a clock by there. */
  clock?: ScriptClock;
}

/**
 * A script's time left as it's told to a worker in another process, whose clock may not agree with this one's: how
 * long the timeout has been running, not when it started.
 */
export interface ScriptClock {
  /** Null for no limit. */
  remaining: number | null;
  elapsedMs: number;
  status: PausableTimeoutSnapshot['status'];
}

/** What starts a script in a worker of another process: the start payload, less what only one process can hold. */
export type RemoteScriptStart = Omit<
  WorkerStartPayload,
  'clockSab' | 'clockEpoch'
>;

type HostToWorkerMessage =
  | {type: 'start'; payload: WorkerStartPayload}
  | {type: 'clock'; clock: ScriptClock}
  | {type: 'state-sync'; version: number; state: Record<string, unknown>}
  | {type: 'rpc-ok'; id: number; value: unknown}
  | {type: 'rpc-err'; id: number; error: SerializedError};

interface WorkerScriptHandlers {
  fs: Record<string, (...args: never[]) => Promise<unknown>>;
  sh: (...args: never[]) => Promise<unknown>;
  bg: Record<string, (...args: never[]) => Promise<unknown>>;
  history?: Record<string, (...args: never[]) => Promise<unknown>>;
  call: (
    namespace: string,
    tool: string,
    args?: Record<string, unknown>,
  ) => Promise<unknown>;
}

/**
 * V8 heap ceilings per script worker.
 * These are caps, not pre-allocated memory: normal scripts stay at ~15 MB RSS,
 * heavy legitimate workloads (large JSON/log/MCP pages in state) have generous headroom,
 * and runaway allocations terminate only the worker instead of OOM-killing the host.
 */
const DEFAULT_MAX_OLD_GENERATION_MB = 512;
const DEFAULT_MAX_YOUNG_GENERATION_MB = 64;
const DEFAULT_MAX_MESSAGE_BYTES =
  Math.max(8, Math.floor(DEFAULT_MAX_OLD_GENERATION_MB * 0.25)) * 1024 * 1024;

const BUFFER_TAG = '__n8nWerkBufferV1';

interface RunInIsolatedWorkerOptions {
  code: string;
  timeoutMs: number;
  cwd: string;
  state: Record<string, unknown>;
  namespaces: readonly string[];
  handlers: WorkerScriptHandlers;
  onLog: (line: string) => void;
  signal: AbortSignal;
  timeoutControl?: PausableTimeout;
  /** Unref the worker so background scripts do not keep the host process alive on shutdown. */
  unref?: boolean;
  /** Override V8 old-generation heap cap in MB (defaults to 512 MB). */
  maxOldGenerationSizeMb?: number;
  /** Reserve subtracted from `remainingMs()` so callers match `sh()`'s deadline margin. */
  deadlineMarginMs?: number;
  /** Returns true when `signal` aborted specifically because `timeout_ms` elapsed. */
  isTimedOut?: () => boolean;
  /** Receives worker heap, startup latency, warm-spare hit, and exit reason once settled. */
  onMetrics?: (metrics: ScriptWorkerMetrics) => void;
  /**
   * Starts the script's worker somewhere other than this process (see `Sandbox.scriptWorker`). When given, no worker
   * is started here, whatever goes wrong there.
   */
  spawnWorker?: (opts: {maxOldGenerationSizeMb?: number}) => ScriptWorkerPort;
}

/**
 * Pure-JS worker bootstrap executed via `new Worker(code, { eval: true, execArgv: [] })`.
 * Runs the user script inside a `node:vm` context on its own V8 isolate and OS thread so
 * uncaught timer exceptions or post-`await` infinite loops can never crash or freeze the host.
 */
const IDLE_SPARE_TTL_MS = 60_000;

let spareWorker: Worker | undefined;
let spareIdleTimer: ReturnType<typeof setTimeout> | undefined;

const WORKER_BOOTSTRAP = `'use strict';
const { parentPort } = require('node:worker_threads');
const { Script, createContext } = require('node:vm');
const { stripTypeScriptTypes } = require('node:module');
const v8 = require('node:v8');

const BUFFER_TAG = '__n8nWerkBufferV1';
const MAX_LOG_LINES = 200;
const MAX_LOG_LINE_CHARS = 16_384;
const MAX_TOTAL_LOG_BYTES = 256 * 1024;
const MAX_ERROR_FIELD_CHARS = 8_192;

let started = false;
let settled = false;
let VmErrorCtor = Error;
let VmObjectProto = null;
let baselineState = Object.create(null);
let appliedSyncVersion = 0;
let rawState = Object.create(null);
let stateProxy = null;
let logCount = 0;
let logBytes = 0;
let maxMessageBytes = 128 * 1024 * 1024;
let inFlightRpcBytes = 0;

function usedBudgetBytes() {
  return logBytes + inFlightRpcBytes;
}

function safeToString(val) {
  try {
    return String(val);
  } catch {
    return '[Unprintable value]';
  }
}

function isPlainObject(val) {
  if (!val || typeof val !== 'object') return false;
  const proto = Object.getPrototypeOf(val);
  return proto === null || proto === Object.prototype || (VmObjectProto !== null && proto === VmObjectProto);
}

/** Accounts for both V8 serialized bytes and full ArrayBuffer backing stores copied by postMessage. */
function measureMessageBytes(value) {
  const serializedBytes = v8.serialize(value).byteLength;
  const seenObjs = new WeakSet();
  const seenBuffers = new Set();
  let extraBackingBytes = 0;
  const stack = [value];
  while (stack.length > 0) {
    const cur = stack.pop();
    if (!cur || typeof cur !== 'object') continue;
    if (seenObjs.has(cur)) continue;
    seenObjs.add(cur);
    if (ArrayBuffer.isView(cur)) {
      if (!seenBuffers.has(cur.buffer)) {
        seenBuffers.add(cur.buffer);
        extraBackingBytes += Math.max(0, cur.buffer.byteLength - cur.byteLength);
      }
      continue;
    }
    if (cur instanceof ArrayBuffer || (typeof SharedArrayBuffer !== 'undefined' && cur instanceof SharedArrayBuffer)) {
      seenBuffers.add(cur);
      continue;
    }
    if (Array.isArray(cur)) {
      for (let i = 0; i < cur.length; i++) stack.push(cur[i]);
    } else if (cur instanceof Map) {
      for (const [k, v] of cur) { stack.push(k); stack.push(v); }
    } else if (cur instanceof Set) {
      for (const v of cur) stack.push(v);
    } else if (isPlainObject(cur)) {
      for (const key of Object.keys(cur)) stack.push(cur[key]);
    }
  }
  return serializedBytes + extraBackingBytes;
}

function encodeBuffers(value, seen) {
  if (value === null || value === undefined || typeof value !== 'object') return value;
  if (!seen) seen = new WeakMap();
  if (seen.has(value)) return seen.get(value);
  if (Buffer.isBuffer(value)) {
    const tagged = {
      [BUFFER_TAG]: true,
      data: new Uint8Array(value.buffer, value.byteOffset, value.byteLength),
    };
    seen.set(value, tagged);
    return tagged;
  }
  if (Array.isArray(value)) {
    const out = [];
    seen.set(value, out);
    for (let i = 0; i < value.length; i++) {
      out.push(encodeBuffers(value[i], seen));
    }
    return out;
  }
  if (isPlainObject(value)) {
    const out = Object.getPrototypeOf(value) === null ? Object.create(null) : {};
    seen.set(value, out);
    for (const key of Object.keys(value)) {
      out[key] = encodeBuffers(value[key], seen);
    }
    return out;
  }
  return value;
}

function decodeBuffers(value, seen) {
  if (value === null || value === undefined || typeof value !== 'object') return value;
  if (!seen) seen = new WeakMap();
  if (seen.has(value)) return seen.get(value);
  if (value[BUFFER_TAG] === true && value.data instanceof Uint8Array) {
    const buf = Buffer.from(value.data.buffer, value.data.byteOffset, value.data.byteLength);
    seen.set(value, buf);
    return buf;
  }
  if (Array.isArray(value)) {
    const out = [];
    seen.set(value, out);
    for (let i = 0; i < value.length; i++) {
      out.push(decodeBuffers(value[i], seen));
    }
    return out;
  }
  if (isPlainObject(value)) {
    const out = Object.getPrototypeOf(value) === null ? Object.create(null) : {};
    seen.set(value, out);
    for (const key of Object.keys(value)) {
      out[key] = decodeBuffers(value[key], seen);
    }
    return out;
  }
  return value;
}

function valuesEqual(a, b, seen) {
  if (Object.is(a, b)) {
    if (a && typeof a === 'object' && seen) {
      if (seen.aToB.has(a) || seen.bToA.has(b)) {
        return seen.aToB.get(a) === b && seen.bToA.get(b) === a;
      }
      seen.aToB.set(a, b);
      seen.bToA.set(b, a);
    }
    return true;
  }
  if (!a || !b || typeof a !== 'object' || typeof b !== 'object') return false;
  if (!seen) seen = { aToB: new WeakMap(), bToA: new WeakMap() };
  if (seen.aToB.has(a) || seen.bToA.has(b)) {
    return seen.aToB.get(a) === b && seen.bToA.get(b) === a;
  }
  seen.aToB.set(a, b);
  seen.bToA.set(b, a);
  if (Buffer.isBuffer(a) || Buffer.isBuffer(b)) {
    if (!Buffer.isBuffer(a) || !Buffer.isBuffer(b)) return false;
    return a.equals(b);
  }
  if (ArrayBuffer.isView(a) || ArrayBuffer.isView(b)) {
    if (!ArrayBuffer.isView(a) || !ArrayBuffer.isView(b)) return false;
    if (a.constructor !== b.constructor || a.byteLength !== b.byteLength) return false;
    return Buffer.from(a.buffer, a.byteOffset, a.byteLength).equals(
      Buffer.from(b.buffer, b.byteOffset, b.byteLength),
    );
  }
  if (a instanceof Date || b instanceof Date) {
    return a instanceof Date && b instanceof Date && Object.is(a.getTime(), b.getTime());
  }
  if (a instanceof RegExp || b instanceof RegExp) {
    return a instanceof RegExp && b instanceof RegExp && a.source === b.source && a.flags === b.flags;
  }
  if (Array.isArray(a) || Array.isArray(b)) {
    if (!Array.isArray(a) || !Array.isArray(b) || a.length !== b.length) return false;
    for (let i = 0; i < a.length; i++) {
      if (!valuesEqual(a[i], b[i], seen)) return false;
    }
    return true;
  }
  if (isPlainObject(a) && isPlainObject(b)) {
    const ka = Object.keys(a);
    const kb = Object.keys(b);
    if (ka.length !== kb.length) return false;
    for (let i = 0; i < ka.length; i++) {
      const k = ka[i];
      if (!(k in b) || !valuesEqual(a[k], b[k], seen)) return false;
    }
    return true;
  }
  try {
    return v8.serialize(encodeBuffers(a)).equals(v8.serialize(encodeBuffers(b)));
  } catch {
    return false;
  }
}

function unwrapStateProxy(value, seen) {
  if (value === stateProxy) return rawState;
  if (value === null || value === undefined || typeof value !== 'object') return value;
  if (!seen) seen = new WeakMap();
  if (seen.has(value)) return seen.get(value);
  if (Array.isArray(value)) {
    const out = [];
    seen.set(value, out);
    for (let i = 0; i < value.length; i++) {
      out.push(unwrapStateProxy(value[i], seen));
    }
    return out;
  }
  if (isPlainObject(value)) {
    const out = {};
    seen.set(value, out);
    for (const key of Object.keys(value)) {
      out[key] = unwrapStateProxy(value[key], seen);
    }
    return out;
  }
  return value;
}

function clipText(str, max) {
  if (typeof str !== 'string' || str.length <= max) return str;
  return str.slice(0, max) + '…';
}

function serializeError(err) {
  if (err && typeof err === 'object') {
    let name = 'Error';
    let message;
    let stack;
    let code;
    try { if (typeof err.name === 'string' && err.name) name = clipText(err.name, 256); } catch {}
    try { message = clipText(typeof err.message === 'string' ? err.message : safeToString(err), MAX_ERROR_FIELD_CHARS); } catch { message = '[Unprintable error]'; }
    try { if (typeof err.stack === 'string') stack = clipText(err.stack, MAX_ERROR_FIELD_CHARS); } catch {}
    try { if (typeof err.code === 'string' || typeof err.code === 'number') code = typeof err.code === 'string' ? clipText(err.code, 256) : err.code; } catch {}
    return { name, message, stack, code };
  }
  return { name: 'Error', message: clipText(safeToString(err), MAX_ERROR_FIELD_CHARS) };
}

function deserializeError(info) {
  const message = info && typeof info.message === 'string' ? info.message : safeToString(info);
  const err = new VmErrorCtor(message);
  if (info && typeof info.name === 'string' && info.name) err.name = info.name;
  if (info && (typeof info.code === 'string' || typeof info.code === 'number')) err.code = info.code;
  if (info && typeof info.stack === 'string') err.stack = info.stack;
  return err;
}

function cloneRecordOnce(record) {
  const encoded = encodeBuffers(record);
  try {
    return structuredClone(encoded);
  } catch {
    // Fallback: filter out only non-cloneable keys, then clone the remaining object ONCE to preserve shared references.
    const filtered = {};
    for (const key of Object.keys(encoded)) {
      try {
        structuredClone(encoded[key]);
        filtered[key] = encoded[key];
      } catch {
        // Skip non-cloneable entries (e.g. functions, promises, symbols).
      }
    }
    return structuredClone(filtered);
  }
}

function snapshotState(stateObj) {
  const selected = {};
  for (const key of Object.keys(stateObj)) {
    const val = stateObj[key];
    if (key in baselineState && valuesEqual(baselineState[key], val)) continue;
    selected[key] = val;
  }
  const cloned = cloneRecordOnce(selected);
  const deletedKeys = [];
  for (const key of Object.keys(baselineState)) {
    if (!(key in stateObj)) deletedKeys.push(key);
  }
  return { state: cloned, deletedKeys };
}

function sanitizeForClone(value, seen) {
  if (value === stateProxy) value = rawState;
  if (value === null || value === undefined) return value;
  const t = typeof value;
  if (t === 'boolean' || t === 'number' || t === 'string' || t === 'bigint') return value;
  if (t === 'function' || t === 'symbol') return undefined;
  try {
    return structuredClone(value);
  } catch {
    // Fall through to recursive sanitization.
  }
  if (!seen) seen = new WeakSet();
  if (seen.has(value)) return '[Circular]';
  seen.add(value);
  if (Array.isArray(value)) {
    return value.map(item => sanitizeForClone(item, seen));
  }
  const out = {};
  for (const key of Object.keys(value)) {
    const v = sanitizeForClone(value[key], seen);
    if (v !== undefined) out[key] = v;
  }
  return out;
}

function createStateProxy(targetObj) {
  return new Proxy(targetObj, {});
}

/** Cycle-safe 3-way merge of external (background) changes into local worker state, preserving local edits. */
function mergeIncomingObject(localObj, baseObj, incomingObj, visited) {
  if (!visited) visited = new WeakMap();
  let byBase = visited.get(localObj);
  if (!byBase) { byBase = new WeakMap(); visited.set(localObj, byBase); }
  let byIn = byBase.get(baseObj);
  if (!byIn) { byIn = new WeakSet(); byBase.set(baseObj, byIn); }
  if (byIn.has(incomingObj)) return;
  byIn.add(incomingObj);

  for (const key of Object.keys(baseObj)) {
    if (!(key in incomingObj)) {
      if (key in localObj && valuesEqual(baseObj[key], localObj[key])) {
        delete localObj[key];
      }
    }
  }
  for (const key of Object.keys(incomingObj)) {
    if (!(key in baseObj)) {
      if (!(key in localObj)) {
        localObj[key] = incomingObj[key];
      }
    } else if (!valuesEqual(baseObj[key], incomingObj[key])) {
      if (isPlainObject(localObj[key]) && isPlainObject(baseObj[key]) && isPlainObject(incomingObj[key])) {
        mergeIncomingObject(localObj[key], baseObj[key], incomingObj[key], visited);
      } else if (key in localObj && valuesEqual(baseObj[key], localObj[key])) {
        localObj[key] = incomingObj[key];
      }
    }
  }
}

function mergeExternalStateSync(encodedSync, version) {
  const incoming = Object.assign(Object.create(null), decodeBuffers(encodedSync || {}));
  mergeIncomingObject(rawState, baselineState, incoming);
  baselineState = Object.assign(Object.create(null), decodeBuffers(structuredClone(encodedSync || {})));
  if (typeof version === 'number') {
    appliedSyncVersion = version;
    try {
      parentPort.postMessage({ type: 'state-sync-ack', version });
    } catch {}
  }
}

function readHeapSnapshot() {
  try {
    const stats = v8.getHeapStatistics();
    return {
      heapUsedMb: Math.round((stats.used_heap_size / (1024 * 1024)) * 10) / 10,
      heapTotalMb: Math.round((stats.total_heap_size / (1024 * 1024)) * 10) / 10,
    };
  } catch {
    return undefined;
  }
}

function checkMessageBudget(msg, label) {
  const bytes = measureMessageBytes(msg);
  if (usedBudgetBytes() + bytes > maxMessageBytes) {
    throw new RangeError(
      label + ' (' + Math.round(bytes / (1024 * 1024)) + ' MB) exceeds script worker memory limit',
    );
  }
  return bytes;
}

function sendDone(result) {
  if (settled) return;
  settled = true;
  try {
    const snap = snapshotState(rawState);
    const heap = readHeapSnapshot();
    const unwrappedResult = result === stateProxy ? rawState : result;
    // Clone once into getter-free plain values before measuring so stateful getters cannot bypass the budget.
    let frozenResult;
    try {
      frozenResult = structuredClone(unwrappedResult);
    } catch {
      frozenResult = sanitizeForClone(unwrappedResult);
    }
    const payload = {
      type: 'done',
      result: frozenResult,
      state: snap.state,
      deletedKeys: snap.deletedKeys,
      baselineVersion: appliedSyncVersion,
      heap,
    };
    checkMessageBudget(payload, 'Script result/state');
    parentPort.postMessage(payload);
    parentPort.close();
  } catch (err) {
    settled = false;
    sendError(err, false);
  }
}

function sendError(err, uncaughtAsync) {
  if (settled) return;
  settled = true;
  const heap = readHeapSnapshot();
  const serializedErr = serializeError(err);
  let snap;
  try {
    snap = snapshotState(rawState);
  } catch {
    snap = undefined;
  }
  let payload = {
    type: 'error',
    error: serializedErr,
    state: snap ? snap.state : undefined,
    deletedKeys: snap ? snap.deletedKeys : undefined,
    baselineVersion: appliedSyncVersion,
    heap,
    uncaughtAsync: Boolean(uncaughtAsync),
  };
  try {
    if (usedBudgetBytes() + measureMessageBytes(payload) > maxMessageBytes) {
      payload = {
        type: 'error',
        error: serializedErr,
        heap,
        uncaughtAsync: Boolean(uncaughtAsync),
      };
    }
    parentPort.postMessage(payload);
  } catch {
    parentPort.postMessage({
      type: 'error',
      error: { name: 'Error', message: clipText(safeToString(err), MAX_ERROR_FIELD_CHARS) },
      uncaughtAsync: Boolean(uncaughtAsync),
    });
  }
  parentPort.close();
}

process.on('uncaughtException', err => sendError(err, true));
process.on('unhandledRejection', err => sendError(err, true));

let nextRpcId = 1;
const pending = new Map();

function rpc(target, method, args) {
  return new Promise((resolve, reject) => {
    const id = nextRpcId++;
    // Clone once into getter-free values before measuring so stateful getters cannot bypass the budget.
    let frozenArgs;
    let bytes;
    try {
      frozenArgs = structuredClone(args);
      bytes = measureMessageBytes(frozenArgs);
    } catch {
      try {
        frozenArgs = structuredClone(unwrapStateProxy(args));
        bytes = measureMessageBytes(frozenArgs);
      } catch (err) {
        reject(deserializeError(serializeError(err)));
        return;
      }
    }
    if (usedBudgetBytes() + bytes > maxMessageBytes) {
      reject(
        deserializeError({
          name: 'RangeError',
          message: 'Tool call arguments exceed script worker message limit',
        }),
      );
      return;
    }
    inFlightRpcBytes += bytes;
    pending.set(id, { resolve, reject, bytes });
    try {
      parentPort.postMessage({ type: 'rpc', id, target, method, args: frozenArgs });
    } catch (err) {
      inFlightRpcBytes = Math.max(0, inFlightRpcBytes - bytes);
      pending.delete(id);
      reject(deserializeError(serializeError(err)));
    }
  });
}

function makeRpcApi(target, methods) {
  const api = Object.create(null);
  for (const m of methods) {
    api[m] = (...args) => rpc(target, m, args);
  }
  return Object.freeze(api);
}

function logFn(...args) {
  if (logCount >= MAX_LOG_LINES || logBytes >= MAX_TOTAL_LOG_BYTES || usedBudgetBytes() >= maxMessageBytes) return;
  let line = args
    .map(a => {
      if (typeof a === 'string') return a;
      try {
        return JSON.stringify(a);
      } catch {
        return safeToString(a);
      }
    })
    .join(' ');
  if (line.length > MAX_LOG_LINE_CHARS) {
    line = line.slice(0, MAX_LOG_LINE_CHARS) + '…';
  }
  const lineBytes = Buffer.byteLength(line, 'utf8');
  const allowedBytes = Math.min(MAX_TOTAL_LOG_BYTES - logBytes, maxMessageBytes - usedBudgetBytes());
  if (allowedBytes <= 0) return;
  if (lineBytes > allowedBytes) {
    line = line.slice(0, allowedBytes) + '…';
    logBytes += allowedBytes;
  } else {
    logBytes += lineBytes;
  }
  logCount++;
  parentPort.postMessage({ type: 'log', line });
}

const fsApi = makeRpcApi('fs', [
  'list',
  'read',
  'readRanges',
  'readImage',
  'search',
  'edit',
  'multiEdit',
  'batchEdit',
  'write',
]);

const bgApi = makeRpcApi('bg', ['list', 'status', 'wait', 'stop']);
const historyApiBase = makeRpcApi('history', ['list', 'search', 'read']);
const callFn = (namespace, tool, args) => rpc('call', undefined, [namespace, tool, args]);
const shFn = (...args) => rpc('sh', undefined, args);

function compileScript(wrapped) {
  try {
    return new Script(wrapped, { filename: 'run_script.js' });
  } catch (err) {
    if (!(err instanceof SyntaxError)) throw err;
    try {
      const stripped = stripTypeScriptTypes(wrapped, { mode: 'strip' });
      return new Script(stripped, { filename: 'run_script.js' });
    } catch {
      throw err;
    }
  }
}

function runScript(payload) {
  if (typeof payload.maxMessageBytes === 'number' && payload.maxMessageBytes > 0) {
    maxMessageBytes = payload.maxMessageBytes;
  }
  const encodedInitial = payload.initialState || {};
  rawState = Object.assign(Object.create(null), decodeBuffers(encodedInitial));
  baselineState = Object.assign(Object.create(null), decodeBuffers(structuredClone(encodedInitial)));
  stateProxy = createStateProxy(rawState);

  const clockView = payload.clockSab ? new Int32Array(payload.clockSab) : null;
  const clockEpoch = payload.clockEpoch;
  const deadlineMarginMs = payload.deadlineMarginMs || 0;

  function remainingMs() {
    if (!clockView) return Infinity;
    let seq1, rem, baseOff, status, seq2;
    do {
      seq1 = Atomics.load(clockView, 0);
      if ((seq1 & 1) !== 0) {
        seq2 = -1;
        continue;
      }
      rem = Atomics.load(clockView, 1);
      baseOff = Atomics.load(clockView, 2);
      status = Atomics.load(clockView, 3);
      seq2 = Atomics.load(clockView, 0);
    } while (seq1 !== seq2);
    if (rem < 0) return Infinity;
    if (status === 2) return 0;
    if (status === 1) return Math.max(0, Math.floor(rem - deadlineMarginMs));
    const elapsed = (Date.now() - clockEpoch) - baseOff;
    return Math.max(0, Math.floor(rem - elapsed - deadlineMarginMs));
  }

  const globals = Object.assign(Object.create(null), {
    call: callFn,
    fs: fsApi,
    sh: shFn,
    bg: bgApi,
    ...(payload.hasHistory ? { history: historyApiBase } : {}),
    state: stateProxy,
    cwd: payload.cwd,
    log: logFn,
    remainingMs,
    setTimeout,
    clearTimeout,
    Buffer,
    atob,
    btoa,
    TextEncoder,
    TextDecoder,
    URL,
    URLSearchParams,
    structuredClone,
    console: Object.freeze(
      Object.assign(Object.create(null), {
        log: logFn,
        warn: logFn,
        error: logFn,
      }),
    ),
  });

  for (const name of payload.namespaces || []) {
    if (/^[a-zA-Z_$][a-zA-Z0-9_$]*$/.test(name) && !(name in globals)) {
      globals[name] = new Proxy(Object.create(null), {
        get(_target, prop) {
          if (typeof prop !== 'string') return undefined;
          return args => callFn(name, prop, args ?? {});
        },
      });
    }
  }

  try {
    parentPort.postMessage({ type: 'started' });
    const vmContext = createContext(globals);
    VmErrorCtor = new Script('Error').runInContext(vmContext);
    VmObjectProto = new Script('Object.prototype').runInContext(vmContext);
    const wrapped = '(async () => {\\n' + payload.code + '\\n})()';
    const script = compileScript(wrapped);
    const promise = script.runInContext(vmContext, {
      timeout: Math.min(payload.timeoutMs, 5_000),
    });
    Promise.resolve(promise).then(sendDone, err => sendError(err, false));
  } catch (err) {
    sendError(err, false);
  }
}

parentPort.on('message', msg => {
  if (!msg || typeof msg !== 'object') return;
  if (msg.type === 'start') {
    if (started) return;
    started = true;
    runScript(msg.payload);
    return;
  }
  if (msg.type === 'state-sync') {
    mergeExternalStateSync(msg.state, msg.version);
    return;
  }
  const entry = pending.get(msg.id);
  if (!entry) return;
  pending.delete(msg.id);
  inFlightRpcBytes = Math.max(0, inFlightRpcBytes - entry.bytes);
  if (msg.type === 'rpc-ok') {
    entry.resolve(msg.value);
  } else {
    entry.reject(deserializeError(msg.error));
  }
});
`;

function safeHostString(value: unknown): string {
  try {
    return String(value);
  } catch {
    return '[Unprintable value]';
  }
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  if (!value || typeof value !== 'object') return false;
  const proto = Object.getPrototypeOf(value) as unknown;

  return proto === null || proto === Object.prototype;
}

/** Accounts for both V8 serialized bytes and full ArrayBuffer backing stores copied by postMessage. */
function measureHostMessageBytes(value: unknown): number {
  const serializedBytes = v8Serialize(value).byteLength;
  const seenObjs = new WeakSet<object>();
  const seenBuffers = new Set<ArrayBufferLike>();
  let extraBackingBytes = 0;
  const stack: unknown[] = [value];

  while (stack.length > 0) {
    const cur = stack.pop();
    if (!cur || typeof cur !== 'object') continue;
    if (seenObjs.has(cur)) continue;
    seenObjs.add(cur);

    if (ArrayBuffer.isView(cur)) {
      if (!seenBuffers.has(cur.buffer)) {
        seenBuffers.add(cur.buffer);
        extraBackingBytes += Math.max(
          0,
          cur.buffer.byteLength - cur.byteLength,
        );
      }

      continue;
    }

    if (
      cur instanceof ArrayBuffer ||
      (typeof SharedArrayBuffer !== 'undefined' &&
        cur instanceof SharedArrayBuffer)
    ) {
      seenBuffers.add(cur);
      continue;
    }

    if (Array.isArray(cur)) {
      for (const item of cur) stack.push(item);
    } else if (cur instanceof Map) {
      for (const [k, v] of cur) {
        stack.push(k);
        stack.push(v);
      }
    } else if (cur instanceof Set) {
      for (const v of cur) stack.push(v);
    } else if (isPlainRecord(cur)) {
      for (const key of Object.keys(cur)) stack.push(cur[key]);
    }
  }

  return serializedBytes + extraBackingBytes;
}

function encodeHostBuffers(
  value: unknown,
  seen = new WeakMap<object, unknown>(),
): unknown {
  if (value === null || value === undefined || typeof value !== 'object') {
    return value;
  }

  if (seen.has(value)) return seen.get(value);

  if (Buffer.isBuffer(value)) {
    const tagged = {
      [BUFFER_TAG]: true,
      data: new Uint8Array(value.buffer, value.byteOffset, value.byteLength),
    };

    seen.set(value, tagged);

    return tagged;
  }

  if (Array.isArray(value)) {
    const out: unknown[] = [];
    seen.set(value, out);

    for (const item of value) {
      out.push(encodeHostBuffers(item, seen));
    }

    return out;
  }

  if (isPlainRecord(value)) {
    const out: Record<string, unknown> =
      Object.getPrototypeOf(value) === null
        ? (Object.create(null) as Record<string, unknown>)
        : {};

    seen.set(value, out);

    for (const key of Object.keys(value)) {
      out[key] = encodeHostBuffers(value[key], seen);
    }

    return out;
  }

  return value;
}

function decodeHostBuffers(
  value: unknown,
  seen = new WeakMap<object, unknown>(),
): unknown {
  if (value === null || value === undefined || typeof value !== 'object') {
    return value;
  }

  if (seen.has(value)) return seen.get(value);

  const rec = value as Record<string, unknown>;

  if (rec[BUFFER_TAG] === true && rec.data instanceof Uint8Array) {
    const buf = Buffer.from(
      rec.data.buffer,
      rec.data.byteOffset,
      rec.data.byteLength,
    );

    seen.set(value, buf);

    return buf;
  }

  if (Array.isArray(value)) {
    const out: unknown[] = [];
    seen.set(value, out);

    for (const item of value) {
      out.push(decodeHostBuffers(item, seen));
    }

    return out;
  }

  if (isPlainRecord(value)) {
    const out: Record<string, unknown> =
      Object.getPrototypeOf(value) === null
        ? (Object.create(null) as Record<string, unknown>)
        : {};

    seen.set(value, out);

    for (const key of Object.keys(value)) {
      out[key] = decodeHostBuffers(value[key], seen);
    }

    return out;
  }

  return value;
}

/** Returns true if `state` can be serialized within the default script worker state budget. */
export function fitsScriptStateBudget(state: Record<string, unknown>): boolean {
  try {
    const encoded = encodeHostBuffers(state);

    return measureHostMessageBytes(encoded) <= DEFAULT_MAX_MESSAGE_BYTES;
  } catch {
    return false;
  }
}

function serializeHostError(err: unknown): SerializedError {
  if (err && typeof err === 'object') {
    const e = err as {
      name?: unknown;
      message?: unknown;
      stack?: unknown;
      code?: unknown;
    };

    let name = 'Error';
    let message = '[Unprintable error]';
    let stack: string | undefined;
    let code: string | number | undefined;

    try {
      if (typeof e.name === 'string' && e.name) name = e.name;
    } catch {
      // Ignore throwing getter.
    }

    try {
      message = typeof e.message === 'string' ? e.message : safeHostString(err);
    } catch {
      // Ignore throwing getter.
    }

    try {
      if (typeof e.stack === 'string') stack = e.stack;
    } catch {
      // Ignore throwing getter.
    }

    try {
      if (typeof e.code === 'string' || typeof e.code === 'number') {
        code = e.code;
      }
    } catch {
      // Ignore throwing getter.
    }

    return {
      name,
      message,
      ...(stack !== undefined ? {stack} : {}),
      ...(code !== undefined ? {code} : {}),
    };
  }

  return {name: 'Error', message: safeHostString(err)};
}

function reconstructError(info: SerializedError): Error {
  const err = new Error(info.message);
  if (info.name) err.name = info.name;
  if (info.stack) err.stack = info.stack;

  if (info.code !== undefined) {
    (err as Error & {code?: string | number}).code = info.code;
  }

  return err;
}

/**
 * Clones `state` in a single `structuredClone` call (preserving shared object/TypedArray references
 * and tagging `Buffer`s) and enforces `maxBytes` explicitly instead of silently hiding keys.
 */
function cloneInitialState(
  state: Record<string, unknown>,
  maxBytes: number,
): Record<string, unknown> {
  const encoded = encodeHostBuffers(state) as Record<string, unknown>;
  let cloned: Record<string, unknown>;

  try {
    cloned = structuredClone(encoded);
  } catch {
    const filtered: Record<string, unknown> = {};

    for (const key of Object.keys(encoded)) {
      try {
        structuredClone(encoded[key]);
        filtered[key] = encoded[key];
      } catch {
        // Skip non-cloneable entries.
      }
    }

    cloned = structuredClone(filtered);
  }

  const bytes = measureHostMessageBytes(cloned);

  if (bytes > maxBytes) {
    throw new RangeError(
      `Session state (${Math.round(bytes / (1024 * 1024))} MB) exceeds script worker memory limit; delete large keys in state`,
    );
  }

  return cloned;
}

function hostValuesEqual(a: unknown, b: unknown): boolean {
  if (Object.is(a, b)) return true;

  try {
    return v8Serialize(encodeHostBuffers(a)).equals(
      v8Serialize(encodeHostBuffers(b)),
    );
  } catch {
    return false;
  }
}

/**
 * Cycle-safe three-way recursive merge for plain objects so concurrent scripts editing
 * different nested keys never erase each other.
 */
function mergePlainObjectDiff(
  target: Record<string, unknown>,
  baseline: Record<string, unknown>,
  next: Record<string, unknown>,
  visited = new WeakMap<object, WeakMap<object, WeakSet<object>>>(),
): void {
  let byBase = visited.get(target);

  if (!byBase) {
    byBase = new WeakMap();
    visited.set(target, byBase);
  }

  let byNext = byBase.get(baseline);

  if (!byNext) {
    byNext = new WeakSet();
    byBase.set(baseline, byNext);
  }

  if (byNext.has(next)) return;
  byNext.add(next);

  for (const key of Object.keys(baseline)) {
    if (!(key in next)) {
      delete target[key];
    }
  }

  for (const key of Object.keys(next)) {
    if (!(key in baseline)) {
      target[key] = next[key];
    } else if (!hostValuesEqual(baseline[key], next[key])) {
      const targetVal = target[key];
      const baseVal = baseline[key];
      const nextVal = next[key];

      if (
        isPlainRecord(targetVal) &&
        isPlainRecord(baseVal) &&
        isPlainRecord(nextVal)
      ) {
        mergePlainObjectDiff(targetVal, baseVal, nextVal, visited);
      } else {
        target[key] = nextVal;
      }
    }
  }
}

/**
 * Applies the worker's changed/added/deleted state keys onto a temporary copy first,
 * validates total byte size, and only then commits onto `sessionState` in place.
 */
function applyStateSnapshot(
  target: Record<string, unknown>,
  encodedSnapshot: Record<string, unknown>,
  deletedKeys: readonly string[] = [],
  baseline: Record<string, unknown> = {},
  maxBytes?: number,
): void {
  const snapshot = decodeHostBuffers(encodedSnapshot) as Record<
    string,
    unknown
  >;

  const candidate = decodeHostBuffers(
    structuredClone(encodeHostBuffers(target)),
  ) as Record<string, unknown>;

  for (const key of deletedKeys) {
    delete candidate[key];
  }

  for (const key of Object.keys(snapshot)) {
    const candidateVal = candidate[key];
    const baseVal = baseline[key];
    const nextVal = snapshot[key];

    if (key in baseline && hostValuesEqual(baseVal, nextVal)) {
      continue;
    }

    if (
      key in baseline &&
      isPlainRecord(candidateVal) &&
      isPlainRecord(baseVal) &&
      isPlainRecord(nextVal)
    ) {
      mergePlainObjectDiff(candidateVal, baseVal, nextVal);
    } else {
      candidate[key] = nextVal;
    }
  }

  if (maxBytes !== undefined) {
    const totalBytes = measureHostMessageBytes(encodeHostBuffers(candidate));

    if (totalBytes > maxBytes) {
      throw new RangeError(
        `Session state (${Math.round(totalBytes / (1024 * 1024))} MB) exceeds script worker memory limit; delete large keys in state`,
      );
    }
  }

  for (const key of Object.keys(target)) {
    if (!(key in candidate)) {
      delete target[key];
    }
  }

  for (const key of Object.keys(candidate)) {
    target[key] = candidate[key];
  }
}

function sanitizeHostValue(value: unknown, seen?: WeakSet<object>): unknown {
  if (value === null || value === undefined) return value;
  const t = typeof value;

  if (t === 'boolean' || t === 'number' || t === 'string' || t === 'bigint') {
    return value;
  }

  if (t === 'function' || t === 'symbol') return undefined;

  try {
    return structuredClone(value);
  } catch {
    // Fall through to recursive sanitization.
  }

  const visited = seen ?? new WeakSet<object>();
  const obj = value as object;
  if (visited.has(obj)) return '[Circular]';
  visited.add(obj);

  if (Array.isArray(value)) {
    return value.map(item => sanitizeHostValue(item, visited));
  }

  const out: Record<string, unknown> = {};

  for (const key of Object.keys(obj)) {
    const v = sanitizeHostValue((obj as Record<string, unknown>)[key], visited);
    if (v !== undefined) out[key] = v;
  }

  return out;
}

/** Why script workers may not start in this process, while anything holds a refusal. */
let inProcessRefusal: string | undefined;
let inProcessRefusals = 0;

/**
 * Stops script workers starting in this process until the returned function is called: for a host whose agents' code
 * may only run elsewhere (a server with a sandbox box). A script that would start one fails with `reason` instead. It
 * covers every `run_script`, a subagent's too, since they all start their worker here.
 */
export function forbidInProcessScriptWorkers(reason: string): () => void {
  inProcessRefusal = reason;
  inProcessRefusals++;

  // The idle spare is a worker of this process too.
  const spare = spareWorker;
  spareWorker = undefined;
  clearSpareTimer();
  void spare?.terminate();

  let released = false;

  return () => {
    if (released) return;
    released = true;
    if (--inProcessRefusals === 0) inProcessRefusal = undefined;
  };
}

function clearSpareTimer(): void {
  if (spareIdleTimer) {
    clearTimeout(spareIdleTimer);
    spareIdleTimer = undefined;
  }
}

/** Writes the script's time left where its worker reads it (`remainingMs()`), as one consistent update. */
function writeClockView(
  clockView: Int32Array,
  clockEpoch: number,
  snap: PausableTimeoutSnapshot,
): void {
  const seq = Atomics.load(clockView, 0);
  Atomics.store(clockView, 0, seq + 1);
  Atomics.store(
    clockView,
    1,
    Number.isFinite(snap.remaining)
      ? Math.max(0, Math.min(0x7fffffff, Math.floor(snap.remaining)))
      : -1,
  );

  Atomics.store(
    clockView,
    2,
    Math.max(
      -0x7fffffff,
      Math.min(0x7fffffff, Math.floor(snap.startedAt - clockEpoch)),
    ),
  );

  const statusCode =
    snap.status === 'stopped' ? 2 : Number(snap.status === 'paused');

  Atomics.store(clockView, 3, statusCode);

  Atomics.store(clockView, 0, seq + 2);
}

/**
 * Starts a script in a worker of this process for a host in another one, as a sandbox box does for its server. The
 * caller passes the worker's messages on to that host, and the host's to the worker, except `clock`, which goes to
 * `setClock`. Nothing here reads the host's settings or secrets: a script's file, shell, history and tool calls are
 * messages the host answers.
 */
export function startScriptWorker(
  start: RemoteScriptStart,
  maxOldGenerationSizeMb?: number,
): {worker: Worker; setClock: (clock: ScriptClock) => void} {
  const worker = spawnVirginWorker(maxOldGenerationSizeMb);
  const clockEpoch = Date.now();
  const clockSab = start.clock ? new SharedArrayBuffer(16) : null;
  const clockView = clockSab ? new Int32Array(clockSab) : null;

  const setClock = (clock: ScriptClock) => {
    if (!clockView) return;
    writeClockView(clockView, clockEpoch, {
      remaining: clock.remaining ?? Infinity,
      startedAt: Date.now() - clock.elapsedMs,
      status: clock.status,
    });
  };

  if (start.clock) setClock(start.clock);
  const {clock: _clock, ...payload} = start;

  worker.postMessage({
    type: 'start',
    payload: {...payload, clockSab, clockEpoch},
  } satisfies HostToWorkerMessage);

  return {worker, setClock};
}

function spawnVirginWorker(
  maxOldGenerationSizeMb = DEFAULT_MAX_OLD_GENERATION_MB,
): Worker {
  if (inProcessRefusal !== undefined) throw new Error(inProcessRefusal);

  return new Worker(WORKER_BOOTSTRAP, {
    eval: true,
    execArgv: [],
    resourceLimits: {
      maxOldGenerationSizeMb,
      maxYoungGenerationSizeMb: Math.min(
        DEFAULT_MAX_YOUNG_GENERATION_MB,
        maxOldGenerationSizeMb,
      ),
    },
  });
}

function warmSpare(): void {
  if (spareWorker || inProcessRefusal !== undefined) return;

  let w: Worker;

  try {
    w = spawnVirginWorker();
  } catch {
    return;
  }

  // Never keep the host process alive for an idle spare worker.
  w.unref();

  const drop = () => {
    if (spareWorker === w) {
      spareWorker = undefined;
      clearSpareTimer();
    }
  };

  w.on('error', drop);
  w.on('exit', drop);

  spareWorker = w;
  clearSpareTimer();
  spareIdleTimer = setTimeout(() => {
    if (spareWorker === w) {
      spareWorker = undefined;
      spareIdleTimer = undefined;
      void w.terminate();
    }
  }, IDLE_SPARE_TTL_MS);

  spareIdleTimer.unref();
}

function scheduleWarmSpare(): void {
  if (spareWorker) return;
  const t = setTimeout(warmSpare, 0);
  t.unref();
}

function acquireWorker(
  unref: boolean,
  maxOldGenerationSizeMb?: number,
): {worker: Worker; warm: boolean} {
  const customLimit =
    maxOldGenerationSizeMb !== undefined &&
    maxOldGenerationSizeMb !== DEFAULT_MAX_OLD_GENERATION_MB;

  if (!customLimit && spareWorker) {
    const w = spareWorker;
    spareWorker = undefined;
    clearSpareTimer();
    w.removeAllListeners('error');
    w.removeAllListeners('exit');

    if (!unref) {
      w.ref();
    }

    return {worker: w, warm: true};
  }

  const w = spawnVirginWorker(maxOldGenerationSizeMb);

  if (unref) {
    w.unref();
  }

  return {worker: w, warm: false};
}

export function runInIsolatedWorker(
  opts: RunInIsolatedWorkerOptions,
): Promise<unknown> {
  if (opts.signal.aborted) {
    return Promise.reject(new Error('run_script aborted'));
  }

  const heapLimitMb =
    opts.maxOldGenerationSizeMb ?? DEFAULT_MAX_OLD_GENERATION_MB;

  // Keep serialized payloads well below the worker's V8 heap ceiling to prevent fatal deserialization OOM.
  const maxMessageBytes =
    Math.max(8, Math.floor(heapLimitMb * 0.25)) * 1024 * 1024;

  let initialState: Record<string, unknown>;

  try {
    initialState = cloneInitialState(opts.state, maxMessageBytes);
  } catch (err) {
    return Promise.reject(
      err instanceof Error ? err : new Error(safeHostString(err)),
    );
  }

  const initialBaseline = decodeHostBuffers(initialState) as Record<
    string,
    unknown
  >;

  const MAX_UNACKED_SYNCS = 2;
  let syncVersion = 0;
  let lastAckedVersion = 0;
  let latestBaseline = initialBaseline;
  const baselinesByVersion = new Map<number, Record<string, unknown>>([
    [0, initialBaseline],
  ]);

  const deferredBgWaitReplies: Array<{id: number; value: unknown}> = [];

  // A worker in another process can't share memory with this one: its clock is sent to it.
  const remote = opts.spawnWorker !== undefined;
  const clockEpoch = Date.now();
  const clockSab =
    opts.timeoutControl && !remote ? new SharedArrayBuffer(16) : null;

  const clockView = clockSab ? new Int32Array(clockSab) : null;
  let postClock: ((clock: ScriptClock) => void) | undefined;

  const remoteClock = (snap: PausableTimeoutSnapshot): ScriptClock => ({
    remaining: Number.isFinite(snap.remaining) ? snap.remaining : null,
    elapsedMs: Date.now() - snap.startedAt,
    status: snap.status,
  });

  const writeClock = (snap: PausableTimeoutSnapshot) => {
    if (remote) postClock?.(remoteClock(snap));
    else if (clockView) writeClockView(clockView, clockEpoch, snap);
  };

  let unsubscribeClock: (() => void) | undefined;

  if (opts.timeoutControl) {
    writeClock(opts.timeoutControl.snapshot());
    unsubscribeClock = opts.timeoutControl.onStateChange(writeClock);
  }

  return new Promise<unknown>((resolve, reject) => {
    let settled = false;
    let terminated = false;

    const acquireStartedAt = performance.now();
    let startMs: number | undefined;
    let metricsEmitted = false;

    let worker: ScriptWorkerPort;
    let warm = false;

    try {
      if (opts.spawnWorker) {
        worker = opts.spawnWorker({
          ...(opts.maxOldGenerationSizeMb !== undefined && {
            maxOldGenerationSizeMb: opts.maxOldGenerationSizeMb,
          }),
        });
      } else {
        ({worker, warm} = acquireWorker(
          Boolean(opts.unref),
          opts.maxOldGenerationSizeMb,
        ));
      }
    } catch (err) {
      // No worker may start here (see `forbidInProcessScriptWorkers`), or none could be started elsewhere: nothing ran.
      unsubscribeClock?.();
      reject(err instanceof Error ? err : new Error(safeHostString(err)));

      return;
    }

    const emitMetrics = (
      exitReason: ScriptWorkerExitReason,
      heap?: WorkerHeapSnapshot,
    ) => {
      if (metricsEmitted || !opts.onMetrics) return;
      metricsEmitted = true;
      const measuredStartMs =
        startMs ??
        Math.max(
          0,
          Math.round((performance.now() - acquireStartedAt) * 10) / 10,
        );

      opts.onMetrics({
        ...(heap
          ? {heapUsedMb: heap.heapUsedMb, heapTotalMb: heap.heapTotalMb}
          : {}),
        warm,
        startMs: measuredStartMs,
        exitReason,
      });
    };

    const cleanup = () => {
      unsubscribeClock?.();
      unsubscribeClock = undefined;
      opts.signal.removeEventListener('abort', onAbort);

      if (!terminated) {
        terminated = true;
        void worker.terminate();
      }

      if (!remote) scheduleWarmSpare();
    };

    const finishResolve = (value: unknown, heap?: WorkerHeapSnapshot) => {
      if (settled) return;
      settled = true;
      emitMetrics('ok', heap);
      cleanup();
      resolve(value);
    };

    const finishReject = (
      err: Error,
      exitReason: ScriptWorkerExitReason,
      heap?: WorkerHeapSnapshot,
    ) => {
      if (settled) return;
      settled = true;
      emitMetrics(exitReason, heap);
      cleanup();
      reject(err);
    };

    const onAbort = () => {
      if (terminated) return;
      terminated = true;
      unsubscribeClock?.();
      unsubscribeClock = undefined;
      emitMetrics(opts.isTimedOut?.() ? 'timeout' : 'aborted');
      // Terminate the worker asynchronously so timeoutRace (which resolves right after runAbort.abort())
      // can win Promise.race on timeout, while immediately interrupting any synchronous loop in the worker.
      void worker.terminate().finally(() => {
        if (!settled) {
          settled = true;
          reject(new Error('run_script aborted'));
        }
      });
    };

    opts.signal.addEventListener('abort', onAbort, {once: true});

    const postToWorker = (msg: HostToWorkerMessage) => {
      if (settled || terminated) return;

      if (msg.type === 'rpc-ok') {
        try {
          const bytes = measureHostMessageBytes(msg.value);

          if (bytes > maxMessageBytes) {
            worker.postMessage({
              type: 'rpc-err',
              id: msg.id,
              error: {
                name: 'RangeError',
                message: `RPC result (${Math.round(bytes / (1024 * 1024))} MB) exceeds script worker memory limit`,
              },
            });

            return;
          }
        } catch {
          // Non-cloneable value; fall through to postMessage + sanitizeHostValue fallback.
        }
      }

      try {
        worker.postMessage(msg);
      } catch (err) {
        if (settled || terminated) return;

        if (msg.type === 'rpc-ok') {
          try {
            const sanitized = sanitizeHostValue(msg.value);

            if (measureHostMessageBytes(sanitized) > maxMessageBytes) {
              worker.postMessage({
                type: 'rpc-err',
                id: msg.id,
                error: {
                  name: 'RangeError',
                  message: 'RPC result exceeds script worker memory limit',
                },
              });

              return;
            }

            worker.postMessage({
              type: 'rpc-ok',
              id: msg.id,
              value: sanitized,
            });
          } catch {
            try {
              worker.postMessage({
                type: 'rpc-err',
                id: msg.id,
                error: serializeHostError(err),
              });
            } catch {
              // Worker already terminated.
            }
          }
        }
      }
    };

    const syncStateToWorker = () => {
      // Skip if too many refreshes are already awaiting worker acknowledgement, or if state is unchanged.
      if (syncVersion - lastAckedVersion >= MAX_UNACKED_SYNCS) return;
      if (hostValuesEqual(latestBaseline, opts.state)) return;

      try {
        const synced = cloneInitialState(opts.state, maxMessageBytes);
        const decoded = decodeHostBuffers(synced) as Record<string, unknown>;
        const version = ++syncVersion;
        latestBaseline = decoded;
        baselinesByVersion.set(version, decoded);

        postToWorker({type: 'state-sync', version, state: synced});
      } catch {
        // Ignore if state cannot be synced.
      }
    };

    const dispatchRpc = async (
      target: 'fs' | 'sh' | 'bg' | 'history' | 'call',
      method: string | undefined,
      args: unknown[],
    ): Promise<unknown> => {
      if (target === 'sh') {
        return opts.handlers.sh(...(args as never[]));
      }

      if (target === 'call') {
        const [ns, tool, toolArgs] = args as [
          string,
          string,
          Record<string, unknown> | undefined,
        ];

        return opts.handlers.call(ns, tool, toolArgs);
      }

      let group:
        | Record<string, (...args: never[]) => Promise<unknown>>
        | undefined;

      if (target === 'fs') {
        group = opts.handlers.fs;
      } else if (target === 'bg') {
        group = opts.handlers.bg;
      } else {
        group = opts.handlers.history;
      }

      // Its own methods only: the name comes from the script's side.
      const fn =
        method && group && Object.hasOwn(group, method)
          ? group[method]
          : undefined;

      if (typeof fn !== 'function') {
        throw new Error(`Unknown RPC method ${target}.${String(method)}`);
      }

      return fn(...(args as never[]));
    };

    worker.on('message', message => {
      if (settled || terminated) return;
      // From the script's side, wherever that is: read as what a worker sends, and trusted no further.
      const msg = message as WorkerToHostMessage;
      if (!msg || typeof msg !== 'object') return;

      if (msg.type === 'state-sync-ack') {
        if (msg.version > lastAckedVersion) {
          lastAckedVersion = msg.version;

          for (const ver of baselinesByVersion.keys()) {
            if (ver < lastAckedVersion) {
              baselinesByVersion.delete(ver);
            }
          }
        }

        if (
          deferredBgWaitReplies.length > 0 &&
          syncVersion - lastAckedVersion < MAX_UNACKED_SYNCS
        ) {
          syncStateToWorker();

          for (const reply of deferredBgWaitReplies.splice(0)) {
            postToWorker({type: 'rpc-ok', id: reply.id, value: reply.value});
          }
        }

        return;
      }

      if (msg.type === 'started') {
        if (startMs === undefined) {
          startMs = Math.max(
            0,
            Math.round((performance.now() - acquireStartedAt) * 10) / 10,
          );
        }

        return;
      }

      if (msg.type === 'log') {
        opts.onLog(msg.line);

        return;
      }

      if (msg.type === 'done') {
        try {
          const baseline =
            baselinesByVersion.get(msg.baselineVersion) ?? initialBaseline;

          applyStateSnapshot(
            opts.state,
            msg.state,
            msg.deletedKeys,
            baseline,
            maxMessageBytes,
          );
        } catch (err) {
          finishReject(
            err instanceof Error ? err : new Error(safeHostString(err)),
            'error',
            msg.heap,
          );

          return;
        }

        finishResolve(msg.result, msg.heap);

        return;
      }

      if (msg.type === 'error') {
        if (msg.state) {
          try {
            const baseline =
              baselinesByVersion.get(msg.baselineVersion ?? 0) ??
              initialBaseline;

            applyStateSnapshot(
              opts.state,
              msg.state,
              msg.deletedKeys,
              baseline,
              maxMessageBytes,
            );
          } catch {
            // Preserve the original script error if state snapshot exceeds budget.
          }
        }

        const isSyncTimeout =
          msg.error.code === 'ERR_SCRIPT_EXECUTION_TIMEOUT' ||
          /Script execution timed out/i.test(msg.error.message);

        let reason: ScriptWorkerExitReason = 'error';

        if (isSyncTimeout) {
          reason = 'timeout';
        } else if (msg.uncaughtAsync) {
          reason = 'uncaught_async';
        }

        finishReject(reconstructError(msg.error), reason, msg.heap);

        return;
      }

      if (msg.type === 'rpc') {
        void dispatchRpc(msg.target, msg.method, msg.args).then(
          value => {
            if (msg.target === 'bg' && msg.method === 'wait') {
              if (syncVersion - lastAckedVersion >= MAX_UNACKED_SYNCS) {
                deferredBgWaitReplies.push({id: msg.id, value});

                return;
              }

              syncStateToWorker();
            }

            postToWorker({type: 'rpc-ok', id: msg.id, value});
          },
          err =>
            postToWorker({
              type: 'rpc-err',
              id: msg.id,
              error: serializeHostError(err),
            }),
        );
      }
    });

    worker.on('error', err => {
      const error = err instanceof Error ? err : new Error(String(err));
      const code = (err as {code?: unknown})?.code;
      const isOom =
        code === 'ERR_WORKER_OUT_OF_MEMORY' ||
        /heap limit|out of memory/i.test(error.message);

      finishReject(error, isOom ? 'oom' : 'error');
    });

    worker.on('exit', code => {
      if (!settled) {
        let exitReason: ScriptWorkerExitReason = 'error';

        if (opts.signal.aborted) {
          exitReason = opts.isTimedOut?.() ? 'timeout' : 'aborted';
        }

        finishReject(
          opts.signal.aborted
            ? new Error('run_script aborted')
            : new Error(`Script worker exited unexpectedly (code ${code})`),
          exitReason,
        );
      }
    });

    // Unref after attaching listeners (adding a 'message' listener re-refs the port).
    if (opts.unref) {
      worker.unref();
    }

    postToWorker({
      type: 'start',
      payload: {
        code: opts.code,
        timeoutMs: opts.timeoutMs,
        cwd: opts.cwd,
        initialState,
        hasHistory: Boolean(opts.handlers.history),
        namespaces: [...opts.namespaces],
        clockSab,
        clockEpoch,
        deadlineMarginMs: opts.deadlineMarginMs ?? 0,
        maxMessageBytes,
        ...(remote &&
          opts.timeoutControl && {
            clock: remoteClock(opts.timeoutControl.snapshot()),
          }),
      },
    });

    // From here on the timeout's pauses and resumes follow the worker there.
    if (remote) postClock = clock => postToWorker({type: 'clock', clock});
  });
}
