import assert from 'node:assert/strict';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import {tmpdir} from 'node:os';
import path from 'node:path';
import {after, test} from 'node:test';

import {tools as builtinTools} from '@n8n-werk/core';
import {isDiagramV2} from '@n8n-werk/protocol/host-api/pr-diagram';
import type {PrDetails} from '@n8n-werk/protocol/host-api/pr-review';
import type {DiffScope} from '@n8n-werk/protocol/host-api/types';

import type {AppContext} from '../src/app-context.ts';
import {
  diagramPrompt,
  PrReviews,
  type PrReviewDeps,
} from '../src/pr-review/pr-reviews.ts';
import {
  guidelinesSection,
  slotRunnerSession,
  slotRunnerTools,
} from '../src/pr-review/pr-roles.ts';
import type {StoredWorktree} from '../src/sources.ts';
import {readReview, updateReview} from '../src/threads/review.ts';
import {searchThreadsView} from '../src/views/workspace.ts';

/** A promise and the function that settles it. */
function deferred() {
  let release!: () => void;
  const promise = new Promise<void>(r => {
    release = r;
  });

  return {promise, release};
}

/**
 * Lets pending work run until `ready` holds, for up to 5 s: a count of event-loop turns ran out under load, when the
 * session's file reads and writes take longer than that many turns.
 */
async function until(ready: () => boolean) {
  const end = Date.now() + 5000;
  while (!ready() && Date.now() < end) await new Promise(r => setImmediate(r));
  assert.ok(ready(), 'timed out waiting');
}

/**
 * PrReviews on a fake slice of the app: threads in a map, GitHub and git stood in for, and every run that starts
 * logged by the session it's for.
 */
/** Each harness's temp folder, removed once the file's tests are done. */
const roots: string[] = [];

after(() => {
  for (const root of roots) rmSync(root, {recursive: true, force: true});
});

function prHarness(
  opts: {base?: string; isFork?: boolean; guideDelay?: number} = {},
) {
  const root = mkdtempSync(path.join(tmpdir(), 'pr-reviews-'));
  roots.push(root);
  const threads = new Map<string, any>();
  const running = new Set<string>();
  const log: [string, string][] = [];
  const stopped: string[] = [];
  const tracked: [string, unknown][] = [];
  const pushed: [string, any][] = [];
  const scopes: DiffScope[] = [];
  const reviewOpts: unknown[] = [];
  const heads = new Map<number, string>();
  const project = {
    id: 'p1',
    worktrees: [] as StoredWorktree[],
    reviewGuidelines: undefined as string | undefined,
  };

  const removedWorktrees: string[] = [];
  const updatedWorktrees: string[] = [];
  /** The head the fetch got, by PR, when it isn't the one GitHub said (a push in between). */
  const fetched = new Map<number, string>();
  /** The PRs GitHub was asked for, by number, each time it was. */
  const overviews: number[] = [];
  /** The PRs GitHub's patches were asked for. */
  const patchCalls: number[] = [];
  /** The source checks made: the root, the head and the paths asked about. */
  const sourceChecks: [string, string, string[]][] = [];
  let nextId = 1;
  const dir = (id: string) => path.join(root, id);

  const pr = (n: number): PrDetails => ({
    number: n,
    title: `PR ${n}`,
    author: 'someone',
    url: `https://github.com/o/r/pull/${n}`,
    headRefName: `topic-${n}`,
    baseRefName: opts.base ?? 'main',
    headSha: heads.get(n) ?? 'aaa',
    body: 'Secret plans',
    isFork: opts.isFork ?? false,
  });

  const ctx = {
    store: {
      get threads() {
        return [...threads.values()];
      },
      thread: (id: string) => threads.get(id),
      project: (id: string) => (id === 'p1' ? project : undefined),
      get projects() {
        return [project];
      },
      createThread: (
        projectId: string,
        title: string,
        modelId: string | undefined,
        worktreeId: string | undefined,
        placement: string,
        extra: Record<string, unknown>,
      ) => {
        if (fail.createThread) throw new Error('store is read-only');
        const id = `t${nextId++}`;
        const t = {
          id,
          projectId,
          title,
          modelId,
          worktreeId: worktreeId ?? null,
          placement,
          ...extra,
        };

        threads.set(id, t);

        return t;
      },
      updateThread: (id: string, patch: object) =>
        Object.assign(threads.get(id), patch),
      attachmentsDir: dir,
    },
    settings: {
      modelFor: () => ({id: 'm1', contextWindow: 100_000}),
      policy: 'ask',
      network: 'on',
      prAutoReview: true,
      prAutoDiagram: true,
      prReviewGuidelines: '',
    },
    threads: {
      running: (id: string) => running.has(id),
      liveSession: (id: string) =>
        running.has(id) ? {cancel: () => running.delete(id)} : null,
      invalidate: () => {},
    },
    agentReviews: {
      settled: (r: unknown) => r,
      start: async (
        parentId: string,
        paths: string[],
        fingerprint: string,
        _diffs: unknown,
        scope: DiffScope,
        startOpts?: unknown,
      ) => {
        log.push([parentId, 'agent-review']);
        scopes.push(scope);
        reviewOpts.push(startOpts);
        await pass('reviewStart');
        await updateReview(dir(parentId), p => ({
          ...p,
          agentReview: {
            reviewThreadId: 'reviewer',
            fingerprint,
            paths,
            startedAt: 0,
            status: 'running',
            activity: [],
          },
        }));
      },
      stop: async (parentId: string) => {
        await pass('stop');
        stopped.push(parentId);
        await updateReview(dir(parentId), p =>
          p.agentReview?.status === 'running'
            ? {...p, agentReview: {...p.agentReview, status: 'stopped'}}
            : p,
        );
      },
    },
    startTurn: async (threadId: string) => {
      const t = threads.get(threadId);
      log.push([t.reviewOf, t.prSlot.kind]);
      running.add(threadId);
    },
    events: {
      push: (name: string, payload: unknown) => pushed.push([name, payload]),
    },
    telemetry: {track: (e: string, p: unknown) => tracked.push([e, p])},
    env: {appSkillsDir: '/app/skills'},
    broadcastWorkspace: () => {},
  };

  const fail = {
    worktree: false,
    createThread: false,
    removeWorktree: false,
    checkout: false,
    updateWorktree: false,
  };

  /** The worktrees whose files were checked out, and the ones whose checkout was stopped. */
  const checkedOut: string[] = [];
  const abortedCheckouts: string[] = [];
  /** Calls held until the test lets them go; each is used once. */
  const gates: {
    worktree?: Promise<void>;
    checkout?: Promise<void>;
    /** Stopping the agent review of the session going behind: what holds a new session's activation. */
    stop?: Promise<void>;
    reviewStart?: Promise<void>;
    updateWorktree?: Promise<void>;
    diffs?: Promise<void>;
    removeWorktree?: Promise<void>;
  } = {};

  const pass = async (name: keyof typeof gates) => {
    const g = gates[name];
    gates[name] = undefined;
    await g;
  };

  const deps: PrReviewDeps = {
    roots: async () => ['/repo'],
    inspect: async (_root, n) => pr(n),
    overview: async (_root, n) => {
      overviews.push(n);

      return {...pr(n), isDraft: false, files: []};
    },
    patchFiles: async (_root, n) => {
      patchCalls.push(n);

      return {
        headSha: heads.get(n) ?? 'aaa',
        files: [
          {
            filename: 'src/a.ts',
            status: 'modified',
            additions: 1,
            deletions: 1,
            patch: '@@ -1 +1 @@\n-one\n+two',
          },
        ],
      };
    },
    listedBase: () => null,
    headSha: async (_root, n) => heads.get(n) ?? 'aaa',
    createWorktree: async (_ctx, _projectId, _n, details) => {
      const p = await details;
      await pass('worktree');
      if (fail.worktree) throw new Error('fetch failed');
      const w = {
        id: `w${p.number}`,
        createdAt: 0,
        repos: [],
        reviewManaged: true,
      } as unknown as StoredWorktree;

      project.worktrees.push(w);

      return {worktree: w, headSha: fetched.get(p.number) ?? p.headSha};
    },
    checkoutWorktree: async (_ctx, _projectId, id, signal) => {
      // Held at its gate until let go, or stopped.
      await Promise.race([
        pass('checkout'),
        new Promise<void>((_, reject) =>
          signal.addEventListener('abort', () => {
            abortedCheckouts.push(id);
            reject(new Error('The checkout was stopped.'));
          }),
        ),
      ]);

      if (fail.checkout) throw new Error('disk full');
      checkedOut.push(id);
    },
    updateWorktree: async (_ctx, _projectId, id, p) => {
      await pass('updateWorktree');
      if (fail.updateWorktree) throw new Error('reset stopped half way');
      updatedWorktrees.push(id);

      return fetched.get(p.number) ?? p.headSha;
    },
    removeWorktree: async (_ctx, _projectId, id) => {
      await pass('removeWorktree');
      if (fail.removeWorktree) throw new Error('worktree is locked');
      removedWorktrees.push(id);
      project.worktrees = project.worktrees.filter(w => w.id !== id);
    },
    deleteThread: async (_ctx, id) => {
      running.delete(id);
      threads.delete(id);
    },
    existingSources: async (root, head, paths) => {
      sourceChecks.push([root, head, [...paths]]);

      return new Set(paths.filter(p => !p.includes('ghost')));
    },
  };

  const prReviews = new PrReviews(ctx as unknown as AppContext, deps);
  // Most tests read an open as the user sees it once the checkout is done: the files are there and the runs started.
  // `openFetched` returns as the host does, once the PR is fetched.
  const openFetched = prReviews.open.bind(prReviews);

  prReviews.open = async (projectId, n) => {
    const s = await openFetched(projectId, n);
    await prReviews.whenCheckedOut(s.threadId);

    return s;
  };

  prReviews.wiring = {
    changedPaths: async () => ['src/a.ts'],
    diffs: async () => {
      await pass('diffs');

      return [
        {original: 'one\n', modified: 'two\n', additions: 1, deletions: 1},
      ];
    },
    generateGuide: async (threadId, _paths, fingerprint, scope) => {
      log.push([threadId, 'guide']);
      scopes.push(scope);
      if (opts.guideDelay)
        await new Promise(resolve => setTimeout(resolve, opts.guideDelay));
      // As the real one does: the guide is saved in the thread's review.
      await updateReview(dir(threadId), p => ({
        ...p,
        guide: {fingerprint, steps: []},
      }));
    },
  };

  return {
    sourceChecks,
    prReviews,
    openFetched,
    deps,
    ctx,
    threads,
    running,
    stopped,
    tracked,
    pushed,
    scopes,
    reviewOpts,
    heads,
    fail,
    gates,
    project,
    removedWorktrees,
    updatedWorktrees,
    overviews,
    patchCalls,
    fetched,
    checkedOut,
    abortedCheckouts,
    started: (id: string) => log.filter(([t]) => t === id).map(([, w]) => w),
    finishGuide: (id: string) =>
      updateReview(dir(id), p => ({
        ...p,
        guide: {fingerprint: 'f', steps: []},
      })),
    /** Slot runs end, having reported nothing. */
    finishSlots: () => running.clear(),
    review: (id: string) => readReview(dir(id)),
    runners: (id: string) =>
      [...threads.values()].filter(
        t => t.reviewOf === id && t.reviewMode === 'slots',
      ),
  };
}

