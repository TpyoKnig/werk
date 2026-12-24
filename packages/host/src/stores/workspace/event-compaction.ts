import {createHash} from 'node:crypto';

import type {CoreEvent, ScriptStep} from '@n8n-werk/protocol';
import type {ToolCallDetail} from '@n8n-werk/protocol/host-api/types';

/** Maximum callId length stored verbatim in UI events; longer provider IDs (e.g. Gemini thought signatures) are hashed. */
export const MAX_EVENT_CALL_ID_LEN = 64;

/** Maximum persisted characters kept for a coalesced `tool.output` when a tool never produced `tool.finished.output`. */
export const MAX_PERSISTED_TOOL_OUTPUT = 16 * 1024;

/** What a running call's streamed output keeps in memory. A client shows no more than the end of it. */
const KEPT_OUTPUT = 256 * 1024;

/**
 * By log, what each call's streamed output still holds there: how long it is, and where its oldest chunk is. `size` is
 * how long the log was when an event was last added.
 */
const streamed = new WeakMap<
  CoreEvent[],
  {size: number; calls: Map<string, {from: number; chars: number}>}
>();

/**
 * What the first `end` events of a log hold of each call's output. A log is counted when its first chunk is added: one
 * a rewind made while a command went on printing already has some of that command's output in it. It is counted again
 * after events were taken off it.
 */
function held(
  events: readonly CoreEvent[],
  end: number,
): Map<string, {from: number; chars: number}> {
  const calls = new Map<string, {from: number; chars: number}>();

  for (let at = 0; at < end; at++) {
    const e = events[at]!;
    if (e.type === 'tool.started') calls.delete(e.callId);
    if (e.type !== 'tool.output') continue;
    const call = calls.get(e.callId);
    if (call) call.chars += e.chunk.length;
    else calls.set(e.callId, {from: at, chars: e.chunk.length});
  }

  return calls;
}

/**
 * Adds an event to a thread's log, emptying the chunks of its call that are older than the last KEPT_OUTPUT characters:
 * a long command would otherwise be held whole until its turn ends. The events stay, so sequence numbers and positions
 * in the log don't move. Of one chunk longer than that the log holds the end; `given` itself, which clients are sent,
 * keeps all of it.
 */
export function appendEvent(events: CoreEvent[], given: CoreEvent): void {
  let log = streamed.get(events);

  // Events were taken off the log, as when a turn is taken back with what a background command printed in it: what
  // was counted no longer matches, and may point past the log's end.
  if (log && events.length < log.size) {
    streamed.delete(events);
    log = undefined;
  }

  const event =
    given.type === 'tool.output' && given.chunk.length > KEPT_OUTPUT
      ? {...given, chunk: given.chunk.slice(-KEPT_OUTPUT)}
      : given;

  events.push(event);
  if (log) log.size = events.length;
  // An id some models use again is a new call from here: its output leaves the earlier call's alone.
  if (event.type === 'tool.started') log?.calls.delete(event.callId);
  if (event.type !== 'tool.output') return;

  if (!log) {
    log = {size: events.length, calls: held(events, events.length - 1)};
    streamed.set(events, log);
  }

  let call = log.calls.get(event.callId);
  if (!call)
    log.calls.set(event.callId, (call = {from: events.length - 1, chars: 0}));
  call.chars += event.chunk.length;

  // The newest chunk is never emptied.
  for (; call.from < events.length - 1; call.from++) {
    const old = events[call.from]!;
    if (old.type !== 'tool.output' || old.callId !== event.callId) continue;
    // A chunk goes only once what came after it is enough on its own.
    if (call.chars - old.chunk.length < KEPT_OUTPUT) break;
    call.chars -= old.chunk.length;
    events[call.from] = {...old, chunk: ''};
  }
}

/** Inline size threshold (chars) for tool `input` / `output` / `scriptSteps` in tail views; larger payloads load on expand. */
export const INLINE_DETAIL_BYTES = 1024;

