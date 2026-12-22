import assert from 'node:assert/strict';
import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import {tmpdir} from 'node:os';
import path from 'node:path';
import {test} from 'node:test';

import type {LanguageModelV4StreamPart} from '@ai-sdk/provider';
import type {ApprovalPolicy, CoreEvent} from '@n8n-werk/protocol';
import {LocalSandbox} from '@n8n-werk/sandbox';
import {simulateReadableStream} from 'ai';
import {MockLanguageModelV4} from 'ai/test';
import {z} from 'zod';

import {skillsForSession} from '../../src/control/capabilities/skills/skill-tools.ts';
import {
  ok,
  toolFromDef,
} from '../../src/control/capabilities/tools/define-tool.ts';
import {
  spillLargeOutput,
  TOOL_OUTPUT_DIR,
} from '../../src/execution/tool-output.ts';
import {Session} from '../../src/index.ts';

const usage = {
  inputTokens: {total: 10, noCache: 10, cacheRead: 0, cacheWrite: 0},
  outputTokens: {total: 5, text: 5, reasoning: 0},
};

function multiToolStep(calls: {id: string; toolName: string; input: object}[]) {
  const chunks: LanguageModelV4StreamPart[] = [
    ...calls.map(
      c =>
        ({
          type: 'tool-call',
          toolCallId: c.id,
          toolName: c.toolName,
          input: JSON.stringify(c.input),
        }) as const,
    ),
    {
      type: 'finish',
      usage,
      finishReason: {unified: 'tool-calls', raw: 'tool_use'},
    },
  ];

  return {stream: simulateReadableStream({chunks})};
}

function textStep(text: string) {
  const chunks: LanguageModelV4StreamPart[] = [
    {type: 'text-start', id: 't'},
    {type: 'text-delta', id: 't', delta: text},
    {type: 'text-end', id: 't'},
    {type: 'finish', usage, finishReason: {unified: 'stop', raw: 'end_turn'}},
  ];

  return {stream: simulateReadableStream({chunks})};
}

/** Creates a barrier that only resolves once `count` callers have entered concurrently (or rejects on timeout). */
function concurrencyBarrier(count: number, timeoutMs = 1500) {
  let active = 0;
  let maxActive = 0;
  let waiting = 0;
  const waiters: (() => void)[] = [];

  return {
    get maxActive() {
      return maxActive;
    },
    async enter() {
      active++;
      maxActive = Math.max(maxActive, active);
      waiting++;

      if (waiting >= count) {
        for (const w of waiters.splice(0)) w();
      } else {
        await new Promise<void>(resolve => {
          const t = setTimeout(resolve, timeoutMs);
          waiters.push(() => {
            clearTimeout(t);
            resolve();
          });
        });
      }

      active--;
    },
  };
}

test('predicate ToolPolicy.concurrent runs matching calls in parallel and non-matching calls serially', async () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'loop-pred-conc-'));
  const parallelBarrier = concurrencyBarrier(2, 500);
  const serialLog: string[] = [];

  const customTool = toolFromDef({
    description: 'Predicate concurrency test tool',
    schema: z.object({mode: z.enum(['read', 'write']), id: z.string()}),
    concurrent: input => input.mode === 'read',
    async run({mode, id}) {
      if (mode === 'read') {
        await parallelBarrier.enter();

        return ok(`read:${id}`, `read ${id}`);
      }

      serialLog.push(`start:${id}`);
      await new Promise(r => setTimeout(r, 30));
      serialLog.push(`end:${id}`);

      return ok(`write:${id}`, `write ${id}`);
    },
  });

  const model = new MockLanguageModelV4({
    doStream: [
      multiToolStep([
        {id: 'r1', toolName: 'custom_op', input: {mode: 'read', id: '1'}},
        {id: 'r2', toolName: 'custom_op', input: {mode: 'read', id: '2'}},
        {id: 'w1', toolName: 'custom_op', input: {mode: 'write', id: '1'}},
        {id: 'w2', toolName: 'custom_op', input: {mode: 'write', id: '2'}},
      ]),
      textStep('done'),
    ],
  });

  const session = new Session({
    model,
    policy: 'yolo',
    sandbox: new LocalSandbox({root: dir, isolation: 'none'}),
    tools: {custom_op: customTool},
    onEvent: () => {},
  });

  await session.handle({type: 'session.message', text: 'run'});

  assert.equal(
    parallelBarrier.maxActive,
    2,
    'predicate-true calls should run concurrently',
  );

  assert.deepEqual(
    serialLog,
    ['start:1', 'end:1', 'start:2', 'end:2'],
    'predicate-false calls should run serially',
  );
});

