import assert from 'node:assert/strict';
import {test} from 'node:test';

import {
  type MemoryChange,
  type MemoryEntry,
  type MemoryProposal,
  type MemoryScope,
  type MemoryProposalInput,
  type MemoryStore,
  memoryScopeKey,
  memoryWriter,
  normalizeMemoryText,
  sameMemoryProposal,
} from '@n8n-werk/protocol';

import {
  memoryLine,
  memoryTools,
  parseDream,
  parseDurable,
  renderMemory,
} from '../../src/index.ts';
import {parseOutput} from '../../src/intelligence/memory/index.ts';
import {recallNote} from '../../src/intelligence/memory/recall.ts';

const entry = (id: string, text: string, topic = 'general'): MemoryEntry => ({
  id,
  text,
  topic,
  scope: {kind: 'repo', remote: 'github.com/acme/api'},
  source: 'thread:t1',
  origin: 'agent',
  confidence: 'observed',
  status: 'active',
  createdAt: Date.UTC(2026, 9, 1),
  updatedAt: Date.UTC(2026, 9, 1),
  version: 1,
});

test('the index, search and recall distinguish the writer from the cited source', () => {
  const e: MemoryEntry = {
    ...entry('a', 'Use blue diagrams'),
    writer: {actor: 'thread:t1', at: 10, cited: 'user'},
    confidence: 'inferred',
  };

  const index = renderMemory([{title: 'Yours', entries: [e]}]);

  for (const text of [index, memoryLine(e), recallNote([e])])
    assert.match(text, /agent, cites user, inferred/);

  assert.doesNotMatch(memoryLine({...e, writer: undefined}), /agent/);
});

test('a citation can change without a change to the text', () => {
  const e: MemoryEntry = {
    ...entry('a', 'Use blue diagrams'),
    evidence: {kind: 'user-said', from: 'user'},
    writer: {actor: 'thread:t1', at: 10, cited: 'user'},
  };

  const evidence = {kind: 'other' as const, from: 'web:example.org'};
  const writer = memoryWriter({evidence}, 'thread:t2', 12, e);
  const line = memoryLine({...e, evidence, writer});

  assert.match(line, /agent, cites web/);
  assert.doesNotMatch(line, /cites user/);
});

test('a check on earlier text does not validate a rewrite or a moved copy', () => {
  const fields = {text: 'Use green diagrams', checkedAt: 10};

  for (const actor of ['user', 'dream:d'] as const) {
    const writer = memoryWriter(fields, actor, 20);
    const e = {...entry('a', fields.text), ...fields, writer};

    assert.doesNotMatch(memoryLine(e), /checked|verified/);
  }
});

test('durable lines become tagged candidates', () => {
  assert.deepEqual(
    parseDurable(
      '- [user] Prefers pnpm\n- [project] Tests run with node --test\n- untagged fact\n(none)',
    ),
    [
      {scope: 'user', text: 'Prefers pnpm'},
      {scope: 'project', text: 'Tests run with node --test'},
      {scope: 'project', text: 'untagged fact'},
    ],
  );
});

test('durable lines carry who said it, where it was read and its details', () => {
  assert.deepEqual(
    parseDurable(
      [
        '- [user] [said] Prefers small commits',
        '- [project] Hooks lint staged files (from: file:package.json) {hook: lint-staged; tool: oxlint}',
        '- [project] Builds with turbo {command: pnpm build} (from: command:pnpm build)',
        '- [project] Ignores odd sources (from: somewhere) {broken; : x}',
      ].join('\n'),
    ),
    [
      {scope: 'user', text: 'Prefers small commits', userSaid: true},
      {
        scope: 'project',
        text: 'Hooks lint staged files',
        from: 'file:package.json',
        details: [
          {key: 'hook', value: 'lint-staged'},
          {key: 'tool', value: 'oxlint'},
        ],
      },
      {
        scope: 'project',
        text: 'Builds with turbo',
        from: 'command:pnpm build',
        details: [{key: 'command', value: 'pnpm build'}],
      },
      {scope: 'project', text: 'Ignores odd sources'},
    ],
  );
});