/** Hard byte budget for an initial projected tail response, aligned to `turn.started` boundaries (always keeps the latest turn). */
export const MAX_TAIL_BYTES = 512 * 1024;

/**
 * Tools whose saved artifacts on disk are keyed by `previewKey(rawCallId)`.
 * Their `callId` must never be rewritten so saved pages and code guides remain addressable.
 */
export const ARTIFACT_CALL_TOOLS = new Set([
  'show_page',
  'show_preview',
  'show_canvas',
  'show_code_guide',
]);

/** Tools rendered directly (uncollapsed) in the transcript whose payloads must stay inline. */
const INLINE_RENDERED_TOOLS = new Set([
  ...ARTIFACT_CALL_TOOLS,
  'show_view',
  'ask_user',
  'approval',
]);

/** Direct file-editing tools whose `old_string`/`new_string`/`edits` inputs are read by Changes when `fileEdits` is absent. */
const DIRECT_EDIT_TOOLS = new Set(['edit_file', 'multi_edit']);

/** Small display keys preserved in summarized `tool.started.input` so collapsed rows render identically. */
const SUMMARY_INPUT_KEYS = [
  'path',
  'file',
  'filePath',
  'command',
  'description',
  'title',
  'query',
  'url',
  'bot',
  'message',
  'pattern',
  'dir',
  'glob',
  'name',
  'namespace',
  'tool',
  'background',
  'answering',
  'job',
  'offset',
  'limit',
  'action',
  'id',
  'status',
] as const;

const MAX_SUMMARY_STRING_LEN = 512;

/** Deterministically shortens oversized provider call IDs (such as 5–18 KB Gemini thought signatures) for UI events. */
export function normalizeCallId(id: string): string {
  if (typeof id !== 'string' || id.length <= MAX_EVENT_CALL_ID_LEN) return id;

  return `c_${createHash('sha256').update(id).digest('hex').slice(0, 16)}`;
}

export function normalizeEventCallIds(
  e: CoreEvent,
  preserveCallIds?: ReadonlySet<string>,
): CoreEvent {
  const norm = (id: string) =>
    preserveCallIds?.has(id) ? id : normalizeCallId(id);

  switch (e.type) {
    case 'tool.started':
    case 'tool.output':
    case 'tool.finished':
    case 'job.updated':
    case 'approval.granted':
    case 'approval.finished':
    case 'agent.started':
    case 'agent.step':

    case 'agent.finished': {
      const next = norm(e.callId);

      return next === e.callId ? e : {...e, callId: next};
    }

    case 'approval.request': {
      if (!e.callId) return e;
      const next = norm(e.callId);

      return next === e.callId ? e : {...e, callId: next};
    }

    case 'agent.tool': {
      const nextCallId = norm(e.callId);
      const nextToolCallId = norm(e.toolCallId);

      return nextCallId === e.callId && nextToolCallId === e.toolCallId
        ? e
        : {...e, callId: nextCallId, toolCallId: nextToolCallId};
    }

    default:
      return e;
  }
}

function boundToolOutputChunk(chunk: string): string {
  if (chunk.length <= MAX_PERSISTED_TOOL_OUTPUT) return chunk;
  const prefix = '…[earlier output omitted]\n';
  const keep = MAX_PERSISTED_TOOL_OUTPUT - prefix.length;

  return prefix + chunk.slice(chunk.length - keep);
}

/**
 * Enforces durable persistence invariants on a thread's UI event log:
 * 1. Shortens oversized provider `callId`s (> 64 chars) deterministically (LLM history keeps raw IDs untouched).
 * 2. Deduplicates streaming placeholder `tool.started` events (without `input`) when the real `tool.started` exists.
 * 3. Drops streamed `tool.output` already superseded by `tool.finished.output` or an ended `job.updated.output`,
 *    and coalesces + caps any remaining `tool.output` per call to `MAX_PERSISTED_TOOL_OUTPUT`.
 * 4. Merges consecutive `assistant.delta` events.
 */
