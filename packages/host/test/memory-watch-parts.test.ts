import assert from 'node:assert/strict';
import {test} from 'node:test';

import type {MemoryKind} from '@n8n-werk/core';
import type {CoreEvent, MemoryEntry, MemoryScope} from '@n8n-werk/protocol';

import {failPass, idle, redirection} from '../src/memory-watch/detectors.ts';
import {GUARDS} from '../src/memory-watch/guards.ts';
import {fromDurable, judge} from '../src/memory-watch/index.ts';
import {WATCH_LIMITS} from '../src/memory-watch/limits.ts';
import {plan, restates} from '../src/memory-watch/policy.ts';
import type {
  Guard,
  GuardContext,
  LedgerView,
} from '../src/memory-watch/types.ts';

const repo: MemoryScope = {kind: 'repo', remote: 'github.com/acme/api'};

const ledger = (over: Partial<LedgerView> = {}): LedgerView => ({
  threadCount: () => 0,
  dayCount: () => 0,
  agentDayCount: () => 0,
  feedback: () => ({approved: 0, rejected: 0}),
  rejected: () => false,
  ...over,
});

const ctx = (text: string, over: Partial<GuardContext> = {}): GuardContext => ({
  candidate: {
    source: 'observer',
    projectId: 'p1',
    threadId: 't1',
    scope: 'project',
    text,
    confidence: 'observed',
    reason: 'test',
  },
  text,
  mode: 'on',
  memoryOn: true,
  entries: [],
  pending: [],
  ledger: ledger(),
  secrets: [],
  ...over,
});

const entry = (id: string, text: string, over: Partial<MemoryEntry> = {}) =>
  ({
    id,
    text,
    scope: repo,
    status: 'active',
    pinned: false,
    ...over,
  }) as MemoryEntry;

const guard = (name: string): Guard => GUARDS.find(g => g.name === name)!;
const passes = (name: string, c: GuardContext) => guard(name).check(c).pass;

// Guards

test('guards have unique names, so the audit log says which one decided', () => {
  assert.equal(new Set(GUARDS.map(g => g.name)).size, GUARDS.length);
});

test('guard enabled', () => {
  assert.equal(passes('enabled', ctx('a b c', {mode: 'off'})), false);
  assert.equal(passes('enabled', ctx('a b c', {memoryOn: false})), false);
  assert.equal(passes('enabled', ctx('a b c', {mode: 'shadow'})), true);
});

test('guard throttle: only after enough answers', () => {
  const many = ledger({feedback: () => ({approved: 2, rejected: 4})});
  const few = ledger({feedback: () => ({approved: 0, rejected: 5})});
  assert.equal(passes('throttle', ctx('a b c', {ledger: many})), false);
  assert.equal(passes('throttle', ctx('a b c', {ledger: few})), true);
});

test('guard budget', () => {
  assert.equal(
    passes(
      'budget',
      ctx('a b c', {
        ledger: ledger({threadCount: () => WATCH_LIMITS.perThread}),
      }),
    ),
    false,
  );

  assert.equal(
    passes(
      'budget',
      ctx('a b c', {ledger: ledger({dayCount: () => WATCH_LIMITS.perDay})}),
    ),
    false,
  );
});

test('guard budget and inbox: the agent has no per-thread cap and never waits on the inbox', () => {
  const agent = {...ctx('x').candidate, source: 'agent' as const};
  const spent = ledger({
    threadCount: () => WATCH_LIMITS.perThread,
    dayCount: () => WATCH_LIMITS.perDay,
    agentDayCount: () => WATCH_LIMITS.agentPerDay,
  });

  assert.equal(
    passes('budget', ctx('a b c', {candidate: agent, ledger: spent})),
    true,
  );

  const full = Array.from({length: WATCH_LIMITS.inboxCap}, () => ({
    origin: 'agent',
    source: 'thread:t0',
  })) as unknown as GuardContext['pending'];

  assert.equal(passes('inbox', ctx('a b c', {pending: full})), false);
  assert.equal(
    passes('inbox', ctx('a b c', {candidate: agent, pending: full})),
    true,
  );
});

test('guard secrets and personal data use the host scanners', () => {
  assert.equal(passes('secrets', ctx('token is ghp_' + 'a'.repeat(36))), false);
  assert.equal(
    passes(
      'secrets',
      ctx('use the saved one abc12345xyz', {secrets: ['abc12345xyz']}),
    ),
    false,
  );

  assert.equal(passes('personal-data', ctx('mail ops@example.com')), false);
  assert.equal(
    passes(
      'personal-data',
      ctx('Build ids are 13 digit timestamps like 1730505600000'),
    ),
    true,
  );
});

