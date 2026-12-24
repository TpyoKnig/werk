import assert from 'node:assert/strict';
import {mkdirSync, mkdtempSync, realpathSync, rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {test} from 'node:test';

import {createHost} from '../src/create-host.ts';
import {localGit} from '../src/git/git-host.ts';
import {testEnv} from './host-env.ts';

// In a file of its own: git is switched to `machineEnv` once for the whole process, so after the cloud-only host of
// `server-command-env.test.ts` this test couldn't tell a folder server that never switched it.
test(
  'a server with a folder root keeps its secrets from workspace hooks and git',
  // `env` and `/bin/sh` are POSIX.
  {skip: process.platform === 'win32'},
  async () => {
    const dir = mkdtempSync(join(tmpdir(), 'loop-folder-env-'));
    const root = realpathSync(mkdtempSync(join(tmpdir(), 'loop-folder-env-')));
    const work = join(root, 'notes');
    mkdirSync(work);
    const secrets = {
      N8N_WERK_SECRET_KEY: 'server-secret',
      N8N_WERK_DATABASE_URL: 'postgres://u:database-password@db/werk',
      GOOGLE_CLIENT_SECRET: 'google-secret',
    };

    const before = {...process.env};
    Object.assign(process.env, secrets, {SHELL: '/bin/sh'});

    const withheld = (seen: string) => {
      for (const value of Object.values(secrets))
        assert.ok(!seen.includes(value), `leaked ${value}`);
      assert.match(seen, /^PATH=/m);
      assert.match(seen, /^HOME=/m);
    };

    // Not cloud-only: with a folder root, threads and hooks run in the server's own folders.
    const host = await createHost({
      env: {...testEnv(dir), foldersRoot: root},
      loadCatalog: false,
    });

    try {
      const {store, scripts} = host.context;
      const workspace = store.createWorkspace({
        name: 'Notes',
        sources: [{kind: 'folder', path: work}],
      });

      const place = {
        workspaceId: workspace.id,
        worktreeId: null,
        placement: 'local' as const,
      };

      const {id} = await host.handlers.createHook(workspace.id, {
        command: 'env',
        trigger: 'worktree:archive',
        enabled: true,
      });

      // The one trigger whose hooks are waited for.
      await scripts.runHooksForTrigger(place, 'worktree:archive');

      const run = scripts.runsForPlace(place)[id]!;
      assert.equal(run.status, 'succeeded');
      withheld(run.output.join('\n'));

      // An alias stands in for any program a folder's git config can name, such as `core.fsmonitor`.
      for (const config of [[], ['-c', 'core.untrackedCache=true']])
        withheld(
          await localGit.git(work, [...config, '-c', 'alias.x=!env', 'x']),
        );
    } finally {
      await host.dispose();
      for (const name of [...Object.keys(secrets), 'SHELL'])
        if (before[name] === undefined) delete process.env[name];
        else process.env[name] = before[name];
      rmSync(dir, {recursive: true, force: true});
      rmSync(root, {recursive: true, force: true});
    }
  },
);
