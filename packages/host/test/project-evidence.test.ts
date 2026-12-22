import assert from 'node:assert/strict';
import {execFileSync} from 'node:child_process';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {it} from 'node:test';

import type {AppContext} from '../src/app-context';
import {projectEvidence} from '../src/issues/project-evidence';

it('keeps the implicit project separate and reads only visible evidence', async () => {
  const project = {
    id: 'p',
    sources: [],
    memoryOff: false,
    groups: [{id: 'g', name: 'Shipping', worktreeIds: ['assigned']}],
    worktrees: ['assigned', 'free'].map(id => ({id, repos: []})),
  };

  const queries: string[] = [];
  const reads: string[] = [];
  const ctx = {
    store: {
      project: () => project,
      threads: [
        {id: 'main'},
        {id: 'other', worktreeId: 'free'},
        {id: 'hidden', worktreeId: 'assigned', privateTo: 'bot'},
        {id: 'archived', worktreeId: 'assigned', archivedAt: 1},
        {id: 'linked', worktreeId: 'assigned', issue: {id: 'ENG-1'}},
      ].map(t => ({...t, projectId: 'p', title: t.id})),
    },
    settings: {secretValues: () => []},
    mcp: {},
    env: {},
    cloudHidden: () => false,
    memory: {
      find: ({scopes}: {scopes: {projectId: string}[]}) => {
        const scope = scopes[0]?.projectId ?? '';
        queries.push(scope);

        return [{text: scope}, {text: 'restricted', visibility: 'team:other'}];
      },
    },
    threads: {
      status: () => 'idle',
      peekHistory: (id: string) => {
        reads.push(id);

        return [
          {role: 'assistant', content: 'Done.'},
          {
            role: 'assistant',
            content: [{type: 'tool-call', input: 'not for display'}],
          },
        ];
      },
    },
  } as unknown as AppContext;

  await assert.rejects(projectEvidence(ctx, 'p', 'missing'), /not found/);
  const selected = await projectEvidence(ctx, 'p', 'g');
  assert.deepEqual(reads, ['linked']);
  assert.deepEqual(selected.memories, ['p']);
  assert.equal(selected.threads[0]?.latest, 'Done.');
  assert.equal(selected.threads[0]?.issueId, 'ENG-1');
  project.memoryOff = true;
  const implicit = await projectEvidence(ctx, 'p', 'default');
  assert.deepEqual(queries, ['p']);
  assert.deepEqual(
    implicit.worktrees.map(w => w.id),
    ['main', 'free'],
  );

  assert.deepEqual(
    implicit.threads.map(t => t.id),
    ['main', 'other'],
  );
});

it('inspects a project folder inside a larger repo, but never a parent of a managed worktree', async () => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'evidence-')));

  try {
    execFileSync('git', ['init', '-q', '-b', 'trunk', root]);
    const folder = join(root, 'packages', 'foo');
    const gone = join(root, 'worktrees', 'gone');
    mkdirSync(folder, {recursive: true});
    mkdirSync(gone, {recursive: true});
    const git = (...args: string[]) =>
      execFileSync('git', [
        '-C',
        root,
        '-c',
        'user.name=Test',
        '-c',
        'user.email=test@example.com',
        ...args,
      ]);

    git('commit', '-qm', 'base', '--allow-empty');
    git('branch', 'main');
    writeFileSync(join(folder, 'committed'), 'included');
    writeFileSync(join(root, 'outside'), 'excluded');
    git('add', '.');
    git('commit', '-qm', 'change both');
    writeFileSync(join(folder, 'local'), 'included');
    writeFileSync(join(root, 'other'), 'excluded');

    const ctx = {
      store: {
        project: () => ({
          id: 'p',
          memoryOff: true,
          sources: [{kind: 'folder', path: folder}],
          worktrees: [{id: 'w', repos: [{path: gone, branch: 'feature'}]}],
        }),
        threads: [],
      },
      settings: {secretValues: () => []},
      mcp: {},
      env: {},
      cloudHidden: () => false,
    } as unknown as AppContext;

    const brief = await projectEvidence(ctx, 'p', 'default');
    assert.deepEqual(
      brief.worktrees.map(w => [w.id, w.branch]),
      [
        ['main', 'trunk'],
        ['w', 'feature'],
      ],
    );

    assert.deepEqual(brief.worktrees[0]?.changes.slice().sort(), [
      'packages/foo/committed',
      'packages/foo/local',
    ]);

    assert.deepEqual(brief.warnings, [
      'Some local folders could not be inspected with Git.',
    ]);
  } finally {
    rmSync(root, {recursive: true, force: true});
  }
});

for (const driver of ['clean', 'process']) {
  it(`skips Git status when a ${driver} filter is configured`, async t => {
    const root = realpathSync(mkdtempSync(join(tmpdir(), 'evidence-')));
    t.after(() => rmSync(root, {recursive: true, force: true}));
    const git = (...args: string[]) =>
      execFileSync('git', ['-C', root, ...args]);

    git('init', '-q');
    writeFileSync(join(root, 'note'), 'old');
    git('add', 'note');
    writeFileSync(join(root, '.gitattributes'), 'note filter=test\n');
    git('config', 'filter.test.' + driver, 'touch invoked; cat');
    writeFileSync(join(root, 'note'), 'new');

    const ctx = {
      store: {
        project: () => ({
          id: 'p',
          memoryOff: true,
          sources: [{kind: 'folder', path: root}],
        }),
        threads: [],
      },
      settings: {secretValues: () => []},
      mcp: {},
      env: {},
      cloudHidden: () => false,
    } as unknown as AppContext;

    const brief = await projectEvidence(ctx, 'p', 'default');
    assert.equal(existsSync(join(root, 'invoked')), false);
    assert.deepEqual(brief.worktrees[0]?.changes, []);
    assert.deepEqual(brief.warnings, [
      'Some local folders could not be inspected with Git.',
    ]);
  });
}