test("opening a second PR stops the first session's running work and keeps its results", async () => {
  const h = prHarness();
  const a = await h.prReviews.open('p1', 1);
  await h.finishGuide(a.threadId);
  const [runner] = h.runners(a.threadId);
  assert.ok(runner && h.running.has(runner.id));

  await h.prReviews.open('p1', 2);
  // The agent review and the slot runs are cancelled; the unfinished diagram run's thread goes.
  assert.deepEqual(h.stopped, [a.threadId]);
  assert.equal(h.running.has(runner.id), false);
  assert.deepEqual(h.runners(a.threadId), []);
  assert.ok((await h.review(a.threadId)).guide);
});

test('reopening starts nothing by itself; Resume starts only what did not finish', async () => {
  const h = prHarness();
  const a = await h.prReviews.open('p1', 1);
  await h.finishGuide(a.threadId);
  const b = await h.prReviews.open('p1', 2);
  const again = await h.prReviews.open('p1', 1);
  assert.equal(again.threadId, a.threadId);
  assert.deepEqual(h.started(a.threadId), ['guide', 'agent-review', 'diagram']);
  // In front all the same: selecting another stops what it runs.
  h.stopped.length = 0;
  await h.prReviews.open('p1', 2);
  assert.deepEqual(h.stopped, [a.threadId]);

  await h.prReviews.resume(a.threadId);
  assert.deepEqual(h.stopped, [a.threadId, b.threadId]);
  assert.deepEqual(h.started(a.threadId), [
    'guide',
    'agent-review',
    'diagram',
    'agent-review',
    'diagram',
  ]);
});

test('reopening leaves a finished diagram, and its run, alone', async () => {
  const h = prHarness();
  const a = await h.prReviews.open('p1', 1);
  await h.finishGuide(a.threadId);
  const [runner] = h.runners(a.threadId);
  h.finishSlots();
  await updateReview(h.ctx.store.attachmentsDir(a.threadId), p => ({
    ...p,
    prSlots: {diagram: {state: 'done', sha: 'aaa'}},
  }));

  await h.prReviews.open('p1', 2);
  await h.prReviews.open('p1', 1);
  await h.prReviews.resume(a.threadId);
  assert.deepEqual(
    h.runners(a.threadId).map(t => t.id),
    [runner!.id],
  );

  assert.deepEqual(h.started(a.threadId), [
    'guide',
    'agent-review',
    'diagram',
    'agent-review',
  ]);
});

test("a same-repo PR's diagram runner is held like a fork's: read-only, no network", async () => {
  const h = prHarness({isFork: false});
  const a = await h.prReviews.open('p1', 1);
  const [runner] = h.runners(a.threadId);
  assert.equal(runner.policy, 'read-only');
  assert.equal(runner.network, 'off');
});

test("a session's runs compare against the PR's base on origin", async () => {
  const h = prHarness({base: 'release/1.x'});
  await h.prReviews.open('p1', 1);
  assert.deepEqual(h.scopes, [
    {stage: 'branch', base: 'origin/release/1.x'},
    {stage: 'branch', base: 'origin/release/1.x'},
  ]);
});

test('slot runners are hidden, held to their policy, with no MCP servers, under a session that has its head', async () => {
  const h = prHarness({isFork: true});
  h.heads.set(1, 'abc123');
  const a = await h.prReviews.open('p1', 1);
  assert.deepEqual(h.threads.get(a.threadId).prReview, {
    prNumber: 1,
    headSha: 'abc123',
  });

  const [runner] = h.runners(a.threadId);
  assert.equal(runner.reviewOf, a.threadId);
  assert.equal(runner.reviewMode, 'slots');
  assert.deepEqual(runner.prSlot, {kind: 'diagram', isFork: true});
  assert.equal(runner.policy, 'read-only');
  assert.equal(runner.network, 'off');
  assert.deepEqual(runner.mcpServers, []);
  assert.equal(runner.worktreeId, a.worktreeId);
  assert.deepEqual((await h.review(a.threadId)).prSlots?.diagram, {
    state: 'working',
    sha: 'abc123',
  });

  await assert.rejects(h.prReviews.retrySlot(a.threadId, 'diagram'), /still/);
});

