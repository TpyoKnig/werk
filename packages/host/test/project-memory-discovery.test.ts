import assert from 'node:assert/strict';
import {test} from 'node:test';

import type {DiscoverResult} from '@n8n-werk/core';

import type {AppContext} from '../src/app-context.ts';
import {
  DISCOVER_BATCH_CHARS,
  DISCOVER_MAX_CANDIDATES,
  DISCOVER_MAX_THREADS,
  DISCOVER_THREAD_CHARS,
  nearlySame,
  projectMemoryDiscoveryHandlers,
} from '../src/issues/project-memory-discovery.ts';

type Reply =
  | DiscoverResult
  | Error
  | ((signal?: AbortSignal) => Promise<DiscoverResult>);

interface Call {
  threads: {id: string; title: string; text: string}[];
  noted: {id: string; text: string}[];
  known: string[];
  max: number;
}

const talk = (user: string, answer: string) => [
  {type: 'turn.started', text: user},
  {type: 'assistant.delta', text: answer},
  {type: 'turn.finished', status: 'completed'},
];

function fixture(
  opts: {more?: object[]; events?: Record<string, object[]>} = {},
) {
  const base = {projectId: 'p', workspaceGroupId: 'g', title: 'Planning'};
  const threads: Record<string, unknown>[] = [
    {...base, id: 'old', title: 'Old plan', updatedAt: 10},
    {...base, id: 'new', title: 'New plan', updatedAt: 30},
    {
      ...base,
      id: 'tree',
      title: 'In a worktree',
      updatedAt: 20,
      worktreeId: 'tree',
      workspaceGroupId: undefined,
    },
    {
      ...base,
      id: 'orch',
      title: 'Orchestrator',
      updatedAt: 5,
      orchestratorGroupId: 'g',
    },
    {...base, id: 'silent', title: 'Never answered', updatedAt: 40},
    // None of these may be read.
    {...base, id: 'elsewhere', projectId: 'other', updatedAt: 50},
    {...base, id: 'other-group', workspaceGroupId: 'h', updatedAt: 50},
    {...base, id: 'other-tree', worktreeId: 'tree-h', updatedAt: 50},
    {...base, id: 'other-orch', orchestratorGroupId: 'h', updatedAt: 50},
    {...base, id: 'no-project', workspaceGroupId: undefined, updatedAt: 50},
    {...base, id: 'archived', archivedAt: 1, updatedAt: 50},
    {
      ...base,
      id: 'archived-orch',
      orchestratorGroupId: 'g',
      archivedAt: 1,
      updatedAt: 50,
    },
    {...base, id: 'private', privateTo: 'someone', updatedAt: 50},
    {...base, id: 'automation', automationId: 'job', updatedAt: 50},
    {...base, id: 'bot', fromBot: 'b', updatedAt: 50},
    {...base, id: 'review', reviewOf: 'old', updatedAt: 50},
    {...base, id: 'hidden', updatedAt: 50},
    ...((opts.more ?? []) as Record<string, unknown>[]),
  ];

  const project = {
    id: 'p',
    sources: [],
    memoryOff: false,
    groups: [
      {id: 'g', name: 'Alpha', worktreeIds: ['tree']},
      {id: 'h', name: 'Beta', worktreeIds: ['tree-h']},
      {id: 'e', name: 'Empty', worktreeIds: []},
    ],
    worktrees: [{id: 'tree'}, {id: 'tree-h'}],
  };

  const events: Record<string, object[]> = {
    silent: [{type: 'turn.started', text: 'Anyone there?'}],
    old: [
      {
        type: 'turn.started',
        text: 'We ship on Fridays.',
        attachments: [{text: 'ATTACHED'}],
      },
      {type: 'reasoning.delta', text: 'THINKING'},
      {type: 'assistant.delta', text: 'Let me look. BEFORE-TOOL'},
      {type: 'tool.started', input: 'TOOL-INPUT'},
      {type: 'tool.finished', output: 'TOOL-OUTPUT'},
      {type: 'assistant.delta', text: 'Noted: Friday '},
      {type: 'assistant.delta', text: 'releases.\n```ts\nconst CODE = 1;\n```'},
      {type: 'turn.finished', status: 'completed'},
      {type: 'turn.started', text: 'APP-WRITTEN', intent: {kind: 'commit'}},
      {type: 'assistant.delta', text: 'Committed.'},
      {type: 'turn.finished', status: 'completed'},
      {type: 'turn.steered', text: 'the key is saved-credential'},
      {type: 'turn.replied', text: 'Understood.'},
    ],
    ...opts.events,
  };

  const flags = {projects: true};
  const reads: string[] = [];
  const pushes: unknown[][] = [];
  const calls: Call[] = [];
  const replies: Reply[] = [];
  let seq = 0;
  const entries: {
    id: string;
    scope: object;
    text: string;
    source?: string;
    origin?: string;
    actor?: string;
    status: string;
  }[] = [];

  const proposals: {
    id: string;
    scope: object;
    status: string;
    change: object;
    source: string;
    rejectedBecause?: string;
  }[] = [];

  let model: object | undefined = {model: 'fake'};
  const same = (a: object, b: object) =>
    JSON.stringify(a) === JSON.stringify(b);

  const ctx = {
    settings: {
      featureFlag: (name: 'projects') => flags[name],
      secretValues: () => ['saved-credential'],
    },
    mcp: {},
    telemetry: {track() {}},
    events: {push: (...args: unknown[]) => pushes.push(args)},
    cloudHidden: ({id}: {id: string}) => id === 'hidden',
    runtime: () => {
      if (!model) throw new Error('No model');

      return {memoryModel: model};
    },
    store: {
      project: (id: string) => (id === 'p' ? project : undefined),
      thread: (id: string) => threads.find(t => t.id === id),
      get threads() {
        return threads;
      },
    },
    threads: {
      status: () => 'idle',
      peekEvents: async (id: string) => {
        reads.push(id);

        return events[id] ?? talk('Question for ' + id, 'Answer in ' + id);
      },
    },
    memory: {
      find: async ({scopes, all}: {scopes: object[]; all?: boolean}) =>
        entries.filter(
          e =>
            scopes.some(s => same(s, e.scope)) &&
            (all || e.status === 'active'),
        ),
      proposals: async (scopes?: object[], status = 'pending') =>
        proposals.filter(
          p =>
            p.status === status &&
            (!scopes || scopes.some(s => same(s, p.scope))),
        ),
      propose: async (input: {
        scope: object;
        change: object;
        source: string;
      }) => {
        const made = {...input, id: `mp_${++seq}`, status: 'pending'};
        proposals.push(made);

        return made;
      },
      reject: async (id: string, because?: string) => {
        const p = proposals.find(p => p.id === id)!;
        p.status = 'rejected';
        if (because) p.rejectedBecause = because;
      },
      apply: async (
        scope: object,
        change: {fields: {text: string}},
        actor: string,
        _reason?: string,
        source?: string,
        origin?: string,
      ) => {
        if (change.fields.text.includes('sk-secret')) {
          const error = new Error('Not saved: secret');
          error.name = 'MemorySecretError';

          throw error;
        }

        const entry = {
          id: `e${++seq}`,
          scope,
          text: change.fields.text,
          actor,
          source,
          origin,
          status: 'active',
        };

        entries.push(entry);

        return entry;
      },
    },
  } as unknown as AppContext;

  const api = projectMemoryDiscoveryHandlers(ctx, async input => {
    calls.push({
      threads: input.threads.map(t => ({...t})),
      noted: [...(input.noted ?? [])],
      known: [...(input.known ?? [])],
      max: input.max,
    });

    const reply = replies.shift() ?? {facts: [], reversed: []};
    if (reply instanceof Error) throw reply;

    return typeof reply === 'function' ? reply(input.signal) : reply;
  });

  return {
    api,
    threads,
    project,
    flags,
    reads,
    pushes,
    calls,
    replies,
    entries,
    proposals,
    scope: {kind: 'group', projectId: 'p', groupId: 'g'},
    noModel: () => (model = undefined),
  };
}