export function compactEvents(events: readonly CoreEvent[]): CoreEvent[] {
  const artifactCallIds = new Set<string>();

  for (const e of events) {
    if (
      e.type === 'tool.started' &&
      ARTIFACT_CALL_TOOLS.has(e.tool) &&
      typeof e.callId === 'string'
    ) {
      artifactCallIds.add(e.callId);
    }
  }

  const normId = (id: string) =>
    artifactCallIds.has(id) ? id : normalizeCallId(id);

  const finishedWithOutput = new Set<string>();
  const startedWithInput = new Set<string>();

  for (const e of events) {
    if (
      e.type === 'tool.finished' &&
      e.output !== undefined &&
      typeof e.callId === 'string'
    ) {
      finishedWithOutput.add(normId(e.callId));
    } else if (
      e.type === 'job.updated' &&
      e.state !== 'running' &&
      e.output !== undefined &&
      typeof e.callId === 'string'
    ) {
      finishedWithOutput.add(normId(e.callId));
    } else if (
      e.type === 'tool.started' &&
      e.input !== undefined &&
      typeof e.callId === 'string'
    ) {
      startedWithInput.add(normId(e.callId));
    }
  }

  const out: CoreEvent[] = [];
  const placeholderAt = new Map<string, number>();

  for (const raw of events) {
    const e = normalizeEventCallIds(raw, artifactCallIds);

    if (e.type === 'tool.started') {
      if (e.input === undefined && startedWithInput.has(e.callId)) {
        if (e.at !== undefined && !placeholderAt.has(e.callId)) {
          placeholderAt.set(e.callId, e.at);
        }

        continue;
      }

      if (e.input !== undefined) {
        const at = placeholderAt.get(e.callId);

        if (at !== undefined && (e.at === undefined || at < e.at)) {
          out.push({...e, at});
          continue;
        }
      }

      out.push(e);
      continue;
    }

    if (e.type === 'tool.output') {
      if (finishedWithOutput.has(e.callId)) continue;
      const last = out.at(-1);

      // Merge only consecutive tool.output chunks for the same call so monotonic seq order is preserved.
      if (last?.type === 'tool.output' && last.callId === e.callId) {
        out[out.length - 1] = {
          ...last,
          chunk: boundToolOutputChunk(last.chunk + e.chunk),
          seq: e.seq,
        };

        continue;
      }

      const bounded = boundToolOutputChunk(e.chunk);
      out.push(bounded === e.chunk ? e : {...e, chunk: bounded});
      continue;
    }

    const last = out.at(-1);

    if (e.type === 'assistant.delta' && last?.type === 'assistant.delta') {
      // The merged delta takes the last seq it covers: a client that saw it has seen all of it.
      out[out.length - 1] = {...last, text: last.text + e.text, seq: e.seq};
      continue;
    }

    out.push(e);
  }

  return out;
}

function summarizeToolInput(input: unknown): unknown {
  if (!input || typeof input !== 'object' || Array.isArray(input)) {
    return undefined;
  }

  const src = input as Record<string, unknown>;
  const summary: Record<string, unknown> = {};

  for (const key of SUMMARY_INPUT_KEYS) {
    if (!(key in src)) continue;
    const val = src[key];

    if (typeof val === 'string') {
      summary[key] =
        val.length > MAX_SUMMARY_STRING_LEN
          ? `${val.slice(0, MAX_SUMMARY_STRING_LEN)}…`
          : val;
    } else if (typeof val === 'number' || typeof val === 'boolean') {
      summary[key] = val;
    }
  }

  return Object.keys(summary).length > 0 ? summary : undefined;
}

function stripScriptStepOutputs(steps: readonly ScriptStep[]): ScriptStep[] {
  return steps.map(({output: _omitted, ...rest}) => rest);
}

