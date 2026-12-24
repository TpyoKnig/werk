// Exercise the packaged Windows NSIS installer, embedded Postgres persistence across restarts
// (including spaces in the user-data path), and node-pty integrated terminal.
// Run on a disposable Windows runner, never against a user's profile.
import assert from 'node:assert/strict';
import {execFileSync, spawn} from 'node:child_process';
import {once} from 'node:events';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
} from 'node:fs';
import {tmpdir} from 'node:os';
import {join, resolve} from 'node:path';
import {setTimeout as delay} from 'node:timers/promises';

import {createFakeModel} from '../.agents/skills/verify-werk/fake-model/server.mjs';
import {
  appTarget,
  Cdp,
  targets,
} from '../.agents/skills/verify-werk/lib/cdp.mjs';
import {call, seedFake} from '../.agents/skills/verify-werk/lib/seed.mjs';
import {freePort} from '../.agents/skills/verify-werk/lib/state.mjs';

assert.equal(process.platform, 'win32');
assert.equal(process.argv.length, 3);
const installer = resolve(process.argv[2]);
const root = mkdtempSync(join(tmpdir(), 'werk win smoke '));
const installDir = join(root, 'installed');
const dataDir = join(root, 'user data');
const folder = join(root, 'my project');
mkdirSync(folder, {recursive: true});

const fake = createFakeModel().listen(0, '127.0.0.1');
await once(fake, 'listening');
const port = fake.address().port;

// Silent per-user NSIS install into a temp folder with spaces in the path.
execFileSync(installer, ['/S', `/D=${installDir}`], {stdio: 'inherit'});
const exe = join(installDir, 'n8n Werk.exe');
assert.ok(existsSync(exe), `Expected installed executable at ${exe}`);

async function launch(restart) {
  const debug = await freePort(9370);
  const child = spawn(
    exe,
    [
      `--user-data-dir=${dataDir}`,
      `--remote-debugging-port=${debug}`,
      '--disable-gpu',
    ],
    {
      cwd: root,
      stdio: 'inherit',
      env: {
        ...process.env,
        N8N_WERK_SERVER: '1',
        TELEMETRY_DISABLED: '1',
        WERK_TEST: '1',
        WERK_UPDATE_FEED: `http://127.0.0.1:${port}`,
        WERK_UPDATE_FIRST_CHECK_MS: '600000',
      },
    },
  );

  const exited = once(child, 'exit');
  let cdp;

  async function until(label, check) {
    const end = Date.now() + 60_000;

    while (Date.now() < end) {
      assert(
        child.exitCode === null && !child.signalCode,
        `Werk exited during ${label}`,
      );

      const result = await check();
      if (result) return result;
      await delay(250);
    }

    throw new Error(`Timed out waiting for ${label}`);
  }

  try {
    const page = await until('renderer', async () =>
      appTarget(await targets(debug)),
    );

    cdp = await Cdp.connect(page.webSocketDebuggerUrl);
    await until('preload', () => cdp.evaluate('!!window.n8nWerk'));
    const workspace = await call(cdp, 'getWorkspace');

    if (restart) {
      assert(workspace.projects.some(p => p.name === 'Smoke'));
      console.log('Project persisted across Windows NSIS restart');

      return;
    }

    console.log('Renderer and local server ready on Windows');
    await seedFake(cdp, port);
    await call(cdp, 'createProject', [
      {name: 'Smoke', sources: [{kind: 'folder', path: folder}]},
    ]);

    const {id: projectId} = (await call(cdp, 'getWorkspace')).projects.find(
      p => p.name === 'Smoke',
    );

    const place = {projectId, worktreeId: null};
    const tab = await call(cdp, 'openTerminalTab', [place, `new:${projectId}`]);
    await call(cdp, 'terminalResize', [tab.terminalId, 100, 30]);
    await call(cdp, 'terminalWrite', [
      tab.terminalId,
      'Set-Content -Path terminal-proof -Value pty-ok\r',
    ]);

    const proof = join(folder, 'terminal-proof');
    await until('terminal proof', () => existsSync(proof));
    assert.match(readFileSync(proof, 'utf8'), /pty-ok/);
    console.log('Windows node-pty terminal verified');
  } catch (err) {
    // Dump server/host logs under dataDir so CI shows the root cause.
    for (const dir of [dataDir, join(dataDir, 'logs'), join(dataDir, 'pg')]) {
      if (!existsSync(dir)) continue;

      for (const name of readdirSync(dir)) {
        if (!name.endsWith('.log')) continue;
        const content = readFileSync(join(dir, name), 'utf8').slice(-4000);
        console.error(`--- ${name} ---\n${content}\n--- end ${name} ---`);
      }
    }

    throw err;
  } finally {
    cdp?.close();

    try {
      execFileSync('taskkill', ['/pid', String(child.pid), '/T', '/F'], {
        stdio: 'ignore',
      });
    } catch {}

    await Promise.race([exited, delay(5_000)]);
  }
}

try {
  await launch(false);
  await launch(true);
} finally {
  fake.close();
  const uninstaller = join(installDir, 'Uninstall n8n Werk.exe');

  if (existsSync(uninstaller)) {
    try {
      execFileSync(uninstaller, ['/S'], {stdio: 'ignore'});
    } catch {}
  }

  try {
    rmSync(root, {
      recursive: true,
      force: true,
      maxRetries: 10,
      retryDelay: 500,
    });
  } catch {
    // NSIS silent uninstaller spawns a detached helper that may still release handles.
  }
}