const facts = (...list: [string, string, string?][]): DiscoverResult => ({
  facts: list.map(([text, thread, reversedBy]) => ({
    text,
    thread,
    ...(reversedBy && {reversedBy}),
  })),
  reversed: [],
});

test("only the project's visible threads and its Orchestrator are read, oldest first for the model", async () => {
  const f = fixture();
  const result = await f.api.discoverProjectMemory('p', 'g');

  // Newest first, the unanswered one included in the reading but not in the review.
  assert.deepEqual(f.reads, ['silent', 'new', 'tree', 'old', 'orch']);
  assert.equal(result.threads, 4);
  assert.equal(f.calls.length, 1);
  assert.deepEqual(
    f.calls[0]!.threads.map(t => [t.id, t.title]),
    [
      ['t1', 'Orchestrator'],
      ['t2', 'Old plan'],
      ['t3', 'In a worktree'],
      ['t4', 'New plan'],
    ],
  );

  assert.deepEqual(result.candidates, []);
  assert.deepEqual(f.pushes.at(-1), [
    'projectMemoryDiscoveryProgress',
    {projectId: 'p', groupId: 'g', done: 4, total: 4},
  ]);

  assert.deepEqual(f.entries, []);
  assert.deepEqual(f.proposals, []);
});

test('the model sees user messages and final answers only, without secrets, code or tool payloads', async () => {
  const f = fixture();
  await f.api.discoverProjectMemory('p', 'g');
  const text = f.calls[0]!.threads[1]!.text;

  assert.equal(
    text,
    [
      'User: We ship on Fridays.',
      'Assistant: Noted: Friday releases.\n[code]',
      'Assistant: Committed.',
      'User: [redacted]',
      'Assistant: Understood.',
    ].join('\n'),
  );
});