/**
 * Projects a thread's events into a compact UI view payload:
 * - Applies `compactEvents` so legacy bloated rows shrink on read without a DB backfill.
 * - Omits oversized collapsed tool `input`, `output`, and `scriptSteps[].output` (> `INLINE_DETAIL_BYTES`),
 *   stamping `detailsOmitted: true` and `detailSeqs` so the renderer can hydrate any expanded row on demand.
 */
function countLines(content: string): number {
  return content === '' ? 0 : content.replace(/\n$/, '').split('\n').length;
}

export function projectEventsForView(
  events: readonly CoreEvent[],
): CoreEvent[] {
  const compacted = compactEvents(events);
  const toolNameByCallId = new Map<string, string>();
  const startedSeqByCallId = new Map<string, number>();
  const gitOutcomeCallIds = new Set<string>();
  const writeFileMeta = new Map<string, {path: string; lines: number}>();
  let inGitIntentTurn = false;

  return compacted.map(e => {
    if (e.type === 'turn.started') {
      inGitIntentTurn =
        e.intent?.kind === 'commit' || e.intent?.kind === 'resolve';

      return e;
    }

    if (e.type === 'tool.started') {
      toolNameByCallId.set(e.callId, e.tool);
      startedSeqByCallId.set(e.callId, e.seq);

      if (
        inGitIntentTurn &&
        (e.tool === 'run_command' || e.tool === 'run_script')
      ) {
        gitOutcomeCallIds.add(e.callId);

        return e;
      }

      if (e.tool === 'write_file' && e.input && typeof e.input === 'object') {
        const {path, content} = e.input as Record<string, unknown>;

        if (typeof path === 'string' && typeof content === 'string') {
          writeFileMeta.set(e.callId, {path, lines: countLines(content)});
        }
      }

      if (
        !INLINE_RENDERED_TOOLS.has(e.tool) &&
        !DIRECT_EDIT_TOOLS.has(e.tool) &&
        e.input !== undefined &&
        JSON.stringify(e.input).length > INLINE_DETAIL_BYTES
      ) {
        const summarized = summarizeToolInput(e.input);
        const {input: _dropped, ...rest} = e;

        return {
          ...rest,
          ...(summarized !== undefined ? {input: summarized} : {}),
          detailsOmitted: true as const,
          detailSeqs: [e.seq],
        };
      }

      return e;
    }

    if (e.type === 'tool.finished') {
      const toolName = toolNameByCallId.get(e.callId);

      if (
        (toolName && INLINE_RENDERED_TOOLS.has(toolName)) ||
        gitOutcomeCallIds.has(e.callId)
      ) {
        return e;
      }

      // Preserve write_file Changes metadata when input.content was omitted on tool.started.
      const writeMeta =
        toolName === 'write_file' && e.ok && !e.fileEdits?.length
          ? writeFileMeta.get(e.callId)
          : undefined;

      const synthesizedFileEdits = writeMeta
        ? [
            {
              kind: 'write' as const,
              path: writeMeta.path,
              lines: writeMeta.lines,
            },
          ]
        : undefined;

      const omitOutput =
        typeof e.output === 'string' && e.output.length > INLINE_DETAIL_BYTES;

      const omitSteps =
        Boolean(e.scriptSteps?.some(s => s.output !== undefined)) &&
        JSON.stringify(e.scriptSteps).length > INLINE_DETAIL_BYTES;

      if (!omitOutput && !omitSteps) {
        return synthesizedFileEdits
          ? {...e, fileEdits: synthesizedFileEdits}
          : e;
      }

      const startedSeq = startedSeqByCallId.get(e.callId);
      const detailSeqs =
        startedSeq !== undefined && startedSeq !== e.seq
          ? [startedSeq, e.seq]
          : [e.seq];

      const {output: _droppedOutput, scriptSteps: _droppedSteps, ...rest} = e;

      return {
        ...rest,
        ...(synthesizedFileEdits ? {fileEdits: synthesizedFileEdits} : {}),
        ...(!omitOutput && e.output !== undefined ? {output: e.output} : {}),
        ...(omitSteps
          ? {scriptSteps: stripScriptStepOutputs(e.scriptSteps!)}
          : e.scriptSteps !== undefined
            ? {scriptSteps: e.scriptSteps}
            : {}),
        detailsOmitted: true as const,
        detailSeqs,
      };
    }

    return e;
  });
}

