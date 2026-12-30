import assert from 'node:assert/strict';
import {mkdtempSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {test} from 'node:test';

import {createHost} from '../src/index.ts';
import {testEnv} from './host-env.ts';

const group = {
  id: 'a',
  name: 'A',
  description: '',
  notes: '',
  issueIds: [],
  linearProjectIds: [],
  worktreeIds: [],
};

test("a project's icon is set, kept by saves that leave it out, and removed only by null", async () => {
  const dir = mkdtempSync(join(tmpdir(), 'werk-group-icon-'));
  const host = await createHost({
    env: {...testEnv(join(dir, 'data')), featureFlags: {projects: true}},
    loadCatalog: false,
  });

  const {handlers, context: ctx} = host;
  await handlers.createWorkspace({
    name: 'App',
    sources: [{kind: 'folder', path: dir}],
  });

  const id = ctx.store.activeWorkspaceId;
  assert.ok(id);
  // What windows are sent.
  const shown = () =>
    ctx
      .appState()
      .workspaces.find(p => p.id === id)
      ?.groups?.find(g => g.id === 'a');

  await handlers.saveWorkspaceGroup(id, {...group, icon: null}, 'create');
  assert.ok(shown());
  assert.equal('icon' in shown()!, false);

  const icon = {glyph: 'rocket', color: 'purple'} as const;
  await handlers.saveWorkspaceGroup(id, {...group, icon}, 'edit');
  assert.deepEqual(shown()?.icon, icon);

  // An older client doesn't know about icons, whether it renames the project or saves its notes.
  await handlers.saveWorkspaceGroup(id, {...group, name: 'B'}, 'edit');
  await handlers.saveWorkspaceGroup(id, {...group, name: 'B', notes: 'n'});
  assert.deepEqual(shown()?.icon, icon);
  assert.equal(shown()?.notes, 'n');

  await handlers.saveWorkspaceGroup(id, {...group, icon: null}, 'edit');
  assert.equal('icon' in shown()!, false);
  assert.equal(shown()?.notes, 'n');
});
