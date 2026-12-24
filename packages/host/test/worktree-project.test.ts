import assert from 'node:assert/strict';
import {execFileSync} from 'node:child_process';
import {
  mkdirSync,
  mkdtempSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {test} from 'node:test';

import {createHost} from '../src/index.ts';
import type {StoredProject} from '../src/stores/workspace-store.ts';
import {threadWorktreeHost} from '../src/worktrees/thread-move.ts';
import {testEnv} from './host-env.ts';

const git = (cwd: string, ...args: string[]) =>
  execFileSync('git', args, {cwd, encoding: 'utf8'}).trim();

test("a worktree a thread makes stays in the thread's project", async () => {
  const base = realpathSync(mkdtempSync(join(tmpdir(), 'werk-wt-project-')));
  const repo = join(base, 'repo');
  mkdirSync(repo);
  git(repo, 'init', '-q', '-b', 'main');
  writeFileSync(join(repo, 'README.md'), 'hello\n');
  git(repo, 'add', '.');
  git(
    repo,
    '-c',
    'user.name=Test',
    '-c',
    'user.email=test@example.com',
    'commit',
    '-q',
    '-m',
    'init',
  );

  const host = await createHost({
    env: testEnv(join(base, 'data')),
    loadCatalog: false,
  });

  try {
    const {store} = host.context;
    await host.context.settings.update({featureFlags: {projects: true}});
    const project = store.createProject({
      name: 'demo',
      sources: [{kind: 'folder', path: repo}],
    });

    store.saveWorkspaceGroup(project.id, {
      id: 'release',
      name: 'Release',
      description: '',
      notes: '',
      worktreeIds: [],
      issueIds: [],
      linearProjectIds: [],
    });

    const groupOf = (branch: string) => {
      const p = store.project(project.id)!;
      const tree = p.worktrees?.find(w => w.repos[0]?.branch === branch);
      assert.ok(tree, branch);

      return p.groups?.find(g => g.worktreeIds.includes(tree.id))?.id;
    };

    store.saveWorkspaceGroup(project.id, {
      id: 'spike',
      name: 'Spike',
      description: '',
      notes: '',
      worktreeIds: [],
      issueIds: [],
      linearProjectIds: [],
    });

    const move = async (threadId: string, branch: string, to?: string) => {
      const mover = threadWorktreeHost(host.context, threadId);
      const plan = await mover.plan({
        action: 'create',
        branch,
        ...(to && {project: to}),
      });

      assert.equal(plan.action, 'create');

      return {
        plan,
        text: await mover.apply({domain: 'worktree', ...plan, carry: false}),
      };
    };

    // From a thread of the project without a worktree, then from that worktree to the next one.
    const thread = store.createThread(project.id, 'Task');
    store.moveThreadToGroup(project.id, 'release', thread.id);
    const one = await move(thread.id, 'feat/one');
    assert.equal(groupOf('feat/one'), 'release');
    // The project goes by its own field: a long name must not push `to` past its limit.
    assert.equal(one.plan.to, 'a new worktree on feat/one');
    assert.equal(one.plan.groupName, 'Release');
    assert.match(one.text, /The new worktree is in the project Release\./);
    await move(thread.id, 'feat/two');
    assert.equal(groupOf('feat/two'), 'release');

    // Another project by name or by id, or none, when the agent says so.
    const named = await move(thread.id, 'feat/named', 'spike');
    assert.equal(groupOf('feat/named'), 'spike');
    assert.equal(named.plan.groupName, 'Spike');
    assert.match(named.text, /in the project Spike/);
    const byId = store.createThread(project.id, 'By id');
    await move(byId.id, 'feat/by-id', 'Release');
    assert.equal(groupOf('feat/by-id'), 'release');
    const none = await move(thread.id, 'feat/none', 'default');
    assert.equal(groupOf('feat/none'), undefined);
    assert.equal(none.plan.to, 'a new worktree on feat/none');
    assert.match(none.text, /The new worktree is in No project\./);

    await assert.rejects(
      async () =>
        threadWorktreeHost(host.context, thread.id).plan({
          action: 'create',
          branch: 'feat/unknown',
          project: 'Nope',
        }),
      /No project matches "Nope"/,
    );

    // A thread in no project makes a worktree in no project.
    const loose = store.createThread(project.id, 'Loose');
    await move(loose.id, 'feat/loose');
    assert.equal(groupOf('feat/loose'), undefined);

    // A project deleted after the plan leaves the worktree in No project, and says so.
    const mover = threadWorktreeHost(host.context, loose.id);
    const late = await mover.plan({
      action: 'create',
      branch: 'feat/late',
      project: 'Spike',
    });

    assert.equal(late.action, 'create');
    store.deleteWorkspaceGroup(project.id, 'spike');
    const text = await mover.apply({domain: 'worktree', ...late, carry: false});
    assert.equal(groupOf('feat/late'), undefined);
    assert.match(text, /The project Spike is gone/);

    // So does one deleted while Git makes the worktree, when the records were reloaded meanwhile (as after a change on
    // disk), which leaves the record read before Git stale: the thread still moves.
    store.saveWorkspaceGroup(project.id, {
      id: 'hotfix',
      name: 'Hotfix',
      description: '',
      notes: '',
      worktreeIds: [],
      issueIds: [],
      linearProjectIds: [],
    });

    const racing = await mover.plan({
      action: 'create',
      branch: 'feat/race',
      project: 'Hotfix',
    });

    assert.equal(racing.action, 'create');
    const add = store.addWorktree.bind(store);

    store.addWorktree = (...args) => {
      const records = store.projects as StoredProject[];
      const [stale] = records.splice(
        records.findIndex(x => x.id === project.id),
        1,
      );

      // Looked up while it is out, so the store's index takes in the record that replaces it.
      assert.equal(store.project(project.id), undefined);
      records.push({
        ...structuredClone(stale!),
        groups: stale!.groups?.filter(x => x.id !== 'hotfix'),
      });

      return add(...args);
    };

    const raced = await mover.apply({
      domain: 'worktree',
      ...racing,
      carry: false,
    });

    store.addWorktree = add;
    assert.equal(groupOf('feat/race'), undefined);
    assert.match(raced, /The project Hotfix is gone/);
    assert.equal(
      store.thread(loose.id)!.worktreeId,
      store
        .project(project.id)!
        .worktrees?.find(x => x.repos[0]?.branch === 'feat/race')?.id,
    );
  } finally {
    await host.dispose(100);
    rmSync(base, {recursive: true, force: true});
  }
});
