import assert from 'node:assert/strict';
import {execFileSync} from 'node:child_process';
import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import {tmpdir} from 'node:os';
import {delimiter, join} from 'node:path';
import {test} from 'node:test';

import {createHost} from '../src/create-host.ts';
import {localGit} from '../src/git/git-host.ts';
import {LocalWorkspaceFS} from '../src/workspace/workspace-fs.ts';
import {testEnv} from './host-env.ts';

// `env`, `/bin/sh` and the hook scripts these tests write are POSIX.
const posixOnly = {skip: process.platform === 'win32'};

/** Sets variables for a test; the function it returns puts back what was there before. */
function setEnv(vars: Record<string, string>): () => void {
  const before = Object.keys(vars).map(
    name => [name, process.env[name]] as const,
  );

  Object.assign(process.env, vars);

  return () => {
    for (const [name, value] of before)
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
  };
}

test(
  'a cloud-only host keeps its secrets from workspace scripts and git',
  posixOnly,
  async () => {
    const dir = mkdtempSync(join(tmpdir(), 'loop-server-env-'));
    const work = mkdtempSync(join(tmpdir(), 'loop-server-env-work-'));
    const restoreEnv = setEnv({
      N8N_WERK_SECRET_KEY: 'server-secret',
      SHELL: '/bin/sh',
    });

    const host = await createHost({
      env: {...testEnv(dir), cloudOnly: true},
      loadCatalog: false,
    });

    try {
      const {store, scripts} = host.context;
      // A bot's workspace is the one kind with a folder on a server.
      const project = store.createWorkspace(
        {name: 'Bot', sources: [{kind: 'folder', path: work}]},
        {botId: 'bot-1'},
      );

      const place = {
        workspaceId: project.id,
        worktreeId: null,
        placement: 'local' as const,
      };

      const {id} = await host.handlers.createHook(project.id, {
        command: 'env',
        trigger: 'worktree:archive',
        enabled: true,
      });

      // The one trigger whose hooks are waited for.
      await scripts.runHooksForTrigger(place, 'worktree:archive');

      const run = scripts.runsForPlace(place)[id]!;
      assert.equal(run.status, 'succeeded');
      const output = run.output.join('\n');
      assert.doesNotMatch(output, /server-secret/);
      assert.match(output, /^PATH=/m);

      // An alias stands in for any program a bot's git config can name, such as `core.fsmonitor`.
      for (const config of [[], ['-c', 'core.untrackedCache=true']]) {
        const seen = await localGit.git(work, [
          ...config,
          '-c',
          'alias.x=!env',
          'x',
        ]);

        assert.doesNotMatch(seen, /server-secret/);
        assert.match(seen, /^PATH=/m);
      }

      // Listing a folder asks git what it ignores, which starts the folder's `core.fsmonitor`.
      const monitored = join(dir, 'monitored');
      const monitor = join(dir, 'monitor.sh');
      execFileSync('git', ['init', monitored]);
      writeFileSync(join(monitored, 'file'), '');
      writeFileSync(monitor, `#!/bin/sh\nenv > '${monitor}.env'\n`, {
        mode: 0o755,
      });

      execFileSync('git', ['config', 'core.fsmonitor', monitor], {
        cwd: monitored,
      });

      await new LocalWorkspaceFS(
        [{name: 'monitored', path: monitored}],
        host.context.previewStage,
      ).listDir('monitored', {dotfiles: false, ignored: false});

      const listed = readFileSync(`${monitor}.env`, 'utf8');
      assert.doesNotMatch(listed, /server-secret/);
      assert.match(listed, /^PATH=/m);

      // Skill repositories are cloned with git too: a checkout hook shows what it was given.
      const home = join(dir, 'home');
      const source = join(dir, 'skills-source');
      const hooked = join(home, 'seen');
      mkdirSync(join(home, 'hooks'), {recursive: true});
      execFileSync('git', ['init', '-b', 'main', source]);
      execFileSync(
        'git',
        [
          '-c',
          'user.email=t@t',
          '-c',
          'user.name=t',
          'commit',
          '--allow-empty',
          '-m',
          'init',
        ],
        {cwd: source},
      );

      writeFileSync(
        join(home, 'hooks', 'post-checkout'),
        `#!/bin/sh\nenv > '${hooked}'\n`,
        {mode: 0o755},
      );

      writeFileSync(
        join(home, '.gitconfig'),
        `[core]\n\thooksPath = ${join(home, 'hooks')}\n`,
      );

      const restoreHome = setEnv({HOME: home});

      try {
        await host.handlers.inspectSkillRepo({url: `file://${source}`});
      } finally {
        restoreHome();
      }

      const cloned = readFileSync(hooked, 'utf8');
      assert.doesNotMatch(cloned, /server-secret/);
      assert.match(cloned, /^PATH=/m);

      // A folder inside WSL is reached through wsl.exe, which hands the distro whatever `WSLENV` names. A stand-in
      // for it records what it was started with: once for git, once for a file written through its input.
      const bin = join(dir, 'bin');
      const inWsl = '\\\\wsl.localhost\\Ubuntu\\home\\bot';
      const wslSaw = join(dir, 'wsl.env');
      mkdirSync(bin);
      writeFileSync(join(bin, 'wsl.exe'), `#!/bin/sh\nenv > '${wslSaw}'\n`, {
        mode: 0o755,
      });

      const restoreWsl = setEnv({
        PATH: `${bin}${delimiter}${process.env.PATH}`,
        WSLENV: 'N8N_WERK_SECRET_KEY',
      });

      try {
        for (const reach of [
          () => localGit.git(inWsl, ['status']),
          () => localGit.writeFile(`${inWsl}\\note`, 'text'),
        ]) {
          rmSync(wslSaw, {force: true});
          await reach();
          const started = readFileSync(wslSaw, 'utf8');
          assert.doesNotMatch(started, /server-secret|WSLENV/);
          assert.match(started, /^PATH=/m);
        }
      } finally {
        restoreWsl();
      }
    } finally {
      await host.dispose();
      restoreEnv();
      rmSync(dir, {recursive: true, force: true});
      rmSync(work, {recursive: true, force: true});
    }
  },
);