test('runners an older build started for the e2e video are removed at startup and never resumed', async () => {
  const h = prHarness();
  const a = await h.prReviews.open('p1', 1);
  h.finishSlots();
  // As an older build left it: a video runner, and its slot in the saved review.
  h.threads.set('old-video', {
    id: 'old-video',
    projectId: 'p1',
    reviewOf: a.threadId,
    reviewMode: 'slots',
    prSlot: {kind: 'video', isFork: false},
  });

  await updateReview(h.ctx.store.attachmentsDir(a.threadId), p => ({
    ...p,
    prSlots: {
      ...p.prSlots,
      video: {state: 'working', sha: 'aaa'},
    } as never,
  }));

  // The session's runs stop when another is put in front: the old runner goes with them, whatever it did.
  await h.prReviews.open('p1', 2);
  assert.equal(h.threads.has('old-video'), false);
  assert.equal(
    ((await h.review(a.threadId)).prSlots as Record<string, unknown>).video,
    undefined,
  );

  // Resume starts only what this build makes.
  await h.prReviews.resume(a.threadId);
  assert.equal(
    h.started(a.threadId).some(kind => kind === 'video'),
    false,
  );

  // A fresh start sweeps one left under a session nobody opens.
  const fresh = prHarness();
  fresh.threads.set('left', {
    id: 'left',
    projectId: 'p1',
    reviewOf: 'gone',
    reviewMode: 'slots',
    prSlot: {kind: 'video', isFork: true},
  });

  await fresh.prReviews.list('p1');
  assert.equal(fresh.threads.has('left'), false);
});

test('update marks comments from the old head for re-check', async () => {
  const h = prHarness();
  const a = await h.prReviews.open('p1', 1);
  await assert.rejects(h.prReviews.update(a.threadId), /still working/);
  h.finishSlots();

  await updateReview(h.ctx.store.attachmentsDir(a.threadId), p => ({
    ...p,
    comments: [
      {
        id: 'c1',
        path: 'src/a.ts',
        side: 'new',
        startLine: 1,
        endLine: 1,
        anchor: 0,
        code: 'two',
        text: 'Why?',
        sha: 'aaa',
      },
      {
        id: 'c2',
        path: 'src/a.ts',
        side: 'new',
        startLine: 1,
        endLine: 1,
        anchor: 0,
        code: 'two',
        text: 'Old style',
      },
    ],
  }));

  h.heads.set(1, 'bbb');
  assert.deepEqual(await h.prReviews.check(a.threadId), {
    latestHeadSha: 'bbb',
  });

  assert.equal((await h.prReviews.list('p1'))[0]?.latestHeadSha, 'bbb');

  const next = await h.prReviews.update(a.threadId);
  assert.equal(next.pr.headSha, 'bbb');
  assert.equal(next.latestHeadSha, undefined);
  assert.deepEqual(h.updatedWorktrees, [a.worktreeId]);
  assert.deepEqual(h.threads.get(a.threadId).prReview, {
    prNumber: 1,
    headSha: 'bbb',
  });

  const {comments} = await h.review(a.threadId);
  assert.equal(comments.find(c => c.id === 'c1')?.recheck, true);
  assert.equal(comments.find(c => c.id === 'c2')?.recheck, undefined);
  assert.deepEqual(await h.prReviews.list('p1'), [
    {...next, checkingOut: false},
  ]);
});

test('a failed open leaves no worktree or thread behind', async () => {
  const h = prHarness();
  h.fail.worktree = true;
  await assert.rejects(h.prReviews.open('p1', 1), /fetch failed/);
  assert.equal(h.threads.size, 0);
  assert.deepEqual(h.project.worktrees, []);

  h.fail.worktree = false;
  h.fail.createThread = true;
  await assert.rejects(h.prReviews.open('p1', 1), /read-only/);
  assert.equal(h.threads.size, 0);
  assert.deepEqual(h.removedWorktrees, ['w1']);
  assert.deepEqual(h.project.worktrees, []);
  assert.deepEqual(await h.prReviews.list('p1'), []);
});

test('closing a session removes its runs, its thread and its worktree', async () => {
  const h = prHarness();
  const a = await h.prReviews.open('p1', 1);
  await h.prReviews.close(a.threadId);
  assert.equal(h.threads.size, 0);
  assert.equal(h.running.size, 0);
  assert.deepEqual(h.removedWorktrees, [a.worktreeId]);
  assert.deepEqual(await h.prReviews.list('p1'), []);
  assert.ok(h.pushed.some(([name]) => name === 'prReviewsChanged'));
});

test("telemetry says a review opened and closed, and nothing of the PR's", async () => {
  const h = prHarness();
  const a = await h.prReviews.open('p1', 1);
  await h.prReviews.open('p1', 1);
  await h.prReviews.close(a.threadId);
  const pr = h.tracked.filter(([e]) => e.startsWith('pr_review'));
  assert.deepEqual(pr, [
    ['pr_review_opened', {is_fork: false, reused: false}],
    ['pr_review_opened', {is_fork: false, reused: true}],
    ['pr_review_closed', {}],
  ]);
});

test('a slot run that ends without reporting fails, saying so; a stopped one stays to resume', async () => {
  const h = prHarness();
  const a = await h.prReviews.open('p1', 1);
  const [runner] = h.runners(a.threadId);
  h.prReviews.onThreadEvent(runner!.id, {
    type: 'turn.finished',
    status: 'cancelled',
  } as never);

  await new Promise(r => setTimeout(r, 20));
  assert.equal((await h.review(a.threadId)).prSlots?.diagram?.state, 'working');

  h.prReviews.onThreadEvent(runner!.id, {
    type: 'turn.finished',
    status: 'completed',
  } as never);

  await new Promise(r => setTimeout(r, 20));
  const slot = (await h.review(a.threadId)).prSlots?.diagram;
  assert.equal(slot?.state, 'failed');
  assert.match(slot?.reason ?? '', /without saying/);
});

test("searching threads never finds a hidden one, even the one that's open", () => {
  const meta = (id: string, extra: object = {}) => ({
    id,
    projectId: 'p1',
    title: `Thread ${id}`,
    worktreeId: null,
    placement: 'local',
    updatedAt: 1,
    ...extra,
  });

  const all = [
    meta('plain'),
    meta('session', {prReview: {prNumber: 1}}),
    meta('runner', {reviewOf: 'session', reviewMode: 'slots'}),
  ];

  const ctx = {
    store: {
      activeThreadId: 'session',
      projects: [],
      threadIndex: {all, inProject: () => all},
    },
    cloudHidden: () => false,
    threads: {status: () => 'idle', lastTurnStatus: () => null},
    queue: {list: () => []},
  };

  const found = searchThreadsView(ctx as never, 'thread');
  assert.deepEqual(
    found.map(t => t.id),
    ['plain'],
  );
});

test('the diagram runner reads, and nothing else', () => {
  const session = slotRunnerSession();
  assert.deepEqual(Object.keys(session.tools).sort(), [
    'list_files',
    'read_file',
    'search',
  ]);

  assert.equal(session.policy, 'read-only');
  assert.equal(session.tools.read_file, builtinTools.read_file);
});