test('candidates carry their thread, and a reversal only by a later thread of the project', async () => {
  const f = fixture();
  f.replies.push(
    facts(
      ['We ship on Fridays.', 't2', 't4'],
      ['Rollbacks need a second approver.', 'T3'],
      ['QA signs off by Thursday noon.', 't4', 't2'],
      ['From nowhere.', 't9'],
      ['From another project.', 'elsewhere'],
    ),
  );

  const {candidates} = await f.api.discoverProjectMemory('p', 'g');
  assert.deepEqual(candidates, [
    {
      id: 'c3',
      text: 'QA signs off by Thursday noon.',
      threadId: 'new',
      threadTitle: 'New plan',
      at: 30,
    },
    {
      id: 'c2',
      text: 'Rollbacks need a second approver.',
      threadId: 'tree',
      threadTitle: 'In a worktree',
      at: 20,
    },
    {
      id: 'c1',
      text: 'We ship on Fridays.',
      threadId: 'old',
      threadTitle: 'Old plan',
      at: 10,
      reversedBy: {threadId: 'new', threadTitle: 'New plan'},
    },
  ]);
});

test('what memory has, what waits, what was dismissed and near copies are dropped', async () => {
  const f = fixture();
  const other = {kind: 'group', projectId: 'p', groupId: 'h'};
  const add = (text: string) => ({
    kind: 'add',
    fields: {text, confidence: 'inferred'},
  });

  f.entries.push(
    {id: 'a', scope: f.scope, text: 'We ship on Fridays', status: 'active'},
    {id: 'b', scope: f.scope, text: 'Archived fact.', status: 'stale'},
    {id: 'c', scope: other, text: 'Only in Beta.', status: 'active'},
  );

  f.proposals.push(
    {
      id: 'p1',
      scope: f.scope,
      status: 'pending',
      change: add('Waiting on a card.'),
      source: 'thread:old',
    },
    {
      id: 'p2',
      scope: f.scope,
      status: 'rejected',
      change: add('Dismissed before.'),
      source: 'thread:old',
    },
    // Turned down for the user, not by them: may be suggested again.
    {
      id: 'p3',
      scope: f.scope,
      status: 'rejected',
      change: add('Thread left.'),
      source: 'thread:old',
      rejectedBecause: 'moved',
    },
    {
      id: 'p4',
      scope: other,
      status: 'rejected',
      change: add('Dismissed in Beta.'),
      source: 'thread:x',
    },
  );

  f.replies.push(
    facts(
      ['  we ship on  FRIDAYS! ', 't2'],
      ['Archived fact', 't2'],
      ['Waiting on a card', 't2'],
      ['Dismissed before.', 't2'],
      ['Thread left.', 't2'],
      ['Only in Beta.', 't2'],
      ['Dismissed in Beta.', 't2'],
      ['The billing service owns all invoice numbers.', 't3'],
      ['The billing service owns all the invoice numbers', 't4'],
      ['The token is saved-credential.', 't4'],
    ),
  );

  const {candidates} = await f.api.discoverProjectMemory('p', 'g');
  assert.deepEqual(candidates.map(c => c.text).sort(), [
    'Dismissed in Beta.',
    'Only in Beta.',
    'The billing service owns all invoice numbers.',
    'Thread left.',
  ]);

  assert.deepEqual(f.calls[0]!.known, [
    'We ship on Fridays',
    'Archived fact.',
    'Waiting on a card.',
    'Dismissed before.',
  ]);

  assert.ok(nearlySame('Ship on Fridays.', 'ship on  fridays'));
  assert.ok(!nearlySame('We deploy on Fridays', 'We never deploy on Fridays'));
});