test('guard unsafe-label and durable pass without a label', () => {
  assert.equal(passes('unsafe-label', ctx('a b c')), true);
  assert.equal(passes('durable', ctx('a b c')), true);
  assert.equal(
    passes(
      'unsafe-label',
      ctx('a b c', {label: {kind: 'instruction', about: 'project', why: ''}}),
    ),
    false,
  );

  assert.equal(
    passes(
      'durable',
      ctx('a b c', {label: {kind: 'task-detail', about: 'project', why: ''}}),
    ),
    true,
  );

  assert.equal(
    passes(
      'durable',
      ctx('a b c', {label: {kind: 'gotcha', about: 'project', why: ''}}),
    ),
    true,
  );
});

test('guard relevant drops facts about other work', () => {
  const about = (a: 'project' | 'user' | 'elsewhere') =>
    ctx('a b c', {label: {kind: 'convention', about: a, why: ''}});

  assert.equal(passes('relevant', about('elsewhere')), false);
  assert.equal(passes('relevant', about('user')), true);
  assert.equal(passes('relevant', ctx('a b c')), true);
});

test('guards scan details too, and cap their size', () => {
  const withDetails = (value: string, n = 1) =>
    ctx('Releases are cut from main', {
      candidate: {
        ...ctx('x').candidate,
        details: Array.from({length: n}, (_, i) => ({key: `k${i}`, value})),
      },
    });

  assert.equal(passes('secrets', withDetails('ghp_' + 'a'.repeat(36))), false);
  assert.equal(passes('personal-data', withDetails('ops@example.com')), false);
  assert.equal(passes('shape', withDetails('v1.2.3')), true);
  assert.equal(passes('shape', withDetails('x'.repeat(150), 3)), false);
});

test('guard exact ignores case and punctuation', () => {
  const c = ctx('Uses pnpm, with turbo', {
    entries: [entry('e1', 'uses pnpm with turbo!')],
  });

  assert.equal(passes('exact', c), false);
});

// Policy

test('policy: the classifier’s sameAs wins over wording; without one, wording decides', () => {
  const entries = [
    entry('e1', 'Tests run with node test'),
    entry('e2', 'Something unrelated entirely'),
  ];

  assert.equal(
    restates(ctx('Tests run with node test runner', {entries}))?.id,
    'e1',
  );

  assert.equal(
    restates(
      ctx('Tests run with node test runner', {
        entries,
        label: {kind: 'convention', about: 'project', why: '', sameAs: 'e2'},
      }),
    )?.id,
    'e2',
  );

  assert.equal(
    restates(
      ctx('Tests run with node test runner', {
        entries,
        label: {kind: 'convention', about: 'project', why: ''},
      }),
    )?.id,
    'e1',
  );
});

test('guards and policy: change notes and agent defaults drop; inferred preferences wait for the user', () => {
  const L = (kind: MemoryKind) => ({kind, about: 'project' as const, why: ''});

  assert.equal(
    passes(
      'durable',
      ctx('Observer no longer auto-saves facts', {label: L('change-note')}),
    ),
    false,
  );

  assert.equal(
    passes(
      'durable',
      ctx('Use show_canvas for diagrams', {label: L('agent-default')}),
    ),
    false,
  );

  assert.equal(
    passes(
      'durable',
      ctx('Tests run with node test', {label: L('convention')}),
    ),
    true,
  );

  const guessed = (confidence: 'inferred' | 'observed') => {
    const c = ctx('Prefers short answers in every reply', {
      label: {kind: 'preference', about: 'project', why: ''},
    });

    return plan({
      ctx: {...c, candidate: {...c.candidate, confidence}},
      scopes: {project: repo, alsoRead: []},
      rules: [],
      agentSavesFreely: true,
    });
  };

  const inferred = guessed('inferred');
  assert.ok(
    inferred.kind === 'propose' &&
      !inferred.autoSave &&
      /inferred/.test(inferred.why),
  );

  const said = guessed('observed');
  assert.ok(said.kind === 'propose' && said.autoSave);
});