test('report_pr_diagram stores a sanitized diagram at the session head, its sources checked there', async () => {
  const h = prHarness();
  (h.ctx as {prReviews?: unknown}).prReviews = h.prReviews;
  const s = await h.prReviews.open('p1', 1);
  const [runner] = h.runners(s.threadId);
  const provider = slotRunnerTools(h.ctx as never, runner!.id)!;
  const result = (await provider.tools.report_pr_diagram!.run(
    {
      components: [
        {
          id: 'a',
          label: 'Gold case service',
          role: 'service',
          change: 'changed',
          sources: [{path: 'src/a.ts'}, {path: 'src/ghost.ts'}],
        },
        {
          id: 'b',
          label: 'Postgres',
          role: 'store',
          change: 'context',
          sources: [{path: 'src/db.ts', line: 4}],
        },
      ],
      links: [{from: 'a', to: 'b', label: 'SQL insert'}],
    },
    {} as never,
  )) as {ok: boolean; output: string};

  assert.equal(result.ok, true, result.output);
  // Checked in the project's repository, where the fetched objects are, at the session's head.
  assert.deepEqual(h.sourceChecks, [
    ['/repo', s.pr.headSha, ['src/ghost.ts', 'src/db.ts']],
  ]);

  const r = await h.review(s.threadId);
  assert.equal(r.prDiagram?.sha, s.pr.headSha);
  assert.ok(isDiagramV2(r.prDiagram?.diagram));
  assert.deepEqual(
    r.prDiagram.diagram.components.map(c => c.sources.map(x => x.path)),
    [['src/a.ts'], ['src/db.ts']],
  );

  assert.match(result.output, /src\/ghost\.ts/);
  assert.equal(r.prSlots?.diagram?.state, 'done');
  assert.ok(
    h.pushed.some(
      ([name, p]) => name === 'reviewChanged' && p.review.prDiagram,
    ),
  );
});