test('predicate ToolPolicy.concurrent falls back to serial if predicate throws', async () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'loop-pred-throw-'));
  const order: string[] = [];

  const throwingTool = toolFromDef({
    description: 'Throwing predicate tool',
    schema: z.object({id: z.string()}),
    concurrent: () => {
      throw new Error('boom');
    },
    async run({id}) {
      order.push(`start:${id}`);
      await new Promise(r => setTimeout(r, 25));
      order.push(`end:${id}`);

      return ok(id, id);
    },
  });

  const model = new MockLanguageModelV4({
    doStream: [
      multiToolStep([
        {id: 'c1', toolName: 'throw_op', input: {id: '1'}},
        {id: 'c2', toolName: 'throw_op', input: {id: '2'}},
      ]),
      textStep('done'),
    ],
  });

  const session = new Session({
    model,
    policy: 'yolo',
    sandbox: new LocalSandbox({root: dir, isolation: 'none'}),
    tools: {throw_op: throwingTool},
    onEvent: () => {},
  });

  await session.handle({type: 'session.message', text: 'run'});

  assert.deepEqual(order, ['start:1', 'end:1', 'start:2', 'end:2']);
});

test('call_tool runs read-only deferred MCP tools concurrently under auto, and serially under read-only', async () => {
  for (const policy of ['auto', 'read-only'] as ApprovalPolicy[]) {
    const dir = mkdtempSync(path.join(tmpdir(), `loop-mcp-conc-${policy}-`));
    const barrier = concurrencyBarrier(2, 200);
    const serialOrder: string[] = [];

    const readTool = toolFromDef({
      description: 'Read an issue',
      readOnly: true,
      schema: z.object({id: z.string()}),
      async run({id}) {
        serialOrder.push(`start:${id}`);

        if (policy === 'auto') {
          await barrier.enter();
        } else {
          await new Promise(r => setTimeout(r, 25));
        }

        serialOrder.push(`end:${id}`);

        return ok(`issue:${id}`, `issue ${id}`);
      },
    });

    const model = new MockLanguageModelV4({
      doStream: [
        multiToolStep([
          {
            id: 'c1',
            toolName: 'call_tool',
            input: {
              namespace: 'tracker',
              tool: 'get_issue',
              arguments: {id: '1'},
            },
          },
          {
            id: 'c2',
            toolName: 'call_tool',
            input: {
              namespace: 'tracker',
              tool: 'get_issue',
              arguments: {id: '2'},
            },
          },
        ]),
        textStep('done'),
      ],
    });

    const session: Session = new Session({
      model,
      policy,
      sandbox: new LocalSandbox({root: dir, isolation: 'none'}),
      loadTools: async () => ({
        tools: {},
        deferred: [
          {
            name: 'tracker',
            description: 'Issue tracker',
            tools: {get_issue: readTool},
          },
        ],
      }),
      onEvent: e => {
        if (e.type === 'approval.request') {
          void session.handle({
            type: 'approval.respond',
            requestId: e.requestId,
            decision: 'approve',
          });
        }
      },
    });

    await session.handle({type: 'session.message', text: 'fetch issues'});

    if (policy === 'auto') {
      assert.equal(
        barrier.maxActive,
        2,
        'read-only deferred tools should run in parallel under auto',
      );
    } else {
      assert.deepEqual(
        serialOrder,
        ['start:1', 'end:1', 'start:2', 'end:2'],
        'read-only deferred tools must run serially under read-only so approval cards do not race',
      );
    }
  }
});

