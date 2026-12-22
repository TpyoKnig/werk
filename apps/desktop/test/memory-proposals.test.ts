import assert from 'node:assert/strict';
import {test} from 'node:test';

import type {CoreEvent, MemoryLearned} from '@n8n-werk/protocol';

import {groupItems} from '../src/renderer/src/features/transcript/group-items.ts';
import {
  memoryProposalsIn,
  projectMemorySaves,
} from '../src/renderer/src/features/transcript/memory-proposals.ts';
import {
  emptyTranscript,
  reduce,
} from '../src/renderer/src/features/transcript/transcript-reducer.ts';

let seq = 0;
const ev = (e: object) => ({sessionId: 't1', seq: seq++, ...e}) as CoreEvent;
const usage = {inputTokens: 1, outputTokens: 1};

const call = (callId: string, proposal?: string) => [
  ev({type: 'tool.started', callId, tool: 'memory', input: {}}),
  ev({
    type: 'tool.finished',
    callId,
    ok: true,
    summary: 'Waiting for approval',
    output: 'Not saved yet',
    ...(proposal && {memoryProposal: {id: proposal}}),
  }),
];

test("a turn's memory proposals stay with it while it runs, once it ends and after a reload", () => {
  const running = [
    ev({type: 'turn.started', text: 'we ship on fridays', at: 1000}),
    ...call('c1', 'mp_1'),
    ...call('c2'),
    ...call('c3', 'mp_2'),
    // The same proposal answered to a second call is one card.
    ...call('c4', 'mp_1'),
  ];

  const open = reduce(emptyTranscript, {type: 'load', events: running});
  assert.deepEqual(memoryProposalsIn(groupItems(open.items)), ['mp_1', 'mp_2']);
  // Nothing waits on the user: the composer stays free.
  assert.ok(open.items.every(i => i.kind !== 'approval'));

  const events = [
    ...running,
    ev({type: 'assistant.delta', text: 'Proposed both.'}),
    ev({type: 'turn.finished', status: 'completed', usage, durationMs: 500}),
    ev({type: 'turn.started', text: 'thanks', at: 3000}),
    ev({type: 'assistant.delta', text: 'Any time.'}),
    ev({type: 'turn.finished', status: 'completed', usage, durationMs: 100}),
  ];

  // Loaded from the saved events, as after a reload: the calls are folded into the turn's work by now.
  const grouped = groupItems(
    reduce(emptyTranscript, {type: 'load', events}).items,
  );

  const ends = grouped.flatMap((g, i) => (g.kind === 'fork-point' ? [i] : []));

  assert.equal(grouped[1]?.kind, 'worked');
  assert.deepEqual(memoryProposalsIn(grouped.slice(0, ends[0])), [
    'mp_1',
    'mp_2',
  ]);

  assert.deepEqual(memoryProposalsIn(grouped.slice(ends[0])), []);
});

test("what a turn saved in a project's memory is one line per project, with the count", () => {
  const learned = (scope: MemoryLearned['scope'], projectName?: string) =>
    ({scope, projectName}) as MemoryLearned;

  const a = {kind: 'group', projectId: 'p', groupId: 'a'} as const;
  const b = {kind: 'group', projectId: 'p', groupId: 'b'} as const;

  assert.deepEqual(
    projectMemorySaves([
      learned(a, 'Launch'),
      learned({kind: 'user'}),
      learned(a, 'Launch'),
      learned({kind: 'project', projectId: 'p'}),
      learned(b),
      learned(a, 'Launch'),
    ]),
    [
      {scope: a, projectName: 'Launch', count: 3},
      {scope: b, projectName: undefined, count: 1},
    ],
  );

  assert.deepEqual(projectMemorySaves(), []);
});