test('the diagram prompt asks for components one hop out, labelled links and flows, with search', () => {
  const pr = {
    number: 3,
    title: 'Gold runs',
    author: 'someone',
    body: '',
    baseRefName: 'main',
    headRefName: 'gold',
    headSha: 'abc',
    isFork: false,
    url: 'https://github.com/o/r/pull/3',
  } as unknown as PrDetails;

  const text = diagramPrompt(pr, {
    scope: {stage: 'branch', base: 'origin/main'},
    paths: ['src/a.ts'],
    loaded: [
      {original: 'one\n', modified: 'two\n', additions: 1, deletions: 1},
    ],
    fingerprint: 'f',
  } as never);

  assert.match(text, /report_pr_diagram/);
  assert.match(text, /component/);
  assert.match(text, /one hop/);
  assert.match(text, /search/i);
  assert.match(text, /flows?/);
  assert.match(text, /report_pr_slot/);
  assert.match(text, /at most one hop/);
  assert.match(text, /zero to four flows/i);
  assert.match(text, /A migration belongs to its store/);
  assert.match(text, /Webhook trigger node/);
  assert.match(text, /Is any box just one changed file\?/);
  assert.match(text, /return step right after the callee's work/);
  assert.match(text, /200 · comparisonId/);
  assert.match(text, /Returns you leave out are drawn automatically/);
  assert.match(text, /async/);
  assert.doesNotMatch(text, /architecture or a flow/);
});

test("the old head's diagram stays until a new one lands", async () => {
  const h = prHarness();
  (h.ctx as {prReviews?: unknown}).prReviews = h.prReviews;
  const a = await h.prReviews.open('p1', 1);
  await h.finishGuide(a.threadId);
  h.finishSlots();
  const old = {
    sha: 'aaa',
    diagram: {
      version: 2 as const,
      components: [],
      boundaries: [],
      links: [],
      flows: [],
    },
  };

  await updateReview(h.ctx.store.attachmentsDir(a.threadId), p => ({
    ...p,
    agentReview: p.agentReview && {...p.agentReview, status: 'done'},
    prSlots: {diagram: {state: 'done', sha: 'aaa'}},
    prDiagram: old,
  }));

  h.heads.set(1, 'bbb');
  await h.prReviews.update(a.threadId);
  await h.prReviews.regenerate(a.threadId);
  assert.deepEqual((await h.review(a.threadId)).prDiagram, old);

  const runner = h.runners(a.threadId).find(t => t.prSlot.kind === 'diagram');

  await slotRunnerTools(
    h.ctx as never,
    runner.id,
  )!.tools.report_pr_diagram!.run(
    {
      components: [
        {id: 'x', label: 'X', role: 'ui', change: 'added', sources: []},
      ],
    },
    {} as never,
  );

  const {prDiagram, prSlots} = await h.review(a.threadId);
  assert.equal(prDiagram?.sha, 'bbb');
  assert.ok(isDiagramV2(prDiagram?.diagram));
  assert.deepEqual(
    prDiagram.diagram.components.map(c => c.id),
    ['x'],
  );

  assert.deepEqual(prSlots?.diagram, {state: 'done', sha: 'bbb'});
});

test('a slot left working with nothing running shows as failed, to try again; the saved one resumes', async () => {
  const h = prHarness();
  const a = await h.prReviews.open('p1', 1);
  const saved = await h.review(a.threadId);
  // Running: shown as it is.
  assert.equal(
    h.prReviews.settled(a.threadId, saved).prSlots?.diagram?.state,
    'working',
  );

  h.finishSlots();
  const shown = h.prReviews.settled(a.threadId, await h.review(a.threadId));
  assert.deepEqual(shown.prSlots?.diagram, {
    state: 'failed',
    reason: 'Stopped before it finished',
    sha: 'aaa',
    cutOff: true,
  });

  assert.equal((await h.review(a.threadId)).prSlots?.diagram?.state, 'working');
});

test("regenerate makes the guide, the PR's review and the diagram again for the new head", async () => {
  const h = prHarness();
  const a = await h.prReviews.open('p1', 1);
  await assert.rejects(h.prReviews.regenerate(a.threadId), /still working/);
  await h.finishGuide(a.threadId);
  h.finishSlots();
  await updateReview(h.ctx.store.attachmentsDir(a.threadId), p => ({
    ...p,
    agentReview: p.agentReview && {...p.agentReview, status: 'done'},
    prSlots: {diagram: {state: 'done', sha: 'aaa'}},
  }));

  h.heads.set(1, 'bbb');
  await h.prReviews.update(a.threadId);
  await h.prReviews.regenerate(a.threadId);

  assert.deepEqual(h.started(a.threadId), [
    'guide',
    'agent-review',
    'diagram',
    'guide',
    'agent-review',
    'diagram',
  ]);

  assert.deepEqual(h.reviewOpts.at(-1), {pr: {isFork: false, headSha: 'bbb'}});
  const {prSlots} = await h.review(a.threadId);
  assert.deepEqual(prSlots?.diagram, {state: 'working', sha: 'bbb'});
});

test('a slow open of a new PR does not take over from a PR selected after it', async () => {
  const h = prHarness();
  const b = await h.prReviews.open('p1', 2);
  const [bRunner] = h.runners(b.threadId);
  const slow = deferred();
  h.gates.worktree = slow.promise;
  const openingA = h.prReviews.open('p1', 1);
  await new Promise(r => setImmediate(r));
  // The user goes back to B while A is still being fetched.
  await h.prReviews.open('p1', 2);
  slow.release();
  const a = await openingA;

  assert.deepEqual(h.started(a.threadId), []);
  assert.deepEqual(h.stopped, []);
  assert.ok(h.running.has(bRunner!.id));
  assert.equal((await h.prReviews.list('p1')).length, 2);

  // Selected later, it starts then.
  await h.prReviews.open('p1', 1);
  assert.deepEqual(h.started(a.threadId), ['guide', 'agent-review', 'diagram']);
});

test("a session's agent review that finishes starting after another was selected is stopped", async () => {
  const h = prHarness();
  const held = deferred();
  h.gates.reviewStart = held.promise;
  const openingA = h.prReviews.open('p1', 1);
  const aId = () =>
    [...h.threads.values()].find(t => t.prReview?.prNumber === 1)?.id;

  await until(() => !!aId() && h.started(aId()!).includes('agent-review'));
  await h.prReviews.open('p1', 2);
  held.release();
  const a = await openingA;

  assert.equal((await h.review(a.threadId)).agentReview?.status, 'stopped');
  assert.deepEqual(h.started(a.threadId), ['guide', 'agent-review']);
  assert.deepEqual(h.runners(a.threadId), []);
});

test('retrying the review waits for a review still starting, rather than starting a second one', async () => {
  const h = prHarness();
  const held = deferred();
  h.gates.reviewStart = held.promise;
  const opening = h.prReviews.open('p1', 1);
  const aId = () =>
    [...h.threads.values()].find(t => t.prReview?.prNumber === 1)?.id;

  // The open's agent review is on its way, not yet marked running.
  await until(() => !!aId() && h.started(aId()!).includes('agent-review'));
  const retry = h.prReviews.retrySlot(aId()!, 'review');
  held.release();

  await assert.rejects(retry, /still running/);
  await opening;
  assert.deepEqual(
    h.started(aId()!).filter(kind => kind === 'agent-review'),
    ['agent-review'],
  );
});

test('regenerating a session puts it in front, so selecting another stops its runs', async () => {
  const h = prHarness();
  const a = await h.prReviews.open('p1', 1);
  await h.finishGuide(a.threadId);
  h.finishSlots();
  await updateReview(h.ctx.store.attachmentsDir(a.threadId), p => ({
    ...p,
    agentReview: p.agentReview && {...p.agentReview, status: 'done'},
    prSlots: {diagram: {state: 'done', sha: 'aaa'}},
  }));

  const b = await h.prReviews.open('p1', 2);
  h.stopped.length = 0;
  await h.prReviews.regenerate(a.threadId);
  assert.deepEqual(h.stopped, [b.threadId]);

  await h.prReviews.open('p1', 2);
  assert.deepEqual(h.stopped, [b.threadId, a.threadId]);
  assert.deepEqual(h.runners(a.threadId), []);
});

test('nothing else starts in a session while it is being updated', async () => {
  const h = prHarness();
  const a = await h.prReviews.open('p1', 1);
  h.finishSlots();
  const held = deferred();
  h.gates.updateWorktree = held.promise;
  h.heads.set(1, 'bbb');
  const updating = h.prReviews.update(a.threadId);

  await assert.rejects(h.prReviews.retrySlot(a.threadId, 'diagram'), /busy/);
  await assert.rejects(h.prReviews.regenerate(a.threadId), /busy/);
  await assert.rejects(h.prReviews.update(a.threadId), /busy/);
  held.release();
  assert.equal((await updating).pr.headSha, 'bbb');
});

test('the guide made in the background reaches the window', async () => {
  // The guide lands after everything else the open started, so no other push carries it.
  const h = prHarness({guideDelay: 30});
  const a = await h.prReviews.open('p1', 1);

  await new Promise(resolve => setTimeout(resolve, 60));
  const push = h.pushed.find(
    ([name, p]) =>
      name === 'reviewChanged' && p.threadId === a.threadId && !!p.review.guide,
  );

  assert.ok(push, 'a reviewChanged with the guide was pushed');
});

test('retrying the diagram makes only the diagram again, in front, and waits for a running one', async () => {
  const h = prHarness();
  const a = await h.prReviews.open('p1', 1);
  await assert.rejects(
    h.prReviews.retrySlot(a.threadId, 'diagram'),
    /still being made/,
  );

  await h.finishGuide(a.threadId);
  h.finishSlots();
  await updateReview(h.ctx.store.attachmentsDir(a.threadId), p => ({
    ...p,
    agentReview: p.agentReview && {...p.agentReview, status: 'done'},
    prSlots: {
      diagram: {state: 'failed', reason: 'the diff would not load', sha: 'aaa'},
    },
  }));

  const b = await h.prReviews.open('p1', 2);
  const before = h.started(a.threadId).length;
  h.stopped.length = 0;
  await h.prReviews.retrySlot(a.threadId, 'diagram');

  assert.deepEqual(h.started(a.threadId).slice(before), ['diagram']);
  assert.deepEqual(h.stopped, [b.threadId]);
  assert.deepEqual((await h.review(a.threadId)).prSlots?.diagram, {
    state: 'working',
    sha: 'aaa',
  });
});

test('retrying the review starts only the agent review again, as a PR review, in front, and waits for a running one', async () => {
  const h = prHarness();
  const a = await h.prReviews.open('p1', 1);
  // The review open started is still running.
  await assert.rejects(
    h.prReviews.retrySlot(a.threadId, 'review'),
    /still running/,
  );

  await h.finishGuide(a.threadId);
  h.finishSlots();
  await updateReview(h.ctx.store.attachmentsDir(a.threadId), p => ({
    ...p,
    agentReview: p.agentReview && {
      ...p.agentReview,
      status: 'failed',
      error: 'overloaded',
    },
    prSlots: {diagram: {state: 'done', sha: 'aaa'}},
  }));

  const b = await h.prReviews.open('p1', 2);
  const before = h.started(a.threadId).length;
  const optsBefore = h.reviewOpts.length;
  h.stopped.length = 0;
  await h.prReviews.retrySlot(a.threadId, 'review');

  assert.deepEqual(h.started(a.threadId).slice(before), ['agent-review']);
  assert.deepEqual(h.reviewOpts.slice(optsBefore), [
    {pr: {isFork: false, headSha: 'aaa'}},
  ]);

  assert.deepEqual(h.stopped, [b.threadId]);
  const review = await h.review(a.threadId);
  assert.equal(review.agentReview?.status, 'running');
  assert.deepEqual(review.prSlots?.diagram, {state: 'done', sha: 'aaa'});
});

test('Done landing while an open still loads the diffs: nothing starts in the closed session afterwards', async () => {
  const h = prHarness();
  const held = deferred();
  h.gates.diffs = held.promise;
  const opening = h.prReviews.open('p1', 1);
  const aId = () =>
    [...h.threads.values()].find(t => t.prReview?.prNumber === 1)?.id;

  await until(() => !!aId() && !h.gates.diffs);
  const id = aId()!;
  // Done is under way (its worktree is being removed) when the diffs arrive.
  const removing = deferred();
  h.gates.removeWorktree = removing.promise;
  const closing = h.prReviews.close(id);
  await until(() => !h.gates.removeWorktree);
  held.release();
  await opening;
  await new Promise(r => setTimeout(r, 20));
  removing.release();
  await closing;

  assert.deepEqual(h.started(id), []);
  assert.equal(h.threads.size, 0);
  assert.deepEqual(h.runners(id), []);
  assert.deepEqual(h.removedWorktrees, ['w1']);
});

test('Done landing while a Resume loads the diffs: no reviewer or slot run is made', async () => {
  const h = prHarness();
  const a = await h.prReviews.open('p1', 1);
  await h.prReviews.open('p1', 2);
  await h.prReviews.open('p1', 1);
  const before = h.started(a.threadId).length;
  const held = deferred();
  h.gates.diffs = held.promise;
  const resuming = h.prReviews.resume(a.threadId);
  await until(() => !h.gates.diffs);

  const removing = deferred();
  h.gates.removeWorktree = removing.promise;
  const closing = h.prReviews.close(a.threadId);
  await until(() => !h.gates.removeWorktree);
  held.release();
  await resuming;
  removing.release();
  await closing;

  assert.deepEqual(h.started(a.threadId).slice(before), []);
  assert.deepEqual(h.runners(a.threadId), []);
  assert.equal(h.threads.get(a.threadId), undefined);
});

test('a PR whose session is being closed is not opened again meanwhile', async () => {
  const h = prHarness();
  const a = await h.prReviews.open('p1', 1);
  const held = deferred();
  h.gates.removeWorktree = held.promise;
  const closing = h.prReviews.close(a.threadId);
  await new Promise(r => setImmediate(r));

  await assert.rejects(h.prReviews.open('p1', 1), /being closed/);
  await assert.rejects(h.prReviews.resume(a.threadId), /gone/);
  await assert.rejects(h.prReviews.close(a.threadId), /already being closed/);
  held.release();
  await closing;
  assert.deepEqual(await h.prReviews.list('p1'), []);
});

test('Done that cannot remove the worktree keeps the session, so it can be tried again', async () => {
  const h = prHarness();
  const a = await h.prReviews.open('p1', 1);
  h.fail.removeWorktree = true;
  await assert.rejects(h.prReviews.close(a.threadId), /locked/);
  assert.ok(h.threads.get(a.threadId));
  assert.equal(h.project.worktrees.length, 1);
  assert.deepEqual(
    (await h.prReviews.list('p1')).map(s => s.threadId),
    [a.threadId],
  );

  h.fail.removeWorktree = false;
  await h.prReviews.close(a.threadId);
  assert.equal(h.threads.size, 0);
  assert.deepEqual(h.removedWorktrees, [a.worktreeId]);
});

test('the first list clears review worktrees no session owns, and sessions whose file cannot be read', async () => {
  const h = prHarness();
  const orphan = {id: 'w-orphan', reviewManaged: true, repos: []};
  const userWorktree = {id: 'w-user', repos: []};
  const broken = {id: 'w-broken', reviewManaged: true, repos: []};
  h.project.worktrees.push(
    orphan as never,
    userWorktree as never,
    broken as never,
  );

  h.threads.set('t-broken', {
    id: 't-broken',
    projectId: 'p1',
    worktreeId: 'w-broken',
    prReview: {prNumber: 9, headSha: 'aaa'},
  });

  h.threads.set('t-runner', {
    id: 't-runner',
    projectId: 'p1',
    reviewOf: 't-broken',
    reviewMode: 'slots',
    prSlot: {kind: 'diagram', isFork: false},
  });

  // Unreadable: not a session.
  mkdirSync(h.ctx.store.attachmentsDir('t-broken'), {recursive: true});
  writeFileSync(
    path.join(h.ctx.store.attachmentsDir('t-broken'), 'pr-session.json'),
    '{not json',
  );

  assert.deepEqual(await h.prReviews.list('p1'), []);
  assert.deepEqual(h.removedWorktrees.sort(), ['w-broken', 'w-orphan']);
  assert.deepEqual(
    h.project.worktrees.map(w => w.id),
    ['w-user'],
  );

  assert.equal(h.threads.size, 0);

  // Once: a session made after it is left alone.
  const a = await h.prReviews.open('p1', 1);
  assert.deepEqual(
    (await h.prReviews.list('p1')).map(s => s.threadId),
    [a.threadId],
  );
});

test("the window's read of a PR and the open after it ask GitHub once", async () => {
  const h = prHarness();
  const shown = await h.prReviews.details('p1', 4);
  assert.equal(shown.number, 4);
  assert.deepEqual(shown.files, []);
  const s = await h.prReviews.open('p1', 4);
  assert.deepEqual(h.overviews, [4]);
  // The session keeps the PR's details only, not the window's extras.
  assert.equal('files' in s.pr, false);
  assert.equal('isDraft' in s.pr, false);
  assert.equal(s.pr.body, 'Secret plans');
});

test("a session's head is the commit its worktree checked out, not what GitHub said a moment before", async () => {
  const h = prHarness();
  // GitHub said aaa; a push landed before the fetch, which got fff.
  h.fetched.set(1, 'fff');
  const s = await h.prReviews.open('p1', 1);
  assert.equal(s.pr.headSha, 'fff');
  assert.equal(h.threads.get(s.threadId).prReview.headSha, 'fff');

  // GitHub's head is another: the next check says so, so Update is offered.
  h.heads.set(1, 'ggg');
  assert.deepEqual(await h.prReviews.check(s.threadId), {latestHeadSha: 'ggg'});
  assert.equal((await h.prReviews.list('p1'))[0]?.latestHeadSha, 'ggg');

  // Update takes the commit it reset onto, here one push past what GitHub said.
  h.fetched.set(1, 'hhh');
  h.finishSlots();
  await h.finishGuide(s.threadId);
  await updateReview(h.ctx.store.attachmentsDir(s.threadId), p => ({
    ...p,
    agentReview: p.agentReview && {...p.agentReview, status: 'done'},
  }));

  const next = await h.prReviews.update(s.threadId);
  assert.equal(next.pr.headSha, 'hhh');
  assert.equal(h.threads.get(s.threadId).prReview.headSha, 'hhh');
});

test('a guide that fails saves why, for Code review to say; starting it again clears it', async () => {
  const h = prHarness();
  const wiring = h.prReviews.wiring!;
  const made = wiring.generateGuide;

  wiring.generateGuide = async () => {
    throw new Error('The model is rate limited.');
  };

  const a = await h.prReviews.open('p1', 1);
  // The failure is saved in the background, after the open answers.
  await new Promise(resolve => setTimeout(resolve, 50));
  const failed = await h.review(a.threadId);
  assert.equal(failed.guide, null);
  assert.equal(failed.guideError, 'The model is rate limited.');

  wiring.generateGuide = made;
  h.finishSlots();
  await h.prReviews.resume(a.threadId);
  await new Promise(resolve => setTimeout(resolve, 50));
  const made2 = await h.review(a.threadId);
  assert.ok(made2.guide);
  assert.equal(made2.guideError, undefined);
});

test('a session is usable once the PR is fetched: no run starts until its files are checked out', async () => {
  const h = prHarness();
  const held = deferred();
  h.gates.checkout = held.promise;

  const s = await h.openFetched('p1', 1);
  // The window hears of it at once: comments, findings and Submit work on the fetched head.
  assert.equal(s.stage, 'fetched');
  assert.equal(s.pr.headSha, 'aaa');
  assert.ok(h.pushed.some(([name]) => name === 'prReviewsChanged'));
  assert.deepEqual(await h.prReviews.changedPaths(s.threadId), ['src/a.ts']);
  assert.equal((await h.prReviews.session(s.threadId))?.stage, 'fetched');
  // Nothing reads the PR's files before they're there.
  await new Promise(r => setTimeout(r, 10));
  assert.deepEqual(h.started(s.threadId), []);
  assert.deepEqual(h.checkedOut, []);
  await assert.rejects(
    h.prReviews.regenerate(s.threadId),
    /still being checked out/,
  );

  await assert.rejects(
    h.prReviews.retrySlot(s.threadId, 'diagram'),
    /still being checked out/,
  );

  await assert.rejects(
    h.prReviews.update(s.threadId),
    /still being checked out/,
  );

  held.release();
  await h.prReviews.whenCheckedOut(s.threadId);
  assert.deepEqual(h.checkedOut, ['w1']);
  assert.equal((await h.prReviews.session(s.threadId))?.stage, 'ready');
  assert.deepEqual(h.started(s.threadId).sort(), [
    'agent-review',
    'diagram',
    'guide',
  ]);
});

test('a checkout that ends after another PR was selected starts nothing until it is selected again', async () => {
  const h = prHarness();
  const held = deferred();
  h.gates.checkout = held.promise;
  const a = await h.openFetched('p1', 1);
  await h.prReviews.open('p1', 2);

  held.release();
  await h.prReviews.whenCheckedOut(a.threadId);
  assert.equal((await h.prReviews.session(a.threadId))?.stage, 'ready');
  assert.deepEqual(h.started(a.threadId), []);

  await h.prReviews.open('p1', 1);
  await until(() => h.started(a.threadId).includes('agent-review'));
});

test('Done while the files are checked out stops the checkout and removes the half-made worktree', async () => {
  const h = prHarness();
  h.gates.checkout = new Promise(() => {});
  const s = await h.openFetched('p1', 1);

  await h.prReviews.close(s.threadId);
  assert.deepEqual(h.abortedCheckouts, ['w1']);
  assert.deepEqual(h.removedWorktrees, ['w1']);
  assert.equal(h.threads.size, 0);
  assert.deepEqual(h.started(s.threadId), []);
  assert.deepEqual(h.runners(s.threadId), []);
});

test('a failed checkout says why; Resume checks the files out again and then starts the runs', async () => {
  const h = prHarness();
  h.fail.checkout = true;
  const s = await h.prReviews.open('p1', 1);

  const failed = await h.prReviews.session(s.threadId);
  assert.equal(failed?.stage, 'failed');
  assert.equal(failed?.checkoutError, 'disk full');
  assert.deepEqual(h.started(s.threadId), []);
  await assert.rejects(
    h.prReviews.regenerate(s.threadId),
    /couldn’t be checked out/,
  );

  h.fail.checkout = false;
  await h.prReviews.resume(s.threadId);
  await h.prReviews.whenCheckedOut(s.threadId);
  const ready = await h.prReviews.session(s.threadId);
  assert.equal(ready?.stage, 'ready');
  assert.equal(ready?.checkoutError, undefined);
  assert.deepEqual(h.started(s.threadId).sort(), [
    'agent-review',
    'diagram',
    'guide',
  ]);
});

test('Update after a failed checkout checks the new head out, and the session is ready', async () => {
  const h = prHarness();
  h.fail.checkout = true;
  const s = await h.prReviews.open('p1', 1);
  h.heads.set(1, 'bbb');

  const next = await h.prReviews.update(s.threadId);
  assert.equal(next.stage, 'ready');
  assert.equal(next.pr.headSha, 'bbb');
  assert.equal(next.checkoutError, undefined);
});

test('a checkout the app stopped in the middle shows as failed at the next start, to Resume', async () => {
  const h = prHarness();
  h.gates.checkout = new Promise(() => {});
  const s = await h.openFetched('p1', 1);

  // The app starts again: a new PrReviews on the same records.
  const again = new PrReviews(h.ctx as unknown as AppContext, h.deps);
  const [listed] = await again.list('p1');
  assert.equal(listed?.stage, 'failed');
  assert.match(listed?.checkoutError ?? '', /app stopped/);
  assert.equal(listed?.threadId, s.threadId);
});

test("GitHub's patches are kept by the head they were read at, and asked for without waiting on the details", async () => {
  const h = prHarness();
  const got = await h.prReviews.files('p1', 1);
  assert.equal(got.headSha, 'aaa');
  assert.deepEqual(
    got.files.map(f => f.filename),
    ['src/a.ts'],
  );

  assert.deepEqual(h.patchCalls, [1]);
  assert.deepEqual(h.overviews, []);
  // Details read a moment ago name the same head: the kept patches serve.
  await h.prReviews.details('p1', 1);
  await h.prReviews.files('p1', 1);
  assert.deepEqual(h.patchCalls, [1]);
  // The PR moved on: details name another head, so GitHub is asked again.
  h.heads.set(2, 'bbb');
  await h.prReviews.details('p1', 2);
  assert.equal((await h.prReviews.files('p1', 2)).headSha, 'bbb');
  assert.deepEqual(h.patchCalls, [1, 2]);
});

test('Done landing while a new session is being activated stops its checkout and removes its worktree', async () => {
  const h = prHarness();
  await h.prReviews.open('p1', 1);
  h.gates.checkout = new Promise(() => {});
  // Making the second session active waits on the first one's runs stopping.
  const held = deferred();
  h.gates.stop = held.promise;
  const opening = h.openFetched('p1', 2);
  await until(() => !h.gates.stop);
  // Listed and pushed by now, so the window can offer Done on it.
  const [second] = await h.prReviews.list('p1');
  assert.equal(second?.pr.number, 2);

  await h.prReviews.close(second.threadId);
  assert.deepEqual(h.abortedCheckouts, ['w2']);
  assert.deepEqual(h.removedWorktrees, ['w2']);

  held.release();
  await opening;
  await new Promise(r => setTimeout(r, 10));
  assert.deepEqual(h.checkedOut, ['w1']);
  assert.deepEqual(h.started(second.threadId), []);
  assert.equal(h.threads.has(second.threadId), false);
});

test('a diagram reported while Done closes the session writes nothing into the folder it removed', async () => {
  const h = prHarness();
  (h.ctx as {prReviews?: unknown}).prReviews = h.prReviews;
  const s = await h.prReviews.open('p1', 1);
  const [runner] = h.runners(s.threadId);
  const held = deferred();
  let asked = false;

  h.prReviews.wiring!.changedPaths = async () => {
    asked = true;
    await held.promise;

    return ['src/a.ts'];
  };

  const provider = slotRunnerTools(h.ctx as never, runner!.id)!;
  const reported = provider.tools.report_pr_diagram!.run(
    {
      components: [
        {id: 'a', label: 'A', role: 'ui', change: 'added', sources: []},
      ],
    },
    {} as never,
  ) as Promise<{ok: boolean; output: string}>;

  await until(() => asked);
  await h.prReviews.close(s.threadId);
  assert.equal(h.prReviews.accepting(s.threadId), false);
  held.release();

  const result = await reported;
  assert.equal(result.ok, false);
  assert.match(result.output, /closed/);
  assert.equal(existsSync(h.ctx.store.attachmentsDir(s.threadId)), false);
});

test('Done waits for a review write already on its way, then removes the folder it made again', async () => {
  const h = prHarness();
  const s = await h.prReviews.open('p1', 1);
  const dir = h.ctx.store.attachmentsDir(s.threadId);
  // Writes queued before Done began, landing after the thread is deleted.
  const writing = updateReview(dir, p => p);
  const late = updateReview(dir, p => ({...p, guideError: 'late'}));
  await h.prReviews.close(s.threadId);
  await writing;
  await late;
  assert.equal(existsSync(dir), false);
});

test('a slot run ending while Done closes its session writes nothing', async () => {
  const h = prHarness();
  const s = await h.prReviews.open('p1', 1);
  const [runner] = h.runners(s.threadId);
  h.gates.removeWorktree = new Promise(() => {});
  const closing = h.prReviews.close(s.threadId);
  assert.equal(h.prReviews.accepting(s.threadId), false);
  const before = (await h.review(s.threadId)).prSlots;
  assert.equal(before?.diagram?.state, 'working');
  h.prReviews.onThreadEvent(runner!.id, {
    type: 'turn.finished',
    status: 'completed',
  } as never);

  await new Promise(r => setTimeout(r, 20));
  assert.deepEqual((await h.review(s.threadId)).prSlots, before);
  void closing;
});

test('a checkout whose end could not be saved is marked failed, and the list says whether a checkout runs', async () => {
  const h = prHarness();
  h.gates.checkout = deferred().promise;
  const s = await h.openFetched('p1', 1);
  const [listed] = await h.prReviews.list('p1');
  assert.equal(listed?.stage, 'fetched');
  assert.equal(listed?.checkingOut, true);
  // Never saved: it's the host's to say each time it lists.
  assert.equal(
    'checkingOut' in
      JSON.parse(
        readFileSync(
          path.join(h.ctx.store.attachmentsDir(s.threadId), 'pr-session.json'),
          'utf8',
        ),
      ),
    false,
  );

  await h.prReviews.close(s.threadId);

  // A checkout that fails, where saving that it did fails too.
  const h2 = prHarness();
  h2.fail.checkout = true;
  const r2 = h2.prReviews as unknown as {
    setStage: (...a: unknown[]) => Promise<unknown>;
  };

  const real = r2.setStage.bind(h2.prReviews);
  let n = 0;

  r2.setStage = async (...a: unknown[]) => {
    if (n++ === 0) throw new Error('disk full');

    return real(...a);
  };

  const s2 = await h2.prReviews.open('p1', 1);
  const saved = await h2.prReviews.session(s2.threadId);
  assert.equal(saved?.stage, 'failed');
  assert.match(saved?.checkoutError ?? '', /without saving/);
  const [after] = await h2.prReviews.list('p1');
  assert.equal(after?.checkingOut, false);
});

test('an Update that fails part way leaves the session failed, so Retry checks the files out again', async () => {
  const h = prHarness();
  const s = await h.prReviews.open('p1', 1);
  await h.finishGuide(s.threadId);
  h.finishSlots();
  await updateReview(h.ctx.store.attachmentsDir(s.threadId), p => ({
    ...p,
    agentReview: p.agentReview && {...p.agentReview, status: 'done'},
  }));

  h.heads.set(1, 'bbb');
  h.fail.updateWorktree = true;
  await assert.rejects(h.prReviews.update(s.threadId), /half way/);
  const failed = await h.prReviews.session(s.threadId);
  assert.equal(failed?.stage, 'failed');
  assert.match(failed?.checkoutError ?? '', /update failed/);
  await assert.rejects(
    h.prReviews.regenerate(s.threadId),
    /couldn’t be checked out/,
  );

  h.checkedOut.length = 0;
  await h.prReviews.resume(s.threadId);
  await h.prReviews.whenCheckedOut(s.threadId);
  assert.deepEqual(h.checkedOut, ['w1']);
  assert.equal((await h.prReviews.session(s.threadId))?.stage, 'ready');
});

/** Lets pending work run for a while, for tests that check nothing more starts. */
const settle = async () => {
  for (let i = 0; i < 50; i++) await new Promise(r => setImmediate(r));
};

test('auto review off: opening a PR starts no review', async () => {
  const h = prHarness();
  h.ctx.settings.prAutoReview = false;
  const a = await h.prReviews.open('p1', 1);
  await settle();

  assert.ok(!h.started(a.threadId).includes('agent-review'));
  assert.ok(h.started(a.threadId).includes('diagram'));
  assert.ok(h.started(a.threadId).includes('guide'));
  assert.equal((await h.review(a.threadId)).agentReview, null);
});

test('auto diagram off: opening a PR starts no diagram', async () => {
  const h = prHarness();
  h.ctx.settings.prAutoDiagram = false;
  const a = await h.prReviews.open('p1', 1);
  await settle();

  assert.ok(!h.started(a.threadId).includes('diagram'));
  assert.ok(h.started(a.threadId).includes('agent-review'));
  assert.ok(h.started(a.threadId).includes('guide'));
  assert.deepEqual(h.runners(a.threadId), []);
  assert.equal((await h.review(a.threadId)).prSlots?.diagram, undefined);
});

test("auto review off: a stopped review isn't resumed on re-activation or Resume", async () => {
  const h = prHarness();
  const a = await h.prReviews.open('p1', 1);
  await h.finishGuide(a.threadId);
  h.finishSlots();
  // Opening another stops this one's review.
  await h.prReviews.open('p1', 2);
  assert.equal((await h.review(a.threadId)).agentReview?.status, 'stopped');

  h.ctx.settings.prAutoReview = false;
  await h.prReviews.open('p1', 1);
  await h.prReviews.resume(a.threadId);
  await settle();

  assert.deepEqual(
    h.started(a.threadId).filter(kind => kind === 'agent-review'),
    ['agent-review'],
  );

  assert.equal((await h.review(a.threadId)).agentReview?.status, 'stopped');
});

test('switch turned on while open starts nothing until the next activation', async () => {
  const h = prHarness();
  h.ctx.settings.prAutoReview = false;
  h.ctx.settings.prAutoDiagram = false;
  const a = await h.prReviews.open('p1', 1);
  await h.finishGuide(a.threadId);

  h.ctx.settings.prAutoReview = true;
  h.ctx.settings.prAutoDiagram = true;
  await settle();
  assert.deepEqual(h.started(a.threadId), ['guide']);

  // Resume is the next activation that starts what didn't run.
  await h.prReviews.resume(a.threadId);
  assert.ok(h.started(a.threadId).includes('agent-review'));
  assert.ok(h.started(a.threadId).includes('diagram'));
});

/** A session whose open's runs all ended, its review failed, so it can be retried. */
async function retryable(h: ReturnType<typeof prHarness>) {
  const a = await h.prReviews.open('p1', 1);
  await h.finishGuide(a.threadId);
  h.finishSlots();
  await updateReview(h.ctx.store.attachmentsDir(a.threadId), p => ({
    ...p,
    agentReview: p.agentReview && {
      ...p.agentReview,
      status: 'failed',
      error: 'overloaded',
    },
    prSlots: {diagram: {state: 'done', sha: 'aaa'}},
  }));

  return a;
}

test("retry review with guidelines puts them in the reviewer's first message and records editedGuidelines", async () => {
  const h = prHarness();
  const a = await retryable(h);
  await h.prReviews.retrySlot(a.threadId, 'review', {
    guidelines: {all: 'Flag missing tests.', repo: 'Use n8n naming.'},
  });

  assert.deepEqual(h.reviewOpts.at(-1), {
    pr: {
      isFork: false,
      headSha: 'aaa',
      guidelines: guidelinesSection('Flag missing tests.', 'Use n8n naming.'),
      editedGuidelines: true,
    },
  });
});

test('retry review with guidelines equal to the settings records no editedGuidelines', async () => {
  const h = prHarness();
  h.ctx.settings.prReviewGuidelines = 'Flag missing tests.';
  h.project.reviewGuidelines = 'Use n8n naming.';
  const a = await retryable(h);
  await h.prReviews.retrySlot(a.threadId, 'review', {
    guidelines: {all: 'Flag missing tests.', repo: 'Use n8n naming.'},
  });

  assert.deepEqual(h.reviewOpts.at(-1), {
    pr: {
      isFork: false,
      headSha: 'aaa',
      guidelines: guidelinesSection('Flag missing tests.', 'Use n8n naming.'),
    },
  });
});

test('retry review without options uses the saved settings and project guidelines', async () => {
  const h = prHarness();
  h.ctx.settings.prReviewGuidelines = 'Flag missing tests.';
  const a = await retryable(h);
  const expected = (repo: string) => ({
    pr: {
      isFork: false,
      headSha: 'aaa',
      guidelines: guidelinesSection('Flag missing tests.', repo),
    },
  });

  // The open's run read them too.
  assert.deepEqual(h.reviewOpts[0], expected(''));
  // Read when the run starts, not when the session opened.
  h.project.reviewGuidelines = 'Use n8n naming.';
  await h.prReviews.retrySlot(a.threadId, 'review');
  assert.deepEqual(h.reviewOpts.at(-1), expected('Use n8n naming.'));
});

test('retry with guidelines while a review runs is refused and changes nothing', async () => {
  const h = prHarness();
  const a = await h.prReviews.open('p1', 1);
  const before = await h.review(a.threadId);
  const opts = h.reviewOpts.length;

  await assert.rejects(
    h.prReviews.retrySlot(a.threadId, 'review', {
      guidelines: {all: 'Something else.', repo: ''},
    }),
    /still running/,
  );

  assert.equal(h.reviewOpts.length, opts);
  assert.deepEqual(
    (await h.review(a.threadId)).agentReview,
    before.agentReview,
  );
});

test('diagram retry works when the diagram never started (switch off)', async () => {
  const h = prHarness();
  h.ctx.settings.prAutoDiagram = false;
  const a = await h.prReviews.open('p1', 1);
  await settle();
  assert.equal((await h.review(a.threadId)).prSlots?.diagram, undefined);

  await h.prReviews.retrySlot(a.threadId, 'diagram');
  assert.ok(h.started(a.threadId).includes('diagram'));
  assert.deepEqual((await h.review(a.threadId)).prSlots?.diagram, {
    state: 'working',
    sha: 'aaa',
  });
});

test('retry review with guidelines differing from the settings only in surrounding whitespace records no editedGuidelines', async () => {
  const h = prHarness();
  h.ctx.settings.prReviewGuidelines = 'Flag missing tests.';
  h.project.reviewGuidelines = 'Use n8n naming.';
  const a = await retryable(h);
  await h.prReviews.retrySlot(a.threadId, 'review', {
    guidelines: {all: '  Flag missing tests.\n', repo: 'Use n8n naming.  '},
  });

  assert.deepEqual(h.reviewOpts.at(-1), {
    pr: {
      isFork: false,
      headSha: 'aaa',
      guidelines: guidelinesSection('Flag missing tests.', 'Use n8n naming.'),
    },
  });
});