test('call_tool falls back to serial when namespace is still loading or unresolved', async () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'loop-mcp-loading-'));
  const order: string[] = [];
  let finishLoading!: () => void;
  const loadingPromise = new Promise<void>(r => {
    finishLoading = r;
  });

  const readTool = toolFromDef({
    description: 'Read item',
    readOnly: true,
    schema: z.object({id: z.string()}),
    async run({id}) {
      order.push(`start:${id}`);
      await new Promise(r => setTimeout(r, 25));
      order.push(`end:${id}`);

      return ok(id, id);
    },
  });

  const model = new MockLanguageModelV4({
    doStream: [
      multiToolStep([
        {
          id: 'c1',
          toolName: 'call_tool',
          input: {namespace: 'slow', tool: 'read', arguments: {id: '1'}},
        },
        {
          id: 'c2',
          toolName: 'call_tool',
          input: {namespace: 'slow', tool: 'read', arguments: {id: '2'}},
        },
      ]),
      textStep('done'),
    ],
  });

  const nsTools: Record<string, typeof readTool> = {};
  const session = new Session({
    model,
    policy: 'auto',
    sandbox: new LocalSandbox({root: dir, isolation: 'none'}),
    onEvent: () => {},
    loadTools: async () => ({
      tools: {},
      deferred: [
        {
          name: 'slow',
          description: 'Slow namespace',
          tools: nsTools,
          ready: async () => {
            await loadingPromise;
            nsTools.read = readTool;
          },
        },
      ],
    }),
  });

  setTimeout(() => {
    finishLoading();
  }, 30);

  await session.handle({type: 'session.message', text: 'call slow'});

  assert.deepEqual(
    order,
    ['start:1', 'end:1', 'start:2', 'end:2'],
    'unresolved/loading namespace calls must run serially',
  );
});