test(
  "a server's hooks and git get the variables its operator lets through, and no others",
  posixOnly,
  async () => {
    const dir = mkdtempSync(join(tmpdir(), 'loop-server-env-'));
    const work = mkdtempSync(join(tmpdir(), 'loop-server-env-work-'));
    const restoreEnv = setEnv({
      N8N_WERK_SECRET_KEY: 'server-secret',
      WERK_TEST_TOKEN: 'unlisted-token',
      SHELL: '/bin/sh',
    });

    const host = await createHost({
      env: {
        ...testEnv(dir),
        cloudOnly: true,
        commandEnv: {WERK_TEST_PROXY: 'http://proxy:3128'},
      },
      loadCatalog: false,
    });

    const letThrough = (seen: string) => {
      assert.match(seen, /^WERK_TEST_PROXY=http:\/\/proxy:3128$/m);
      assert.doesNotMatch(seen, /server-secret|unlisted-token/);
      assert.match(seen, /^PATH=/m);
    };

    try {
      const {store, scripts} = host.context;
      const project = store.createWorkspace(
        {name: 'Bot', sources: [{kind: 'folder', path: work}]},
        {botId: 'bot-1'},
      );

      const place = {
        workspaceId: project.id,
        worktreeId: null,
        placement: 'local' as const,
      };

      const {id} = await host.handlers.createHook(project.id, {
        command: 'env',
        trigger: 'worktree:archive',
        enabled: true,
      });

      await scripts.runHooksForTrigger(place, 'worktree:archive');
      letThrough(scripts.runsForPlace(place)[id]!.output.join('\n'));
      letThrough(await localGit.git(work, ['-c', 'alias.x=!env', 'x']));
    } finally {
      await host.dispose();
      restoreEnv();
      rmSync(dir, {recursive: true, force: true});
      rmSync(work, {recursive: true, force: true});
    }
  },
);