test('a long project is reviewed in bounded batches, with reversals carried across them', async () => {
  const more = Array.from({length: 40}, (_, i) => ({
    projectId: 'p',
    workspaceGroupId: 'g',
    id: `long-${i}`,
    title: `Long ${i}`,
    updatedAt: 100 + i,
  }));

  const long = [
    ...talk('Start here. ' + 'a'.repeat(900), 'b'.repeat(4000)),
    ...talk('c'.repeat(3000), 'd'.repeat(1400)),
    ...talk('e'.repeat(1400), 'The end.'),
  ];

  const f = fixture({
    more,
    events: Object.fromEntries(more.map(t => [t.id, long])),
  });

  f.replies.push(
    facts(['We ship on Fridays.', 't1']),
    {
      facts: [{text: 'We ship on Mondays now.', thread: 't6'}],
      reversed: [{id: 'c1', thread: 't6'}],
    },
    // Garbage from one batch does not stop the others.
    {facts: [], reversed: [{id: 'c9', thread: 't1'}]},
  );

  const result = await f.api.discoverProjectMemory('p', 'g');
  assert.equal(result.threads, DISCOVER_MAX_THREADS);
  assert.equal(result.truncated, true);
  assert.equal(f.reads.length, DISCOVER_MAX_THREADS);
  assert.ok(f.reads.every(id => id.startsWith('long-')));
  // 30 threads at about their budget, four to a call.
  assert.equal(f.calls.length, 8);

  for (const call of f.calls) {
    assert.ok(
      call.threads.reduce((n, t) => n + t.text.length, 0) <=
        DISCOVER_BATCH_CHARS,
    );

    for (const t of call.threads) {
      assert.ok(t.text.length <= DISCOVER_THREAD_CHARS);
      assert.match(t.text, /^User: Start here\. a+\n\[…\]\n/);
      assert.match(t.text, /Assistant: The end\.$/);
    }
  }

  assert.deepEqual(f.calls[1]!.noted, [
    {id: 'c1', text: 'We ship on Fridays.'},
  ]);

  assert.deepEqual(
    result.candidates.map(c => [c.text, c.threadId, c.reversedBy?.threadId]),
    [
      ['We ship on Mondays now.', 'long-15', undefined],
      ['We ship on Fridays.', 'long-10', 'long-15'],
    ],
  );

  assert.deepEqual(
    f.pushes.map(p => (p[1] as {done: number}).done),
    [0, 4, 8, 12, 16, 20, 24, 28, 30],
  );
});