test('read_file on spilled TOOL_OUTPUT_DIR files runs concurrently, while symlink escape stays blocked', async () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'loop-spill-conc-'));
  const outsideDir = mkdtempSync(path.join(tmpdir(), 'loop-outside-'));
  const secretFile = path.join(outsideDir, 'secret.txt');
  writeFileSync(secretFile, 'top-secret\n');

  // Create two real spilled files in TOOL_OUTPUT_DIR.
  const spillA = await spillLargeOutput('A'.repeat(50_000), {
    id: `conc-a-${Date.now()}`,
  });

  const spillB = await spillLargeOutput('B'.repeat(50_000), {
    id: `conc-b-${Date.now()}`,
  });

  const matchA = /saved at ([^\s:]+)/.exec(spillA);
  const matchB = /saved at ([^\s:]+)/.exec(spillB);
  assert.ok(matchA && matchB);
  const fileA = matchA[1]!;
  const fileB = matchB[1]!;

  // Create a symlink inside TOOL_OUTPUT_DIR pointing to a file outside the workspace.
  mkdirSync(TOOL_OUTPUT_DIR, {recursive: true});
  const symlinkPath = path.join(
    TOOL_OUTPUT_DIR,
    `escape-test-${Date.now()}.txt`,
  );

  symlinkSync(secretFile, symlinkPath);

  try {
    const events: CoreEvent[] = [];
    const approvalRequests: CoreEvent[] = [];

    const model = new MockLanguageModelV4({
      doStream: [
        multiToolStep([
          {id: 'r1', toolName: 'read_file', input: {path: fileA, limit: 1}},
          {id: 'r2', toolName: 'read_file', input: {path: fileB, limit: 1}},
        ]),
        multiToolStep([
          {
            id: 'r3',
            toolName: 'read_file',
            input: {path: symlinkPath, limit: 1},
          },
        ]),
        textStep('done'),
      ],
    });

    const session: Session = new Session({
      model,
      policy: 'ask',
      sandbox: new LocalSandbox({root: dir, isolation: 'none'}),
      onEvent: e => {
        events.push(e);

        if (e.type === 'approval.request') {
          approvalRequests.push(e);
          void session.handle({
            type: 'approval.respond',
            requestId: e.requestId,
            decision: 'reject',
          });
        }
      },
    });

    await session.handle({type: 'session.message', text: 'read spills'});

    // Verify r1 and r2 overlapped (both tool.started before both tool.finished) and asked no approvals.
    const r1Start = events.findIndex(
      e => e.type === 'tool.started' && e.callId === 'r1',
    );

    const r2Start = events.findIndex(
      e => e.type === 'tool.started' && e.callId === 'r2',
    );

    const r1End = events.findIndex(
      e => e.type === 'tool.finished' && e.callId === 'r1',
    );

    assert.ok(r1Start !== -1 && r2Start !== -1 && r1End !== -1);
    assert.ok(
      r2Start < r1End,
      'both spilled read_file calls should start before the first finishes (concurrent)',
    );

    // Symlink escape MUST have triggered an approval request (and been rejected).
    assert.equal(
      approvalRequests.length,
      1,
      'symlink inside TOOL_OUTPUT_DIR pointing outside must still require approval',
    );

    const r3Finished = events.find(
      e => e.type === 'tool.finished' && e.callId === 'r3',
    );

    assert.ok(r3Finished && r3Finished.type === 'tool.finished');
    assert.equal(r3Finished.ok, false);
    assert.ok(!('startedAt' in r3Finished) && !('finishedAt' in r3Finished));
  } finally {
    rmSync(symlinkPath, {force: true});
    rmSync(fileA, {force: true});
    rmSync(fileB, {force: true});
  }
});

test('load_skill is marked concurrent', async () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'loop-skill-conc-'));
  const provider = await skillsForSession([dir]);

  assert.equal(provider.tools?.load_skill?.policy.concurrent, true);
});

