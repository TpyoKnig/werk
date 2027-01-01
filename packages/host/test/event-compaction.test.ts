import assert from 'node:assert/strict';
import {describe, it} from 'node:test';

import type {CoreEvent} from '@n8n-werk/protocol';

import {
  appendEvent,
  compactEvents,
  extractToolCallDetail,
  INLINE_DETAIL_BYTES,
  MAX_EVENT_CALL_ID_LEN,
  MAX_PERSISTED_TOOL_OUTPUT,
  MAX_TAIL_BYTES,
  normalizeCallId,
  projectEventsForView,
  trimTailToByteBudget,
} from '../src/stores/workspace/event-compaction.ts';

const SID = 'test-session';

describe('event-compaction', () => {
  it('normalizeCallId keeps short ids intact and hashes oversized Gemini callIds deterministically', () => {
    assert.equal(normalizeCallId('call_123'), 'call_123');
    const exact64 = 'a'.repeat(MAX_EVENT_CALL_ID_LEN);
    assert.equal(normalizeCallId(exact64), exact64);

    const geminiId = 'call_' + 'X'.repeat(18_000);
    const h1 = normalizeCallId(geminiId);
    const h2 = normalizeCallId(geminiId);
    assert.equal(h1, h2);
    assert.ok(h1.startsWith('c_'));
    assert.ok(h1.length <= MAX_EVENT_CALL_ID_LEN);
    assert.notEqual(h1, normalizeCallId('call_' + 'Y'.repeat(18_000)));
  });

  it('compactEvents normalizes oversized callIds consistently across related events and dedupes placeholder tool.started', () => {
    const bigId = 'gemini_thought_' + 'Z'.repeat(10_000);
    const events: CoreEvent[] = [
      {sessionId: SID, seq: 0, type: 'turn.started', text: 'hi'},
      {
        sessionId: SID,
        seq: 1,
        type: 'tool.started',
        callId: bigId,
        tool: 'run_script',
        input: undefined,
        at: 100,
      },
      {
        sessionId: SID,
        seq: 2,
        type: 'tool.started',
        callId: bigId,
        tool: 'run_script',
        input: {title: 'Read files', code: 'return 1;'},
        at: 120,
      },
      {
        sessionId: SID,
        seq: 3,
        type: 'tool.output',
        callId: bigId,
        chunk: 'streaming chunk 1\n',
      },
      {
        sessionId: SID,
        seq: 4,
        type: 'tool.finished',
        callId: bigId,
        ok: true,
        output: 'final output',
        summary: 'Done',
      },
    ];

    const compacted = compactEvents(events);
    const expectedId = normalizeCallId(bigId);

    // Placeholder tool.started (seq 1) and superseded tool.output (seq 3) are dropped.
    assert.deepEqual(
      compacted.map(e => e.type),
      ['turn.started', 'tool.started', 'tool.finished'],
    );

    for (const e of compacted) {
      if ('callId' in e && e.callId) {
        assert.equal(e.callId, expectedId);
      }
    }

    // Keeps the real tool.started with input intact.
    const started = compacted[1]!;
    assert.equal(started.type, 'tool.started');
    assert.deepEqual(started.input, {title: 'Read files', code: 'return 1;'});
  });

  it('compactEvents bounds orphaned tool.output chunks when a tool never finishes with output', () => {
    const events: CoreEvent[] = [
      {sessionId: SID, seq: 0, type: 'turn.started', text: 'run build'},
      {
        sessionId: SID,
        seq: 1,
        type: 'tool.started',
        callId: 'c1',
        tool: 'run_command',
        input: {command: 'npm run build'},
      },
      // 120 chunks of 4 KiB each = 480 KiB of streaming logs.
      ...Array.from({length: 120}, (_, i): CoreEvent => ({
        sessionId: SID,
        seq: i + 2,
        type: 'tool.output',
        callId: 'c1',
        chunk: `line ${i}: ${'a'.repeat(4000)}\n`,
      })),
    ];

    const compacted = compactEvents(events);
    const outputs = compacted.filter(e => e.type === 'tool.output');
    assert.equal(outputs.length, 1);
    const totalLen = outputs.reduce(
      (sum, e) => sum + (e.type === 'tool.output' ? e.chunk.length : 0),
      0,
    );

    assert.ok(
      totalLen <= MAX_PERSISTED_TOOL_OUTPUT + 256,
      `expected bounded tail <= ${MAX_PERSISTED_TOOL_OUTPUT + 256}, got ${totalLen}`,
    );

    assert.ok(
      outputs[0]!.type === 'tool.output' &&
        outputs[0]!.chunk.includes('line 119:'),
      'keeps the most recent tail of output',
    );
  });

  it('projectEventsForView omits >4 KiB tool details while keeping summary keys, small calls, and inline-rendered tools intact', () => {
    const bigCode = 'x'.repeat(INLINE_DETAIL_BYTES + 2000);
    const bigOutput = 'y'.repeat(INLINE_DETAIL_BYTES + 3000);
    const bigHtml = '<div>' + 'h'.repeat(INLINE_DETAIL_BYTES + 2000) + '</div>';

    const raw: CoreEvent[] = [
      {sessionId: SID, seq: 0, type: 'turn.started', text: 'do work'},
      // Small tool call -> stays completely inline.
      {
        sessionId: SID,
        seq: 1,
        type: 'tool.started',
        callId: 'small',
        tool: 'read_file',
        input: {path: 'src/a.ts'},
      },
      {
        sessionId: SID,
        seq: 2,
        type: 'tool.finished',
        callId: 'small',
        ok: true,
        summary: 'ok',
        output: 'const a = 1;',
      },
      // Oversized run_script -> input + output + scriptSteps omitted, title preserved.
      {
        sessionId: SID,
        seq: 3,
        type: 'tool.started',
        callId: 'big',
        tool: 'run_script',
        input: {title: 'Inspect workspace', code: bigCode},
      },
      {
        sessionId: SID,
        seq: 4,
        type: 'tool.finished',
        callId: 'big',
        ok: true,
        summary: 'ok',
        output: bigOutput,
        scriptSteps: [
          {
            tool: 'fs.read',
            subject: 'src/a.ts',
            status: 'ok',
            output: bigOutput,
          },
        ],
      },
      // Inline-rendered tool (show_page) -> NEVER omitted even when large!
      {
        sessionId: SID,
        seq: 5,
        type: 'tool.started',
        callId: 'page',
        tool: 'show_page',
        input: {title: 'Diagram', html: bigHtml},
      },
      {
        sessionId: SID,
        seq: 6,
        type: 'tool.finished',
        callId: 'page',
        ok: true,
        summary: 'ok',
        output: bigOutput,
      },
    ];

    const projected = projectEventsForView(raw);

    // Small call untouched.
    assert.deepEqual(projected[1], raw[1]);
    assert.deepEqual(projected[2], raw[2]);

    // Big run_script projected.
    const pStart = projected[3]!;
    assert.equal(pStart.type, 'tool.started');
    assert.equal(pStart.detailsOmitted, true);
    assert.deepEqual(pStart.detailSeqs, [3]);
    assert.deepEqual(pStart.input, {title: 'Inspect workspace'});

    const pFinish = projected[4]!;
    assert.equal(pFinish.type, 'tool.finished');
    assert.equal(pFinish.detailsOmitted, true);
    assert.deepEqual(pFinish.detailSeqs, [3, 4]);
    assert.equal(pFinish.output, undefined);
    assert.deepEqual(pFinish.scriptSteps, [
      {tool: 'fs.read', subject: 'src/a.ts', status: 'ok'},
    ]);

    // Hydrating seqs [3, 4] recovers full original details.
    const detail = extractToolCallDetail([raw[3]!, raw[4]!]);
    assert.deepEqual(detail?.input, {
      title: 'Inspect workspace',
      code: bigCode,
    });

    assert.equal(detail?.output, bigOutput);
    assert.equal(detail?.scriptSteps?.length, 1);

    // show_page stays completely inline.
    assert.deepEqual(projected[5], raw[5]);
    assert.deepEqual(projected[6], raw[6]);
  });

  it('trimTailToByteBudget caps tail bytes on turn.started boundaries and never splits a single giant turn', () => {
    const events: CoreEvent[] = [];
    let seq = 0;

    for (let t = 0; t < 20; t++) {
      events.push(
        {sessionId: SID, seq: seq++, type: 'turn.started', text: `Turn ${t}`},
        {
          sessionId: SID,
          seq: seq++,
          type: 'assistant.delta',
          text: 'z'.repeat(60_000),
        },
        {
          sessionId: SID,
          seq: seq++,
          type: 'turn.finished',
          status: 'completed',
          usage: {inputTokens: 0, outputTokens: 0},
        },
      );
    }

    const trimmed = trimTailToByteBudget(events, MAX_TAIL_BYTES);
    assert.equal(trimmed.events[0]!.type, 'turn.started');
    assert.ok(trimmed.omittedFinishedTurns > 0);
    assert.ok(
      Buffer.byteLength(JSON.stringify(trimmed.events), 'utf8') <=
        MAX_TAIL_BYTES + 2048,
    );

    // Single giant turn > MAX_TAIL_BYTES is never split.
    const singleGiant: CoreEvent[] = [
      {sessionId: SID, seq: 0, type: 'turn.started', text: 'Huge turn'},
      {
        sessionId: SID,
        seq: 1,
        type: 'assistant.delta',
        text: 'q'.repeat(MAX_TAIL_BYTES + 100_000),
      },
      {
        sessionId: SID,
        seq: 2,
        type: 'turn.finished',
        status: 'completed',
        usage: {inputTokens: 0, outputTokens: 0},
      },
    ];

    const untrimmed = trimTailToByteBudget(singleGiant, MAX_TAIL_BYTES);
    assert.equal(untrimmed.events.length, singleGiant.length);
    assert.equal(untrimmed.omittedFinishedTurns, 0);
  });

  it('preserves monotonic seq order for interleaved tool.output, artifact callIds, and earliest placeholder timestamps', () => {
    const longArtifactId = 'page_' + 'p'.repeat(120);
    const events: CoreEvent[] = [
      {
        sessionId: SID,
        seq: 0,
        type: 'tool.started',
        callId: 'c1',
        tool: 'run_command',
        at: 1000,
      },
      {
        sessionId: SID,
        seq: 1,
        type: 'tool.started',
        callId: 'c1',
        tool: 'run_command',
        input: {command: 'echo hi'},
        at: 2000,
      },
      {sessionId: SID, seq: 2, type: 'tool.output', callId: 'c1', chunk: 'a1'},
      {sessionId: SID, seq: 3, type: 'tool.output', callId: 'c2', chunk: 'b2'},
      {sessionId: SID, seq: 4, type: 'tool.output', callId: 'c1', chunk: 'a3'},
      {
        sessionId: SID,
        seq: 5,
        type: 'tool.started',
        callId: longArtifactId,
        tool: 'show_page',
        input: {title: 'Preview', html: '<p>hi</p>'},
      },
      {
        sessionId: SID,
        seq: 6,
        type: 'tool.finished',
        callId: longArtifactId,
        ok: true,
        summary: 'shown',
      },
    ];

    const compacted = compactEvents(events);
    // Earliest timestamp preserved.
    const started = compacted.find(
      e => e.type === 'tool.started' && e.callId === 'c1',
    );

    assert.equal(
      started?.type === 'tool.started' ? started.at : undefined,
      1000,
    );

    // Strictly monotonic seq order across interleaved tool.output chunks.
    for (let i = 1; i < compacted.length; i++) {
      assert.ok(compacted[i]!.seq > compacted[i - 1]!.seq);
    }

    // Artifact tool keeps its raw callId so previewKey(callId) continues to resolve.
    const pageStart = compacted.find(
      e => e.type === 'tool.started' && e.tool === 'show_page',
    );

    assert.equal(
      pageStart?.type === 'tool.started' ? pageStart.callId : undefined,
      longArtifactId,
    );
  });

  it('preserves write_file Changes metadata, edit_file inputs, and git commit/resolve outcome details', () => {
    const bigFile = 'line\n'.repeat(500);
    const bigOutput =
      '[main a3f9c1e] ship it\n' + 'x'.repeat(INLINE_DETAIL_BYTES + 500);

    const events: CoreEvent[] = [
      {sessionId: SID, seq: 0, type: 'turn.started', text: 'write files'},
      {
        sessionId: SID,
        seq: 1,
        type: 'tool.started',
        callId: 'w1',
        tool: 'write_file',
        input: {path: 'src/new.ts', content: bigFile},
      },
      {
        sessionId: SID,
        seq: 2,
        type: 'tool.finished',
        callId: 'w1',
        ok: true,
        summary: 'wrote src/new.ts',
      },
      {
        sessionId: SID,
        seq: 3,
        type: 'tool.started',
        callId: 'e1',
        tool: 'edit_file',
        input: {
          path: 'src/a.ts',
          old_string: bigFile,
          new_string: bigFile + '1',
        },
      },
      {
        sessionId: SID,
        seq: 4,
        type: 'tool.finished',
        callId: 'e1',
        ok: true,
        summary: 'edited src/a.ts',
      },
      {
        sessionId: SID,
        seq: 5,
        type: 'turn.started',
        text: 'commit',
        intent: {kind: 'commit', paths: ['src/new.ts']},
      },
      {
        sessionId: SID,
        seq: 6,
        type: 'tool.started',
        callId: 'g1',
        tool: 'run_command',
        input: {command: 'git commit -m "ship it"'},
      },
      {
        sessionId: SID,
        seq: 7,
        type: 'tool.finished',
        callId: 'g1',
        ok: true,
        summary: 'committed',
        output: bigOutput,
      },
    ];

    const projected = projectEventsForView(events);
    const writeFinish = projected.find(
      e => e.type === 'tool.finished' && e.callId === 'w1',
    );

    assert.deepEqual(
      writeFinish?.type === 'tool.finished' ? writeFinish.fileEdits : undefined,
      [{kind: 'write', path: 'src/new.ts', lines: 500}],
    );

    const editStart = projected.find(
      e => e.type === 'tool.started' && e.callId === 'e1',
    );

    assert.equal(
      editStart?.type === 'tool.started' ? editStart.detailsOmitted : undefined,
      undefined,
    );

    const gitFinish = projected.find(
      e => e.type === 'tool.finished' && e.callId === 'g1',
    );

    assert.equal(
      gitFinish?.type === 'tool.finished' ? gitFinish.output : undefined,
      bigOutput,
    );
  });

  it('normalizes oversized callId consistently across approval.granted and approval.finished', () => {
    const hugeId = 'call_' + 'x'.repeat(120);
    const events: CoreEvent[] = [
      {
        sessionId: 's1',
        seq: 1,
        type: 'tool.started',
        callId: hugeId,
        tool: 'run_script',
        input: {title: 'Move'},
      },
      {
        sessionId: 's1',
        seq: 2,
        type: 'approval.granted',
        requestId: 'req-nested-1',
        callId: hugeId,
        nested: true,
        action: {
          kind: 'app',
          proposal: {
            domain: 'worktree',
            action: 'create',
            branch: 'feat/test',
            base: 'origin/main',
            from: 'main',
            to: 'feat/test',
            changes: [],
            carry: false,
          },
        },
      },
      {
        sessionId: 's1',
        seq: 3,
        type: 'approval.finished',
        requestId: 'req-nested-1',
        callId: hugeId,
        ok: false,
        summary: 'Failed',
      },
      {
        sessionId: 's1',
        seq: 4,
        type: 'tool.finished',
        callId: hugeId,
        ok: true,
        summary: 'Done',
      },
    ];

    const compacted = compactEvents(events);
    const callIds = compacted
      .filter(
        (e): e is Extract<CoreEvent, {callId: string}> =>
          'callId' in e && typeof e.callId === 'string',
      )
      .map(e => e.callId);

    assert.equal(callIds.length, 4);
    assert.equal(new Set(callIds).size, 1);
    assert.notEqual(callIds[0], hugeId);
    assert.equal(
      compacted.some(
        e => e.type === 'approval.finished' && e.requestId === 'req-nested-1',
      ),
      true,
    );
  });

  it('appendEvent counts the output a log already holds, as after a rewind while a command still prints', () => {
    const printed = (seq: number): CoreEvent => ({
      type: 'tool.output',
      callId: 'a',
      chunk: `${seq};`.padEnd(64 * 1024, '.'),
      sessionId: SID,
      seq,
    });

    // 256 KiB of the command's output is there before this log sees its first chunk added.
    const events = [0, 1, 2, 3].map(printed);
    appendEvent(events, printed(4));
    appendEvent(events, printed(5));

    assert.deepEqual(
      events.map(e => e.type === 'tool.output' && e.chunk.length > 0),
      [false, false, true, true, true, true],
    );
  });

  it('appendEvent leaves an earlier call its output when a later call has the same id', () => {
    let seq = 0;
    const started = (): CoreEvent => ({
      type: 'tool.started',
      callId: 'a',
      tool: 'run_command',
      sessionId: SID,
      seq: seq++,
    });

    const printed = (): CoreEvent => ({
      type: 'tool.output',
      callId: 'a',
      chunk: 'x'.repeat(64 * 1024),
      sessionId: SID,
      seq: seq++,
    });

    // Two calls under one id: 256 KiB from the first, and from the second one chunk more than it keeps.
    const log = [
      started(),
      ...Array.from({length: 4}, printed),
      started(),
      ...Array.from({length: 5}, printed),
    ];

    const kept = (events: CoreEvent[]) =>
      events.map(e => e.type !== 'tool.output' || e.chunk.length > 0);

    // Only the second call's oldest chunk goes.
    const expected = log.map((_, at) => at !== 6);

    // Added one by one, and found in a log that was there before its last chunk was added.
    const live: CoreEvent[] = [];
    for (const e of log) appendEvent(live, e);
    const found = log.slice(0, -1);
    appendEvent(found, log.at(-1)!);

    assert.deepEqual(kept(live), expected);
    assert.deepEqual(kept(found), expected);
  });

  it('appendEvent counts a log again after events are taken off it, as when a turn is taken back while a command prints', () => {
    let seq = 0;
    const printed = (): CoreEvent => ({
      type: 'tool.output',
      callId: 'a',
      chunk: `${seq};`.padEnd(64 * 1024, '.'),
      sessionId: SID,
      seq: seq++,
    });

    const held = (events: CoreEvent[]) =>
      events.flatMap(e => (e.type === 'tool.output' && e.chunk ? [e.seq] : []));

    // Far more is printed than is kept, and then all but the first two events are taken off the log.
    const events: CoreEvent[] = [];
    for (let i = 0; i < 40; i++) appendEvent(events, printed());
    assert.deepEqual(held(events), [36, 37, 38, 39]);
    events.length = 2;

    // What the command prints next is held as in any log: its last four chunks and no more.
    for (let i = 0; i < 30; i++) {
      appendEvent(events, printed());
      assert.ok(held(events).length <= 4);
    }

    assert.deepEqual(held(events), [66, 67, 68, 69]);
  });
});