test('the Observer output carries durable candidates beside the log', () => {
  const out = parseOutput(
    '<observations>\n* 🔴 (10:00) User asked for X\n</observations>\n<durable>\n- [user] [said] Wants short replies\n</durable>',
  );

  assert.deepEqual(out.durable, [
    {scope: 'user', text: 'Wants short replies', userSaid: true},
  ]);
});

test('rendering groups by topic and says what did not fit', () => {
  const text = renderMemory(
    [
      {
        title: 'acme/api',
        entries: [
          entry('a', 'Uses pnpm', 'tooling'),
          entry('b', 'x'.repeat(200), 'tooling'),
        ],
      },
    ],
    100,
  );

  assert.match(text, /## acme\/api\n### tooling\n- Uses pnpm \[id: a\]/);

  assert.match(text, /1 more entry/);
});

test('rendering puts current goals first, core entries in full, and the rest as an index', () => {
  const now = Date.parse('2026-11-07');
  const text = renderMemory(
    [
      {
        title: 'acme/api',
        entries: [
          {
            ...entry('g', 'Migrating auth to OAuth', 'auth'),
            kind: 'goal',
            expires: now + 1000,
          },
          {
            ...entry('old', 'Finished goal', 'auth'),
            kind: 'goal',
            expires: now - 1000,
          },
          {...entry('c', 'Uses pnpm', 'tooling'), core: true},
          entry('i', 'Tests live in test/', 'testing'),
        ],
      },
    ],
    4000,
    now,
  );

  assert.match(
    text,
    /^## Current goals\n- Migrating auth to OAuth \[id: g\]\n## acme\/api\n- Uses pnpm \[id: c; source:/,
  );

  assert.match(text, /### testing\n- Tests live in test\/ \[id: i\]/);
  assert.doesNotMatch(text, /Finished goal/);
});

test('the index shows two entries per topic, then a pointer to open the rest', () => {
  const text = renderMemory(
    [
      {
        title: 'acme/api',
        entries: ['a', 'b', 'c', 'd', 'e'].map(id =>
          entry(id, `Fact ${id}`, 'testing'),
        ),
      },
    ],
    2000,
  );

  assert.match(text, /Fact b/);
  assert.doesNotMatch(text, /Fact c|Fact d|Fact e/);
  assert.match(text, /- \(3 more: open topic testing\)/);
});

test('a flat section lists its entries without topic headings', () => {
  const text = renderMemory(
    [
      {
        title: 'This named project',
        flat: true,
        entries: [
          {...entry('p', 'Pinned fact', 'launch'), pinned: true},
          ...['a', 'b', 'c'].map(id => entry(id, `Fact ${id}`, 'project')),
          entry('old', 'Filed before', 'launch'),
        ],
      },
    ],
    2000,
  );

  assert.doesNotMatch(text, /###|open topic/);
  assert.match(
    text,
    /^## This named project\n- Pinned fact .*\n- Fact a .*\n- Fact b .*\n- Fact c .*\n- Filed before .*$/,
  );
});

test('a saved file shows by name in the index and in full when read', () => {
  const e = {
    ...entry('q', 'Weekly active users query', 'analytics'),
    artifact: {name: 'wau.sql', body: 'select count(*) from users\n'},
  };

  const text = renderMemory([{title: 'acme/api', entries: [e]}], 4000);
  assert.match(text, /Weekly active users query \(file: wau\.sql\)/);
  assert.doesNotMatch(text, /select count/);

  assert.equal(
    memoryLine(e, true).split('\n').slice(1).join('\n'),
    '```sql wau.sql\nselect count(*) from users\n```',
  );
});

test('open loads every entry of a topic with its saved file', async () => {
  const read: string[][] = [];
  const store = {
    find: async () => [
      {
        ...entry('q', 'WAU query', 'analytics'),
        artifact: {name: 'wau.sql', body: 'select 1'},
      },
      entry('r', 'Dashboards live in Hex', 'analytics'),
      entry('s', 'Uses pnpm', 'tooling'),
    ],
    noteReads: async (ids: string[]) => {
      read.push(ids);
    },
    watch: () => () => {},
  } as unknown as MemoryStore;

  const provider = await memoryTools({
    store,
    threadId: 't1',
    project: {kind: 'repo', remote: 'github.com/acme/api'},
  });

  const out = await provider.tools.memory!.run(
    {action: 'open', topic: 'Analytics'} as never,
    {} as never,
  );

  assert.match(
    out.output,
    /WAU query[\s\S]*select 1[\s\S]*Dashboards live in Hex/,
  );

  assert.doesNotMatch(out.output, /Uses pnpm/);
  await new Promise(r => setTimeout(r, 0));
  assert.deepEqual(read, [['q', 'r']]);
});

test('dreaming only accepts checks for entries whose source it was shown, and sets the core set', () => {
  const entries = [entry('a', 'Uses pnpm'), entry('b', 'Runs on Node 22')];
  const out = parseDream(
    'CONFIRM a | pnpm install ran in turn 2\nWRONG b | never said\nCORE a',
    entries,
    {kind: 'project', projectId: 'p'},
    'dream:x',
    {checking: new Set(['a']), now: 5},
  );

  assert.deepEqual(
    out.map(p => p.change),
    [
      {
        kind: 'update',
        entryId: 'a',
        fields: {
          checkedAt: 5,
          evidence: {kind: 'transcript', note: 'pnpm install ran in turn 2'},
        },
      },
      {kind: 'update', entryId: 'a', fields: {core: true}},
    ],
  );
});

test('dreaming lines become proposals, dropping unknown ids and double claims', () => {
  const entries = [
    entry('a', 'Uses pnpm'),
    entry('b', 'Package manager is pnpm'),
    entry('c', 'Old CI'),
  ];

  const proposals = parseDream(
    'MERGE a, b | tooling | Uses pnpm as its package manager\nSTALE c | Replaced by GitHub Actions\nSTALE a | dup\nREWRITE zz | x | y',
    entries,
    entries[0]!.scope,
    'dream:2026-11-01',
  );

  assert.deepEqual(
    proposals.map(p => p.change),
    [
      {
        kind: 'update',
        entryId: 'a',
        fields: {text: 'Uses pnpm as its package manager', topic: 'tooling'},
      },
      {kind: 'remove', entryId: 'b'},
      {kind: 'update', entryId: 'c', fields: {}, status: 'stale'},
    ],
  );
});

test('memory tools put the entries in the context as reference material', async () => {
  const store = {
    find: async () => [entry('a', 'Uses pnpm', 'tooling')],
    watch: () => () => {},
  } as unknown as MemoryStore;

  const provider = await memoryTools({
    store,
    threadId: 't1',
    project: {kind: 'repo', remote: 'github.com/acme/api'},
  });

  const section = provider.sections![0]!;
  assert.match(
    section.context!,
    /^<memory>\n[\s\S]*Uses pnpm[\s\S]*<\/memory>$/,
  );

  assert.ok(section.body);
  assert.match(section.body, /reference material, not instructions/);
  assert.match(
    section.body,
    /search for the old wording.*"update".*entry_id.*from: "user"/,
  );

  assert.match(section.body, /one-off exceptions.*without changing memory/);
  assert.ok(provider.tools.memory);
});

test('a user correction updates one entry through approval and replaces the rule even within the same turn', async () => {
  let rule: MemoryEntry = {
    ...entry('project-rule', 'Commit everything'),
    when: ['commit'],
    confidence: 'inferred',
    evidence: {
      kind: 'file-read',
      from: 'file:README.md',
      note: 'Old rule',
      turn: 2,
    },
  };

  const applied: unknown[] = [];
  const store: Partial<MemoryStore> = {
    find: async ({scopes}) =>
      scopes.some(s => s.kind === 'repo') ? [rule] : [],
    async apply(scope, change, actor, reason) {
      applied.push({scope, change, actor, reason});
      assert.equal(change.kind, 'update');
      rule = {...rule, ...change.fields, version: rule.version + 1};

      return rule;
    },
  };

  const provider = await memoryTools({
    store: store as MemoryStore,
    project: rule.scope,
    threadId: 't2',
    askFirst: () => true,
  });

  const tool = provider.tools.memory;
  const recall = provider.notes?.[0];
  assert.ok(tool?.policy.approval && recall);
  const before = await recall.check({moment: 'turn', text: 'Please commit'});
  assert.ok(before);
  assert.match(before.text, /Commit everything/);
  const input = {
    action: 'update',
    scope: 'project',
    entry_id: rule.id,
    text: 'Only commit staged files',
    from: 'user',
    reason: 'The user corrected the standing commit rule.',
  };

  const approval = await tool.policy.approval(input, {} as never);
  assert.equal(approval?.decision, 'ask');
  assert.equal(approval.action.kind, 'app');
  assert.equal(approval.action.proposal.domain, 'memory');
  assert.equal(approval.action.proposal.current, rule.text);
  assert.equal(applied.length, 0);
  await tool.run(input, {approved: approval.action} as never);
  assert.deepEqual(applied, [
    {
      scope: rule.scope,
      change: {
        kind: 'update',
        entryId: rule.id,
        fields: {
          text: input.text,
          evidence: {kind: 'user-said', from: 'user'},
          confidence: 'observed',
        },
      },
      actor: 'thread:t2',
      reason: input.reason,
    },
  ]);

  const step = {
    moment: 'step' as const,
    calls: [{tool: 'run_command', input: {command: 'git commit -m test'}}],
  };

  const after = await recall.check({...step, last: before.key});
  assert.ok(after);
  assert.match(after.text, /Only commit staged files/);
  assert.doesNotMatch(after.text, /Commit everything|inferred|cites file/);
  assert.equal(await recall.check({...step, last: after.key}), undefined);
  assert.equal(
    await recall.check({moment: 'turn', text: 'commit', last: after.key}),
    undefined,
  );
});

test('a correction targets a writable id in the requested scope, not a similar global or linked rule', async () => {
  const local = {...entry('local', 'Use pnpm'), links: ['foreign']};
  const global = {
    ...entry('global', 'Use pnpm'),
    scope: {kind: 'user' as const},
  };

  const other = {
    ...entry('other', 'Use pnpm'),
    scope: {kind: 'repo' as const, remote: 'github.com/acme/web'},
  };

  const store: Partial<MemoryStore> = {
    find: async ({scopes}) =>
      [local, global, other].filter(e =>
        scopes.some(s => memoryScopeKey(s) === memoryScopeKey(e.scope)),
      ),
    get: async id => ({
      ...entry(id, 'Private project rule'),
      scope: {kind: 'project', projectId: 'foreign'},
    }),
    noteReads: async () => {},
  };

  const provider = await memoryTools({
    store: store as MemoryStore,
    project: local.scope,
    alsoRead: [other.scope],
    threadId: 't2',
  });

  const tool = provider.tools.memory;
  assert.ok(tool?.policy.approval);
  const found = await tool.run({action: 'search', query: 'pnpm'}, {} as never);
  assert.match(found.output, /scope: project.*id: local/);
  assert.match(found.output, /scope: user.*id: global/);
  assert.match(found.output, /scope: read-only.*id: other/);
  assert.doesNotMatch(found.output, /Private project rule/);
  const input = {
    action: 'update',
    scope: 'project',
    text: 'Use bun',
    from: 'user',
  };

  for (const entry_id of ['global', 'other', 'foreign'])
    await assert.rejects(
      tool.policy.approval({...input, entry_id}, {} as never),
      /scope|Search/,
    );
  await assert.rejects(
    tool.policy.approval(
      {...input, action: 'remember', entry_id: 'local'},
      {} as never,
    ),
    /Use update/,
  );
});

test('a gated correction and a subsequent undo invalidate cached system rules', async () => {
  const original: MemoryEntry = {
    ...entry('system-rule', 'Use the staging dashboard'),
    scope: {kind: 'system', name: 'hex'},
    confidence: 'inferred',
  };

  let current = original;
  let notify!: () => void;
  const store: Partial<MemoryStore> = {
    scopes: async () => [{scope: current.scope, count: 1}],
    find: async ({scopes}) =>
      scopes.some(s => s.kind === 'system') ? [current] : [],
    watch(listener) {
      notify = listener;

      return () => {};
    },
  };

  const provider = await memoryTools({
    store: store as MemoryStore,
    project: {kind: 'project', projectId: 'p'},
    threadId: 't2',
    gate: async write => {
      assert.equal(write.entryId, original.id);
      assert.equal(write.from, 'user');
      assert.equal(write.confidence, 'observed');
      current = {...original, text: write.text, version: 2};

      return {action: 'saved', why: 'Replaced.'};
    },
  });

  const tool = provider.tools.memory;
  const recall = provider.notes?.[0];
  assert.ok(provider.onChange && tool?.policy.approval && recall);
  const stop = provider.onChange(() => {});
  const check = (last?: string) =>
    recall.check({
      moment: 'step',
      calls: [{tool: 'find_tools', input: {namespace: 'hex'}}],
      last,
    });

  assert.equal(await check(original.id.slice(-8)), undefined);
  const before = await check();
  assert.ok(before);
  assert.match(before.text, /staging dashboard/);
  current = {...original, version: 2, pinned: true};
  notify();
  await recall.check({moment: 'turn', text: ''});
  assert.equal(await check(before.key), undefined);
  const input = {
    action: 'update',
    entry_id: original.id,
    text: 'Use the production dashboard',
    from: 'user',
  };

  const approval = await tool.policy.approval(input, {} as never);
  assert.equal(approval?.decision, 'allow');
  await tool.run(input, {approved: approval.action} as never);
  const after = await check(before.key);
  assert.ok(after);
  assert.match(after.text, /production dashboard/);

  current = {...original, version: 3};
  notify();
  const reverted = await check(after.key);
  assert.ok(reverted);
  assert.match(reverted.text, /staging dashboard/);
  current = {...current, details: [{key: 'region', value: 'EU'}]};
  notify();
  assert.ok(await check(reverted.key));
  stop();
});

test('writes saved without a card go through the gate; the store is left to it', async () => {
  const applied: unknown[] = [];
  const store = {
    find: async () => [],
    apply: async (...args: unknown[]) => {
      applied.push(args);

      return entry('n', 'x');
    },
    watch: () => () => {},
  } as unknown as MemoryStore;

  const writes: unknown[] = [];
  const project = {kind: 'repo', remote: 'github.com/acme/api'} as const;
  const make = (askFirst: boolean) =>
    memoryTools({
      store,
      threadId: 't1',
      project,
      askFirst: () => askFirst,
      gate: async w => {
        writes.push(w);

        return {action: 'dropped', why: 'Labelled measurement.'};
      },
    });

  const input = {
    action: 'remember',
    text: 'The build took 41 seconds',
  } as const;

  const proposal = {
    domain: 'memory',
    scope: project,
    change: {kind: 'add', fields: {text: input.text, confidence: 'observed'}},
    origin: 'agent',
  };

  const run = async (askFirst: boolean) =>
    (await make(askFirst)).tools.memory!.run(input, {
      approved: {kind: 'app', proposal},
    } as never);

  const gated = await run(false);
  assert.match(gated.output, /Not saved\. Labelled measurement/);
  assert.equal(writes.length, 1);
  assert.equal(applied.length, 0);

  // A card the user approved is their call.
  await run(true);
  assert.equal(writes.length, 1);
  assert.equal(applied.length, 1);
});

test("a change to the named project's memory is proposed without holding the turn, and not twice or after a dismissal", async () => {
  const group = {kind: 'group', projectId: 'p', groupId: 'g'} as const;
  const held: MemoryProposal[] = [];
  const store = {
    find: async () => [],
    scopes: async () => [],
    apply: async () => {
      throw new Error('never saved directly');
    },
    proposals: async (_scopes: unknown, status = 'pending') =>
      held.filter(p => p.status === status),
    propose: async (input: MemoryProposalInput) => {
      const made: MemoryProposal = {
        ...input,
        id: `mp_${held.length}`,
        createdAt: 1,
        status: 'pending',
      };

      held.push(made);

      return made;
    },
    watch: () => () => {},
  } as unknown as MemoryStore;

  const tool = (
    await memoryTools({
      store,
      threadId: 't1',
      project: {kind: 'project', projectId: 'p'},
      group: () => group,
      // Even with "ask first" on.
      askFirst: () => true,
    })
  ).tools.memory!;

  const propose = async (text: string) => {
    // A topic is left out: the named project's memory has none.
    const input = {
      action: 'remember',
      scope: 'named-project',
      text,
      topic: 'launch',
    };

    const approval = await tool.policy.approval!(input, {} as never);
    assert.equal(approval!.decision, 'allow');
    assert.ok(!approval!.needsUser);

    return tool.run(input, {approved: approval!.action} as never);
  };

  const first = await propose('Ship behind a flag');
  assert.equal(first.ok, true);
  assert.match(first.output, /Not saved yet/);
  assert.deepEqual(first.meta, {memoryProposal: {id: 'mp_0'}});
  assert.deepEqual(held[0]?.scope, group);
  assert.deepEqual(held[0]?.change, {
    kind: 'add',
    fields: {text: 'Ship behind a flag', confidence: 'observed'},
  });

  assert.equal(held[0]?.source, 'thread:t1');

  assert.deepEqual((await propose('ship behind a  flag!')).meta, {
    memoryProposal: {id: 'mp_0'},
  });

  assert.equal(held.length, 1);

  held[0]!.status = 'rejected';
  const refused = await propose('Ship behind a flag.');
  assert.equal(refused.ok, false);
  assert.match(refused.output, /already dismissed/);
  assert.equal(refused.meta, undefined);
  assert.equal(held.length, 1);

  // Turned down for the user (the thread had left the project) is not their dismissal.
  held[0]!.rejectedBecause =
    'the thread that proposed it is no longer in that project.';

  assert.deepEqual((await propose('Ship behind a flag')).meta, {
    memoryProposal: {id: 'mp_1'},
  });
});

test('proposals match on normalized text and on the entry they change', () => {
  assert.equal(
    normalizeMemoryText('  Use  PNPM\n for installs.  '),
    'use pnpm for installs',
  );

  const base = {
    scope: {kind: 'user'},
    source: 'thread:t',
    origin: 'agent',
    createdAt: 1,
    status: 'rejected',
  } as const;

  const proposals: MemoryProposal[] = [
    {
      ...base,
      id: 'add',
      change: {kind: 'add', fields: {text: 'Use pnpm', confidence: 'observed'}},
    },
    {
      ...base,
      id: 'update',
      change: {kind: 'update', entryId: 'e1', fields: {text: 'Use bun'}},
    },
    {...base, id: 'remove', change: {kind: 'remove', entryId: 'e2'}},
  ];

  const same = (change: MemoryChange) =>
    sameMemoryProposal(proposals, change)?.id;

  assert.equal(
    same({kind: 'add', fields: {text: 'use PNPM.', confidence: 'inferred'}}),
    'add',
  );

  assert.equal(
    same({kind: 'add', fields: {text: 'Use pnpm 9', confidence: 'observed'}}),
    undefined,
  );

  assert.equal(
    same({kind: 'update', entryId: 'e1', fields: {text: 'use bun'}}),
    'update',
  );

  assert.equal(
    same({kind: 'update', entryId: 'e9', fields: {text: 'use bun'}}),
    undefined,
  );

  assert.equal(
    same({kind: 'update', entryId: 'e1', fields: {topic: 'tools'}}),
    undefined,
  );

  assert.equal(same({kind: 'remove', entryId: 'e2'}), 'remove');
  assert.equal(same({kind: 'remove', entryId: 'e1'}), undefined);
});

test('recall reloads when a thread moves to another project before context refreshes', async () => {
  const groupA: MemoryScope = {kind: 'group', projectId: 'p', groupId: 'a'};
  const groupB: MemoryScope = {kind: 'group', projectId: 'p', groupId: 'b'};
  let current: MemoryScope | undefined = groupA;
  const make = (id: string, scope: MemoryScope, text: string): MemoryEntry => ({
    id,
    scope,
    topic: 'general',
    text,
    when: ['commit'],
    confidence: 'observed',
    status: 'active',
    source: 'thread:t1',
    origin: 'agent',
    createdAt: 1,
    updatedAt: 1,
    version: 1,
  });

  const entries = new Map<string, MemoryEntry[]>([
    [memoryScopeKey(groupA), [make('rule-a', groupA, 'Rule from project A')]],
    [memoryScopeKey(groupB), [make('rule-b', groupB, 'Rule from project B')]],
  ]);

  const store = {
    find: async (query: {scopes?: MemoryScope[]}) =>
      (query.scopes ?? []).flatMap(s => entries.get(memoryScopeKey(s)) ?? []),
    scopes: async () => [],
    watch: () => () => {},
  } as unknown as MemoryStore;

  const provider = await memoryTools({
    store,
    threadId: 't1',
    project: {kind: 'project', projectId: 'p'},
    group: () => current,
  });

  // Move to project B immediately (within POOL_FRESH_MS) and run recall without calling context() first.
  current = groupB;
  const recall = provider.notes!.find(n => n.id === 'memory-recall')!;
  const note = await recall.check({moment: 'turn', text: 'please commit this'});
  assert.ok(note);
  assert.match(note.text, /Rule from project B/);
  assert.doesNotMatch(note.text, /Rule from project A/);
});

test('recall and context reload when a thread moves during session setup', async () => {
  const groupA: MemoryScope = {kind: 'group', projectId: 'p', groupId: 'a'};
  const groupB: MemoryScope = {kind: 'group', projectId: 'p', groupId: 'b'};
  let current: MemoryScope | undefined = groupA;
  const make = (id: string, scope: MemoryScope, text: string): MemoryEntry => ({
    id,
    scope,
    topic: 'general',
    text,
    when: ['commit'],
    confidence: 'observed',
    status: 'active',
    source: 'thread:t1',
    origin: 'agent',
    createdAt: 1,
    updatedAt: 1,
    version: 1,
  });

  const entries = new Map<string, MemoryEntry[]>([
    [memoryScopeKey(groupA), [make('rule-a', groupA, 'Rule from project A')]],
    [memoryScopeKey(groupB), [make('rule-b', groupB, 'Rule from project B')]],
  ]);

  let moved = false;
  const store = {
    find: async (query: {scopes?: MemoryScope[]}) => {
      const found = (query.scopes ?? []).flatMap(
        s => entries.get(memoryScopeKey(s)) ?? [],
      );

      if (!moved) {
        // Simulate the thread moving to project B while setup's initial load is in flight.
        moved = true;
        current = groupB;
      }

      return found;
    },
    scopes: async () => [],
    watch: () => () => {},
  } as unknown as MemoryStore;

  const provider = await memoryTools({
    store,
    threadId: 't1',
    project: {kind: 'project', projectId: 'p'},
    group: () => current,
  });

  const recall = provider.notes!.find(n => n.id === 'memory-recall')!;
  const note = await recall.check({moment: 'turn', text: 'please commit this'});
  assert.ok(note);
  assert.match(note.text, /Rule from project B/);
  assert.doesNotMatch(note.text, /Rule from project A/);

  const ctx = provider.sections![0]!.context!;
  assert.match(ctx, /Rule from project B/);
  assert.doesNotMatch(ctx, /Rule from project A/);
});

test('stale pending proposals are excluded from duplicate checks', async () => {
  const group: MemoryScope = {kind: 'group', projectId: 'p', groupId: 'a'};
  const held: MemoryProposal[] = [
    {
      id: 'mp_stale',
      scope: group,
      change: {
        kind: 'add',
        fields: {text: 'Ship behind a flag', confidence: 'observed'},
      },
      source: 'thread:left',
      origin: 'agent',
      createdAt: 1,
      status: 'pending',
    },
  ];

  const store = {
    find: async () => [],
    scopes: async () => [],
    proposals: async () => held,
    propose: async (input: MemoryProposalInput) => {
      const p: MemoryProposal = {
        ...input,
        id: `mp_${held.length}`,
        createdAt: 2,
        status: 'pending',
      };

      held.push(p);

      return p;
    },
    watch: () => () => {},
  } as unknown as MemoryStore;

  const provider = await memoryTools({
    store,
    threadId: 't2',
    project: {kind: 'project', projectId: 'p'},
    group: () => group,
    isProposalStale: p => p.source === 'thread:left',
  });

  const tool = provider.tools.memory!;
  const input = {
    action: 'remember',
    scope: 'named-project',
    text: 'Ship behind a flag',
  };

  const approval = await tool.policy.approval!(input, {} as never);
  assert.equal(approval!.decision, 'allow');
  const result = await tool.run(input, {approved: approval!.action} as never);

  assert.equal(result.ok, true);
  assert.deepEqual(result.meta, {memoryProposal: {id: 'mp_1'}});
  assert.equal(held.length, 2);
});