test('disjoint file writes run concurrently under auto/yolo, while same-file writes and ask-policy writes stay serial', async () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'loop-write-conc-'));
  writeFileSync(path.join(dir, 'a.txt'), 'hello A\n');
  writeFileSync(path.join(dir, 'b.txt'), 'hello B\n');

  const events: CoreEvent[] = [];
  const base = new LocalSandbox({root: dir, isolation: 'none'});
  const writeBarrier = concurrencyBarrier(2, 500);
  const sameFileLog: string[] = [];

  // Wrap writeFile to detect overlap on disjoint paths and record order on same-file writes.
  const sandbox: typeof base = Object.assign(
    Object.create(Object.getPrototypeOf(base)),
    base,
    {
      async writeFile(p: string, content: string) {
        if (p === 'a.txt' || p === 'b.txt') {
          await writeBarrier.enter();
        } else if (p === 'c.txt') {
          sameFileLog.push(`start:${content.trim()}`);
          await new Promise(r => setTimeout(r, 25));
          sameFileLog.push(`end:${content.trim()}`);
        }

        return base.writeFile(p, content);
      },
    },
  );

  const model = new MockLanguageModelV4({
    doStream: [
      multiToolStep([
        {
          id: 'e1',
          toolName: 'edit_file',
          input: {path: 'a.txt', old_string: 'hello A', new_string: 'hi A'},
        },
        {
          id: 'e2',
          toolName: 'edit_file',
          input: {path: 'b.txt', old_string: 'hello B', new_string: 'hi B'},
        },
        {
          id: 'w1',
          toolName: 'write_file',
          input: {path: 'c.txt', content: 'first\n'},
        },
        {
          id: 'w2',
          toolName: 'edit_file',
          input: {path: 'c.txt', old_string: 'first', new_string: 'second'},
        },
      ]),
      textStep('done'),
    ],
  });

  const session = new Session({
    model,
    policy: 'auto',
    sandbox,
    onEvent: e => events.push(e),
  });

  await session.handle({type: 'session.message', text: 'edit files'});

  assert.equal(
    writeBarrier.maxActive,
    2,
    'disjoint edit_file calls on a.txt and b.txt should run concurrently',
  );

  assert.deepEqual(
    sameFileLog,
    ['start:first', 'end:first', 'start:second', 'end:second'],
    'writes targeting the same file must serialize so the second sees the first',
  );

  const w2Finished = events.find(
    e => e.type === 'tool.finished' && e.callId === 'w2',
  );

  assert.ok(w2Finished && w2Finished.type === 'tool.finished');
  assert.equal(w2Finished.ok, true);

  // Under `ask`, disjoint writes must run serially so approvals are asked one at a time.
  let openApprovals = 0;
  let maxOpenApprovals = 0;

  const askModel = new MockLanguageModelV4({
    doStream: [
      multiToolStep([
        {
          id: 'a1',
          toolName: 'write_file',
          input: {path: 'x.txt', content: 'x'},
        },
        {
          id: 'a2',
          toolName: 'write_file',
          input: {path: 'y.txt', content: 'y'},
        },
      ]),
      textStep('done'),
    ],
  });

  const askSession: Session = new Session({
    model: askModel,
    policy: 'ask',
    sandbox: new LocalSandbox({root: dir, isolation: 'none'}),
    onEvent: e => {
      if (e.type === 'approval.request') {
        openApprovals++;
        maxOpenApprovals = Math.max(maxOpenApprovals, openApprovals);
        setTimeout(() => {
          openApprovals--;
          void askSession.handle({
            type: 'approval.respond',
            requestId: e.requestId,
            decision: 'approve',
          });
        }, 20);
      }
    },
  });

  await askSession.handle({type: 'session.message', text: 'write two files'});
  assert.equal(
    maxOpenApprovals,
    1,
    'ask-policy writes must run serially so approval prompts never overlap',
  );
});

test('a read_file and a write_file on the same path do not overlap, while disjoint read + write do', async () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'loop-rw-conc-'));
  writeFileSync(path.join(dir, 'same.txt'), 'before\n');
  writeFileSync(path.join(dir, 'other.txt'), 'other\n');

  const events: CoreEvent[] = [];
  const model = new MockLanguageModelV4({
    doStream: [
      multiToolStep([
        {
          id: 'w',
          toolName: 'write_file',
          input: {path: 'same.txt', content: 'after\n'},
        },
        {
          id: 'r-other',
          toolName: 'read_file',
          input: {path: 'other.txt'},
        },
        {
          id: 'r-same',
          toolName: 'read_file',
          input: {path: 'same.txt'},
        },
      ]),
      textStep('done'),
    ],
  });

  const session = new Session({
    model,
    policy: 'yolo',
    sandbox: new LocalSandbox({root: dir, isolation: 'none'}),
    onEvent: e => events.push(e),
  });

  await session.handle({type: 'session.message', text: 'write then read'});

  const wEnd = events.findIndex(
    e => e.type === 'tool.finished' && e.callId === 'w',
  );

  const rOtherStart = events.findIndex(
    e => e.type === 'tool.started' && e.callId === 'r-other',
  );

  const rSameStart = events.findIndex(
    e => e.type === 'tool.started' && e.callId === 'r-same',
  );

  const rSameEnd = events.find(
    e => e.type === 'tool.finished' && e.callId === 'r-same',
  );

  assert.ok(rOtherStart < wEnd, 'disjoint read_file should batch with write');
  assert.ok(
    rSameStart > wEnd,
    'read_file on the same path as an earlier write must wait for the write',
  );

  assert.ok(rSameEnd && rSameEnd.type === 'tool.finished');
  assert.match(rSameEnd.output ?? '', /after/);
});