test('candidates are capped, and the review stops asking once it has enough', async () => {
  const more = Array.from({length: 12}, (_, i) => ({
    projectId: 'p',
    workspaceGroupId: 'g',
    id: `long-${i}`,
    title: `Long ${i}`,
    updatedAt: 100 + i,
  }));

  const f = fixture({
    more,
    events: Object.fromEntries(
      more.map(t => [
        t.id,
        talk('x'.repeat(1400), 'y'.repeat(1400)).concat(
          talk('z'.repeat(1400), 'w'.repeat(1400)),
        ),
      ]),
    ),
  });

  const words = [
    'alpha',
    'bravo',
    'charlie',
    'delta',
    'echo',
    'foxtrot',
    'golf',
    'hotel',
    'india',
    'juliet',
  ];

  let n = 0;
  const batch = () =>
    facts(
      ...Array.from({length: 10}, (): [string, string] => [
        `Service ${words[n % 10]} owns table number ${n++}.`,
        't1',
      ]),
    );

  f.replies.push(batch(), batch(), {
    facts: [],
    reversed: [{id: 'c1', thread: 't16'}],
  });

  const result = await f.api.discoverProjectMemory('p', 'g');
  assert.equal(result.candidates.length, DISCOVER_MAX_CANDIDATES);
  assert.equal(result.truncated, true);
  assert.equal(result.threads, 16);
  assert.deepEqual(
    f.calls.map(c => c.max),
    [8, 8, 0],
  );

  // A reversal discovered in a later batch scanned with max: 0 still marks the earlier candidate.
  const c1 = result.candidates.find(c => c.id === 'c1');
  assert.ok(c1?.reversedBy);
});

test('guards: no project, unknown project, memory off, Projects off', async () => {
  const f = fixture();
  const all = [
    () => f.api.discoverProjectMemory('p', 'default'),
    () =>
      f.api.saveDiscoveredMemory('p', 'default', [
        {text: 'x', threadId: 'old'},
      ]),
    () =>
      f.api.dismissDiscoveredMemory('p', 'default', [
        {text: 'x', threadId: 'old'},
      ]),
  ];

  for (const call of all)
    await assert.rejects(async () => call(), /No project/);
  await assert.rejects(
    async () => f.api.discoverProjectMemory('p', 'gone'),
    /Project not found/,
  );

  await assert.rejects(
    async () => f.api.discoverProjectMemory('nope', 'g'),
    /Workspace not found/,
  );

  f.project.memoryOff = true;
  const scoped = [
    () => f.api.discoverProjectMemory('p', 'g'),
    () => f.api.saveDiscoveredMemory('p', 'g', [{text: 'x', threadId: 'old'}]),
    () =>
      f.api.dismissDiscoveredMemory('p', 'g', [{text: 'x', threadId: 'old'}]),
  ];

  for (const call of scoped)
    await assert.rejects(async () => call(), /Memory is turned off/);
  f.project.memoryOff = false;
  f.flags.projects = false;
  for (const call of scoped)
    await assert.rejects(async () => call(), /Projects is turned off/);

  assert.deepEqual(f.reads, []);
  assert.deepEqual(f.calls, []);
  assert.deepEqual(f.entries, []);
  assert.deepEqual(f.proposals, []);
});

test('no model, and a model that fails, are said clearly', async () => {
  const f = fixture();
  f.replies.push(new Error('401 invalid x-api-key'));
  await assert.rejects(
    async () => f.api.discoverProjectMemory('p', 'g'),
    /The threads could not be reviewed: 401 invalid x-api-key/,
  );

  f.noModel();
  await assert.rejects(
    async () => f.api.discoverProjectMemory('p', 'g'),
    /No model is available/,
  );

  assert.equal(f.calls.length, 1);
});

test('a project without answered threads asks no model', async () => {
  const f = fixture();
  f.noModel();
  assert.deepEqual(await f.api.discoverProjectMemory('p', 'e'), {
    candidates: [],
    threads: 0,
  });

  assert.deepEqual(f.calls, []);
});