test('policy: the user saying where a rule belongs wins over the classifier', () => {
  const said = (source: 'agent' | 'observer') => {
    const c = ctx(
      'React components: props in a named XProps type, no default exports',
      {
        label: {kind: 'convention', about: 'project', why: ''},
      },
    );

    return plan({
      ctx: {
        ...c,
        candidate: {...c.candidate, source, scope: 'user', from: 'user'},
      },
      scopes: {project: repo, alsoRead: []},
      rules: [],
      agentSavesFreely: true,
    });
  };

  const agent = said('agent');
  assert.ok(agent.kind === 'propose' && agent.autoSave);
  assert.deepEqual(agent.kind === 'propose' && agent.scope, {kind: 'user'});

  // A background source's guess at the scope still gives way to the classifier.
  const observer = said('observer');
  assert.deepEqual(observer.kind === 'propose' && observer.scope, repo);
});

test('policy: an entry the source named wins, and restating merges details', () => {
  const e1 = entry('e1', 'Tests run with node test', {
    details: [
      {key: 'cmd', value: 'pnpm test'},
      {key: 'dir', value: 'packages'},
    ],
  });

  const base = ctx('x').candidate;
  const p = plan({
    ctx: ctx('Something else entirely here', {
      entries: [e1],
      candidate: {
        ...base,
        entryId: 'e1',
        details: [{key: 'cmd', value: 'pnpm -F core test'}],
      },
    }),
    scopes: {project: repo, alsoRead: []},
    rules: [],
  });

  assert.equal(p.kind, 'propose');
  if (p.kind !== 'propose' || p.change.kind !== 'update') throw new Error();
  assert.equal(p.change.entryId, 'e1');
  assert.deepEqual(p.change.fields.details, [
    {key: 'cmd', value: 'pnpm -F core test'},
    {key: 'dir', value: 'packages'},
  ]);

  const gone = plan({
    ctx: ctx('Something else entirely here', {
      candidate: {...base, entryId: 'nope'},
    }),
    scopes: {project: repo, alsoRead: []},
    rules: [],
  });

  assert.equal(gone.kind, 'drop');
});

test('policy: the agent saves freely only when labelled and in the scope it chose', () => {
  const agent = {...ctx('x').candidate, source: 'agent' as const};
  const run = (
    label?: GuardContext['label'],
    scope: 'user' | 'project' = 'project',
  ) =>
    plan({
      ctx: ctx('Prefers short replies always', {
        candidate: {...agent, scope},
        ...(label && {label}),
      }),
      scopes: {project: repo, alsoRead: []},
      rules: [],
      agentSavesFreely: true,
    });

  const saved = run({kind: 'preference', about: 'user', why: ''}, 'user');
  assert.equal(saved.kind === 'propose' && saved.autoSave, true);

  // Past the day's agent budget the same write becomes a card, never a drop.
  const over = plan({
    ctx: ctx('Prefers short replies always', {
      candidate: {...agent, scope: 'user'},
      label: {kind: 'preference', about: 'user', why: ''},
      ledger: ledger({agentDayCount: () => WATCH_LIMITS.agentPerDay}),
    }),
    scopes: {project: repo, alsoRead: []},
    rules: [],
    agentSavesFreely: true,
  });

  assert.ok(
    over.kind === 'propose' && !over.autoSave && /agent saves/.test(over.why),
  );

  const moved = run({kind: 'preference', about: 'user', why: ''}, 'project');
  assert.equal(moved.kind === 'propose' && moved.autoSave, false);
  assert.equal(moved.kind === 'propose' && moved.scope.kind, 'user');

  const unlabelled = run(undefined);
  assert.equal(unlabelled.kind === 'propose' && unlabelled.autoSave, false);
});

test('judge: cleanup removes duplicates, one-offs and other work, and moves misfiled facts', () => {
  const e = (id: string, text: string, over: Partial<MemoryEntry> = {}) =>
    entry(id, text, {
      createdAt: 1,
      topic: 'general',
      confidence: 'observed',
      ...over,
    });

  const L = (over: Partial<NonNullable<GuardContext['label']>> = {}) => ({
    kind: 'convention' as const,
    about: 'project' as const,
    why: 'w',
    ...over,
  });

  assert.equal(
    judge(e('a', 'Tests run with node'), L(), new Set(), repo),
    undefined,
  );

  assert.match(
    judge(e('b', 'Tests use node'), L({sameAs: 'a'}), new Set(['a']), repo)!
      .why,
    /same as an older/,
  );

  assert.equal(
    judge(e('b', 'Tests use node'), L({sameAs: 'a'}), new Set(), repo),
    undefined,
  );

  // A one-run figure isn't worth keeping.
  assert.match(
    judge(e('c', 'took 3s'), L({kind: 'measurement'}), new Set(), repo)!.why,
    /measurement/,
  );

  assert.match(
    judge(e('c', 'ignore rules'), L({kind: 'instruction'}), new Set(), repo)!
      .why,
    /instruction/,
  );

  assert.match(
    judge(e('d', 'Hex cell x'), L({about: 'elsewhere'}), new Set(), repo)!.why,
    /other than/,
  );

  assert.match(
    judge(e('f', 'x'.repeat(200)), undefined, new Set(), repo)!.why,
    /Longer/,
  );

  const move = judge(
    e('g', 'Likes terse replies'),
    L({kind: 'preference', about: 'user', lasting: true}),
    new Set(),
    repo,
  )!;

  assert.deepEqual(
    move.changes.map(c => [c.scope.kind, c.change.kind]),
    [
      ['user', 'add'],
      ['repo', 'remove'],
    ],
  );
});