test('edits differing only by case serialize on case-insensitive filesystems without losing updates', async t => {
  if (process.platform !== 'darwin' && process.platform !== 'win32') {
    t.skip('case-insensitive filesystem check applies on darwin/win32');

    return;
  }

  const dir = mkdtempSync(path.join(tmpdir(), 'loop-case-conc-'));
  writeFileSync(path.join(dir, 'case.txt'), 'line1\nline2\n');

  const base = new LocalSandbox({root: dir, isolation: 'none'});
  let active = 0;
  let maxActive = 0;

  const sandbox: typeof base = Object.assign(
    Object.create(Object.getPrototypeOf(base)),
    base,
    {
      async writeFile(p: string, content: string) {
        active++;
        maxActive = Math.max(maxActive, active);
        await new Promise(r => setTimeout(r, 30));

        try {
          return await base.writeFile(p, content);
        } finally {
          active--;
        }
      },
    },
  );

  const model = new MockLanguageModelV4({
    doStream: [
      multiToolStep([
        {
          id: 'w-lower',
          toolName: 'edit_file',
          input: {path: 'case.txt', old_string: 'line1', new_string: 'LINE1'},
        },
        {
          id: 'w-upper',
          toolName: 'edit_file',
          input: {path: 'CASE.txt', old_string: 'line2', new_string: 'LINE2'},
        },
      ]),
      textStep('done'),
    ],
  });

  const session = new Session({
    model,
    policy: 'auto',
    sandbox,
    onEvent: () => {},
  });

  await session.handle({type: 'session.message', text: 'edit both cases'});

  assert.equal(
    maxActive,
    1,
    'edits to case.txt and CASE.txt must serialize on case-insensitive filesystems',
  );

  assert.equal(
    readFileSync(path.join(dir, 'case.txt'), 'utf8'),
    'LINE1\nLINE2\n',
    'both edits must be preserved without lost-update clobbering',
  );
});

test('write_file targeting TOOL_OUTPUT_DIR runs serially and never overlaps another write while asking approval', async () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'loop-toolout-write-'));
  const probePath = path.join(TOOL_OUTPUT_DIR, `probe-${Date.now()}.txt`);
  mkdirSync(TOOL_OUTPUT_DIR, {recursive: true});

  try {
    const events: CoreEvent[] = [];
    const approvalRequests: CoreEvent[] = [];

    const model = new MockLanguageModelV4({
      doStream: [
        multiToolStep([
          {
            id: 'w-out',
            toolName: 'write_file',
            input: {path: probePath, content: 'probe\n'},
          },
          {
            id: 'w-in',
            toolName: 'write_file',
            input: {path: 'e.txt', content: 'inside\n'},
          },
        ]),
        textStep('done'),
      ],
    });

    const session: Session = new Session({
      model,
      policy: 'auto',
      sandbox: new LocalSandbox({root: dir, isolation: 'none'}),
      onEvent: e => {
        events.push(e);

        if (e.type === 'approval.request') {
          approvalRequests.push(e);
          setTimeout(() => {
            void session.handle({
              type: 'approval.respond',
              requestId: e.requestId,
              decision: 'reject',
            });
          }, 25);
        }
      },
    });

    await session.handle({type: 'session.message', text: 'write outside + in'});

    assert.equal(
      approvalRequests.length,
      1,
      'write_file into TOOL_OUTPUT_DIR must request external approval',
    );

    const wOutEnd = events.findIndex(
      e => e.type === 'tool.finished' && e.callId === 'w-out',
    );

    const wInStart = events.findIndex(
      e => e.type === 'tool.started' && e.callId === 'w-in',
    );

    assert.ok(wOutEnd !== -1 && wInStart !== -1);
    assert.ok(
      wInStart > wOutEnd,
      'write_file targeting TOOL_OUTPUT_DIR must run serially, not in the same batch as e.txt',
    );
  } finally {
    rmSync(probePath, {force: true});
  }
});