test('cancelling stops the running review and returns nothing', async () => {
  const f = fixture();
  let stopped = false;
  f.replies.push(
    signal =>
      new Promise((_, reject) => {
        signal?.addEventListener('abort', () => {
          stopped = true;
          reject(new Error('aborted'));
        });
      }),
  );

  const run = f.api.discoverProjectMemory('p', 'g');
  await new Promise(resolve => setTimeout(resolve, 5));
  await f.api.cancelProjectDiscovery('p', 'g');
  assert.deepEqual(await run, {candidates: [], threads: 0, cancelled: true});
  assert.ok(stopped);
  assert.deepEqual(f.entries, []);
  assert.deepEqual(f.proposals, []);

  // A second review of the same project stops the first; another project's is left alone.
  f.replies.push(
    signal =>
      new Promise((_, reject) =>
        signal?.addEventListener('abort', () => reject(new Error('aborted'))),
      ),
    facts(['Rollbacks need a second approver.', 't2']),
  );

  const first = f.api.discoverProjectMemory('p', 'g');
  await new Promise(resolve => setTimeout(resolve, 5));
  await f.api.cancelProjectDiscovery('p', 'h');
  const second = await f.api.discoverProjectMemory('p', 'g');
  assert.equal((await first).cancelled, true);
  assert.equal(second.candidates.length, 1);
});

test('saving keeps what the user picked, from threads still in the project, once', async () => {
  const f = fixture();
  f.entries.push({
    id: 'a',
    scope: f.scope,
    text: 'We ship on Fridays.',
    status: 'active',
  });

  const result = await f.api.saveDiscoveredMemory('p', 'g', [
    {text: 'Rollbacks need a second approver.', threadId: 'tree'},
    {text: 'rollbacks need a second approver', threadId: 'old'},
    {text: 'We ship on fridays', threadId: 'old'},
    {text: 'From the Orchestrator.', threadId: 'orch'},
    {text: 'From Beta.', threadId: 'other-group'},
    {text: 'From another workspace.', threadId: 'elsewhere'},
    {text: 'From an archived thread.', threadId: 'archived'},
    {text: 'From a private thread.', threadId: 'private'},
    {text: 'From nowhere.', threadId: 'missing'},
    {text: 'The key is sk-secret.', threadId: 'old'},
  ]);

  assert.deepEqual(result, {saved: 2, skipped: 8});
  assert.deepEqual(
    f.entries.slice(1).map(e => [e.text, e.scope, e.actor, e.source, e.origin]),
    [
      [
        'Rollbacks need a second approver.',
        f.scope,
        'user',
        'thread:tree',
        'agent',
      ],
      ['From the Orchestrator.', f.scope, 'user', 'thread:orch', 'agent'],
    ],
  );

  // A thread that left the project since the review is refused.
  f.threads.find(t => t.id === 'new')!.workspaceGroupId = 'h';
  assert.deepEqual(
    await f.api.saveDiscoveredMemory('p', 'g', [
      {text: 'Moved away.', threadId: 'new'},
    ]),
    {saved: 0, skipped: 1},
  );
});

test('what the user left out is not suggested again, and what they kept neither', async () => {
  const f = fixture();
  const reply = () =>
    facts(
      ['Rollbacks need a second approver.', 't2'],
      ['QA signs off by Thursday noon.', 't3'],
      ['We ship on Fridays.', 't4'],
    );

  f.replies.push(reply(), reply(), reply());
  const first = await f.api.discoverProjectMemory('p', 'g');
  assert.equal(first.candidates.length, 3);

  // Closing the dialog saves nothing, so all three come back.
  assert.equal(
    (await f.api.discoverProjectMemory('p', 'g')).candidates.length,
    3,
  );

  await f.api.saveDiscoveredMemory('p', 'g', [
    {text: 'Rollbacks need a second approver.', threadId: 'old'},
    {text: 'QA signs off by Thursday noon.', threadId: 'tree'},
  ]);

  assert.deepEqual(
    await f.api.dismissDiscoveredMemory('p', 'g', [
      {text: 'We ship on Fridays.', threadId: 'new'},
      {text: 'we ship on fridays', threadId: 'new'},
      {text: 'Rollbacks need a second approver.', threadId: 'old'},
    ]),
    {dismissed: 1},
  );

  assert.deepEqual(
    f.proposals.map(p => [p.status, p.source, p.rejectedBecause, p.scope]),
    [['rejected', 'thread:new', undefined, f.scope]],
  );

  assert.deepEqual(
    (await f.api.discoverProjectMemory('p', 'g')).candidates,
    [],
  );

  assert.equal(f.entries.length, 2);
});