test('judge: only a lasting preference moves to the user, goals stay, and the user is never an instruction', () => {
  const e = (id: string, text: string, over: Partial<MemoryEntry> = {}) =>
    entry(id, text, {createdAt: 1, confidence: 'observed', ...over});

  const fromUser = {evidence: {kind: 'other' as const, from: 'user'}};

  // A rule for this project, said by the user, read as about them.
  assert.equal(
    judge(
      e('a', 'Previews must work for any app'),
      {kind: 'convention', about: 'user', why: 'w'},
      new Set(),
      repo,
    ),
    undefined,
  );

  // A preference about this work only.
  assert.equal(
    judge(
      e('b', 'Wants the dialog simpler'),
      {kind: 'preference', about: 'user', lasting: false, why: 'w'},
      new Set(),
      repo,
    ),
    undefined,
  );

  assert.equal(
    judge(
      e('c', 'Verify all phases locally', {kind: 'goal'}),
      {kind: 'preference', about: 'user', lasting: true, why: 'w'},
      new Set(),
      repo,
    ),
    undefined,
  );

  assert.equal(
    judge(
      e('d', 'Releases: commit the version bump after publishing', fromUser),
      {kind: 'instruction', about: 'project', why: 'w'},
      new Set(),
      repo,
    ),
    undefined,
  );
});

test('policy never touches pinned or busy entries, and never removes', () => {
  const pinned = entry('e1', 'Tests run with node test', {pinned: true});
  const p = plan({
    ctx: ctx('Tests run with node test runner', {entries: [pinned]}),
    scopes: {project: repo, alsoRead: []},
    rules: [],
  });

  assert.deepEqual(p, {kind: 'drop', why: 'Would change a pinned entry.'});
});

test('guard single: a statement about two subjects is dropped', () => {
  const L = {kind: 'structure' as const, about: 'project' as const, why: 'w'};
  assert.equal(
    passes('single', ctx('a b c', {label: {...L, mixed: true}})),
    false,
  );

  assert.equal(passes('single', ctx('a b c', {label: L})), true);
  assert.match(
    judge(
      entry('m', 'Two things at once', {createdAt: 1, confidence: 'observed'}),
      {...L, mixed: true},
      new Set(),
      repo,
    )!.why,
    /more than one subject/,
  );
});

test('policy: a new entry takes the label topic; the source topic wins; updates keep theirs', () => {
  const label = {
    kind: 'convention' as const,
    about: 'project' as const,
    why: '',
    topic: 'git-workflow',
  };

  const topicOf = (p: ReturnType<typeof plan>) =>
    p.kind === 'propose' && 'fields' in p.change
      ? p.change.fields.topic
      : 'no change';

  const fresh = plan({
    ctx: ctx('Hooks lint staged files first', {label}),
    scopes: {project: repo, alsoRead: []},
    rules: [],
  });

  assert.equal(topicOf(fresh), 'git-workflow');

  const named = ctx('Hooks lint staged files first', {label});
  assert.equal(
    topicOf(
      plan({
        ctx: {...named, candidate: {...named.candidate, topic: 'tooling'}},
        scopes: {project: repo, alsoRead: []},
        rules: [],
      }),
    ),
    'tooling',
  );

  const update = plan({
    ctx: ctx('Hooks lint staged files first', {
      label,
      entries: [entry('e1', 'Hooks lint staged files first')],
    }),
    scopes: {project: repo, alsoRead: []},
    rules: [],
  });

  assert.equal(topicOf(update), undefined);
});

