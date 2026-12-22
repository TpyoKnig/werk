import assert from 'node:assert/strict';
import {execFileSync} from 'node:child_process';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {test, type TestContext} from 'node:test';

import type {AppContext} from '../src/app-context.ts';
import {orchestratorFileTools} from '../src/issues/orchestrator-files.ts';

function fixture(t: TestContext) {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), 'project-files-')));
  t.after(() => rmSync(dir, {recursive: true, force: true}));
  const main = join(dir, 'main');
  mkdirSync(main);
  const thread = {
    projectId: 'p',
    orchestratorGroupId: 'g',
    worktreeId: null,
    archivedAt: undefined as number | undefined,
  };

  const group = {id: 'g', worktreeIds: ['a']};
  const trees = ['a', 'b', 'unassigned'].map(id => ({
    id,
    repos: [{path: join(dir, id), repoRoot: main}],
    placement: undefined as string | undefined,
  }));

  const project = {
    id: 'p',
    sources: [{kind: 'folder', name: 'source', path: main}],
    groups: [group, {id: 'other', worktreeIds: ['b']}],
    worktrees: trees,
  };

  const ctx = {
    store: {thread: () => thread, project: () => project, threads: []},
    env: {},
    cloudHidden: () => false,
    bots: {ofProject: () => false},
    settings: {featureFlag: () => true, secretValues: () => ['stored-secret']},
    mcp: {},
  };

  const tool = orchestratorFileTools(ctx as unknown as AppContext, 'parent')
    .tools.project_files;

  assert.ok(tool);
  const run = (input: unknown) => tool.run(input, {} as never);

  return {dir, main, thread, group, project, ctx, run};
}

test('plain Personal reads handoffs with bounded, redacted output, not metadata or links', async t => {
  const {dir, main, project, run} = fixture(t);
  project.worktrees = [];
  mkdirSync(join(main, '.cache'));
  const path = '.cache/pr-policy-handoff.md';
  writeFileSync(join(main, path), 'ready stored-secret');
  writeFileSync(join(main, 'large'), 'x'.repeat(100000));
  writeFileSync(join(dir, 'outside'), 'private');
  mkdirSync(join(main, '.git'));
  writeFileSync(join(main, '.git', 'config'), 'private');
  symlinkSync(dir, join(main, 'escape'));
  symlinkSync(join(dir, 'outside'), join(main, 'link'));
  const listing = await run({action: 'list'});
  assert.match(listing.output, /\.cache/);
  assert.doesNotMatch(listing.output, /\.git|escape|link/);
  assert.equal((await run({action: 'read', path})).output, 'ready [redacted]');
  const large = await run({action: 'read', path: 'large'});
  assert.match(large.output, /truncated/);
  assert.ok(large.output.length < 66000);
  for (const bad of [
    '../outside',
    join(dir, 'outside'),
    '.git/config',
    'escape/outside',
    'link',
    '../main/' + path,
  ])
    assert.equal((await run({action: 'read', path: bad})).ok, false, bad);
  assert.equal((await run({action: 'log'})).ok, false);
  assert.equal(
    (await run({action: 'read', path, command: 'git status'})).ok,
    false,
  );
});

test('only current local group members, rechecked after pending reads', async t => {
  const {dir, project, run, group, thread, ctx} = fixture(t);

  for (const tree of project.worktrees) {
    mkdirSync(join(dir, tree.id));
    writeFileSync(join(dir, tree.id, 'note'), tree.id);
  }

  const read = (worktreeId?: string) =>
    run({action: 'read', path: 'note', worktreeId});

  assert.equal((await read('a')).output, 'a');
  for (const id of [undefined, 'b', 'unassigned', 'main'])
    assert.equal((await read(id)).ok, false);
  const pending = read('a');
  group.worktreeIds = ['unassigned'];
  assert.equal((await pending).ok, false);
  assert.equal((await read('unassigned')).output, 'unassigned');
  group.worktreeIds = ['a'];
  thread.archivedAt = 1;
  assert.equal((await read('a')).ok, false);
  thread.archivedAt = undefined;
  ctx.bots.ofProject = () => true;
  assert.equal((await read('a')).ok, false);
  ctx.bots.ofProject = () => false;
  const [first] = project.worktrees;
  assert.ok(first);
  first.placement = 'cloud';
  assert.equal((await read('a')).ok, false);
});

test('Git log and diffs use only the selected checkout, never external helpers', async t => {
  const {dir, main, run} = fixture(t);
  const tree = join(dir, 'a');
  const git = (cwd: string, ...args: string[]) =>
    execFileSync(
      'git',
      [
        '-c',
        'user.name=Test',
        '-c',
        'user.email=test@example.com',
        '-c',
        'commit.gpgSign=false',
        ...args,
      ],
      {cwd, stdio: 'pipe'},
    );

  git(main, 'init');
  writeFileSync(join(main, 'note'), 'start\n');
  git(main, 'add', 'note');
  git(main, 'commit', '-m', 'initial');
  git(main, 'worktree', 'add', '-b', 'child', tree);
  writeFileSync(join(tree, 'note'), 'committed\n');
  git(tree, 'commit', '-am', 'child work');
  writeFileSync(join(tree, 'note'), 'pending\n');
  writeFileSync(join(tree, '.gitattributes'), 'note diff=test filter=test\n');
  const helper = 'touch ' + join(dir, 'ran');
  git(tree, 'config', 'diff.external', helper);
  git(tree, 'config', 'diff.test.textconv', helper);
  const base = {worktreeId: 'a', action: 'diff'};
  assert.match((await run({...base, action: 'log'})).output, /child work/);
  assert.match((await run({...base, commits: 1})).output, /\+committed/);
  assert.match((await run(base)).output, /\+pending/);
  git(tree, 'config', 'filter.test.clean', helper);
  assert.equal((await run(base)).ok, false);
  assert.ok(!existsSync(join(dir, 'ran')));
  writeFileSync(join(tree, '.git'), 'gitdir: ' + join(main, '.git') + '\n');
  assert.equal((await run({...base, action: 'log'})).ok, false);
});