/** True when any event in `events` had oversized tool details omitted by `projectEventsForView`. */
export function hasOmittedDetails(events: readonly CoreEvent[]): boolean {
  return events.some(
    e =>
      (e.type === 'tool.started' || e.type === 'tool.finished') &&
      e.detailsOmitted === true,
  );
}

/**
 * Caps a projected tail to `maxBytes` aligned to a `turn.started` boundary while always preserving at least the
 * latest turn. Returns how many additional `turn.finished` events were trimmed so `omittedFinishedTurns` stays exact.
 */
export function trimTailToByteBudget(
  events: CoreEvent[],
  maxBytes = MAX_TAIL_BYTES,
): {events: CoreEvent[]; omittedFinishedTurns: number} {
  if (events.length <= 1) return {events, omittedFinishedTurns: 0};

  let totalBytes = 0;
  const sizes: number[] = [];

  for (const event of events) {
    const len = JSON.stringify(event).length + 1;
    sizes.push(len);
    totalBytes += len;
  }

  if (totalBytes <= maxBytes) return {events, omittedFinishedTurns: 0};

  // Walk backward from the end to find where maxBytes is exceeded.
  let keptBytes = 0;
  let cut = events.length - 1;

  for (let i = events.length - 1; i >= 0; i--) {
    if (keptBytes + sizes[i]! > maxBytes && i < events.length - 1) {
      cut = i + 1;
      break;
    }

    keptBytes += sizes[i]!;
    cut = i;
  }

  if (cut === 0) return {events, omittedFinishedTurns: 0};

  // Advance to the next turn.started so we never split a turn; if none exists after cut, fall back to the latest turn.started.
  let aligned = cut;

  while (aligned < events.length && events[aligned]!.type !== 'turn.started') {
    aligned++;
  }

  if (aligned >= events.length) {
    // Only one giant latest turn: find its turn.started and keep it whole.
    aligned = cut;

    while (aligned > 0 && events[aligned]!.type !== 'turn.started') {
      aligned--;
    }
  }

  if (aligned === 0) return {events, omittedFinishedTurns: 0};

  let omittedFinishedTurns = 0;

  for (let i = 0; i < aligned; i++) {
    if (events[i]!.type === 'turn.finished') omittedFinishedTurns++;
  }

  return {events: events.slice(aligned), omittedFinishedTurns};
}

/** Extracts full `ToolCallDetail` from the raw `tool.started` / `tool.finished` rows fetched for a call. */
export function extractToolCallDetail(
  events: readonly CoreEvent[],
): ToolCallDetail | null {
  let input: unknown;
  let hasInput = false;
  let output: string | undefined;
  let scriptSteps: ScriptStep[] | undefined;

  for (const e of events) {
    if (e.type === 'tool.started' && e.input !== undefined) {
      input = e.input;
      hasInput = true;
    } else if (e.type === 'tool.finished') {
      if (e.output !== undefined) output = e.output;
      if (e.scriptSteps !== undefined) scriptSteps = e.scriptSteps;
    }
  }

  if (!hasInput && output === undefined && scriptSteps === undefined) {
    return null;
  }

  return {
    ...(hasInput ? {input} : {}),
    ...(output !== undefined ? {output} : {}),
    ...(scriptSteps !== undefined ? {scriptSteps} : {}),
  };
}