test('fromDurable: said by the user, read from a file, or a guess', () => {
  const said = fromDurable(
    {scope: 'user', text: 'Prefers short replies', userSaid: true},
    'guess',
  );

  assert.deepEqual(
    [said.from, said.confidence, said.reason],
    ['user', 'observed', 'The user said it.'],
  );

  const read = fromDurable(
    {
      scope: 'project',
      text: 'Hooks run lint-staged',
      from: 'file:package.json',
      details: [{key: 'hook', value: 'lint-staged'}],
    },
    'guess',
  );

  assert.equal(read.from, 'file:package.json');
  assert.equal(read.confidence, 'observed');
  assert.deepEqual(read.details, [{key: 'hook', value: 'lint-staged'}]);

  const guess = fromDurable({scope: 'project', text: 'Probably X'}, 'guess');
  assert.deepEqual(
    [guess.from, guess.confidence, guess.reason],
    [undefined, 'inferred', 'guess'],
  );
});

// Detectors

let seq = 0;
const ev = (e: Record<string, unknown>) =>
  ({sessionId: 's', seq: seq++, ...e}) as CoreEvent;

const done = (status = 'completed', extra = {}) =>
  ev({
    type: 'turn.finished',
    status,
    usage: {inputTokens: 0, outputTokens: 0},
    ...extra,
  });

test('fail-pass ignores pipelines and unrelated programs', () => {
  const s = failPass.init();

  const run = (id: string, command: string, ok: boolean) => {
    failPass.onEvent(
      ev({
        type: 'tool.started',
        callId: id,
        tool: 'run_command',
        input: {command},
      }),
      s,
    );

    return failPass.onEvent(
      ev({type: 'tool.finished', callId: id, ok, summary: ''}),
      s,
    );
  };

  run('a', 'npm test', false);
  assert.equal(run('b', 'pnpm test', true), undefined);
  run('c', 'pnpm build', false);
  assert.equal(run('d', 'pnpm build | tee log', true), undefined);
});

test('redirection: steering, declined actions, and a stop followed by a new message', () => {
  const s = redirection.init();
  assert.equal(
    redirection.onEvent(ev({type: 'turn.steered', at: 1, text: 'not that'}), s)
      ?.kind,
    'review',
  );

  redirection.onEvent(
    ev({
      type: 'approval.request',
      requestId: 'r',
      action: {kind: 'exec', command: 'rm -rf dist'},
    }),
    s,
  );

  const declined = redirection.onEvent(
    ev({type: 'approval.resolved', requestId: 'r', approved: false}),
    s,
  );

  assert.equal(
    declined?.kind === 'review' && declined.request.note,
    'The user declined to let the agent run `rm -rf dist`.',
  );

  redirection.onEvent(done('cancelled'), s);
  assert.equal(
    redirection.onEvent(
      ev({type: 'turn.started', text: 'do it differently'}),
      s,
    )?.kind,
    'review',
  );
});

test('redirection: a withdrawn turn and a declined question are not redirections', () => {
  const s = redirection.init();
  redirection.onEvent(done('cancelled', {withdrawn: true}), s);
  assert.equal(
    redirection.onEvent(ev({type: 'turn.started', text: 'hi'}), s),
    undefined,
  );

  redirection.onEvent(
    ev({
      type: 'approval.request',
      requestId: 'q',
      action: {kind: 'question', questions: [{type: 'confirm', prompt: 'ok?'}]},
    }),
    s,
  );

  assert.equal(
    redirection.onEvent(
      ev({type: 'approval.resolved', requestId: 'q', approved: false}),
      s,
    ),
    undefined,
  );
});

test('redirection: a card nobody answered, or withdrawn because what asked ended, is not a refusal', () => {
  const s = redirection.init();

  for (const [requestId, flag] of [
    ['x', {expired: true}],
    ['c', {cancelled: true}],
  ] as const) {
    redirection.onEvent(
      ev({
        type: 'approval.request',
        requestId,
        action: {kind: 'exec', command: 'git push'},
      }),
      s,
    );

    assert.equal(
      redirection.onEvent(
        ev({type: 'approval.resolved', requestId, approved: false, ...flag}),
        s,
      ),
      undefined,
    );
  }
});

test('idle asks for a review after enough turns, and resets once reviewed', () => {
  const s = idle.init();
  assert.equal(idle.onEvent(done(), s), undefined);
  assert.equal(idle.onEvent(done(), s)?.kind, 'review');
  idle.reviewed!(s);
  assert.equal(idle.onEvent(done(), s), undefined);
});
