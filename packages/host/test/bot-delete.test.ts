import assert from 'node:assert/strict';
import {execFileSync} from 'node:child_process';
import {existsSync, mkdtempSync, readFileSync, rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {test} from 'node:test';
import {setTimeout as wait} from 'node:timers/promises';

import {createHost} from '../src/index.ts';
import {testEnv} from './host-env.ts';

test('deleting a bot runs no git in the folder it is removing', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'bot-delete-'));
  const trace = join(dir, 'git-trace');
  const host = await createHost({env: testEnv(dir)});

  t.after(async () => {
    delete process.env.GIT_TRACE2_EVENT;
    await host.dispose();
    rmSync(dir, {recursive: true, force: true});
  });

  const bot = await host.handlers.saveBot(null, {
    name: 'Mira',
    job: 'Keep notes.',
    mcpServers: [],
    policy: 'yolo',
    routines: [],
  });

  const folder = join(dir, 'bots', bot.id);
  execFileSync('git', ['init'], {cwd: folder});

  // Git writes each command it's run with to this file.
  process.env.GIT_TRACE2_EVENT = trace;
  await host.handlers.deleteBot(bot.id);
  // Long enough for a git started by the deletion to have written there.
  await wait(500);

  assert.equal(existsSync(folder), false);
  const ran = existsSync(trace) ? readFileSync(trace, 'utf8') : '';
  assert.ok(!ran.includes(bot.id), ran);
});

test('deleting a bot stops all its threads while its folder is still there', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'bot-delete-'));
  const host = await createHost({env: testEnv(dir)});

  t.after(async () => {
    await host.dispose();
    rmSync(dir, {recursive: true, force: true});
  });

  const bot = await host.handlers.saveBot(null, {
    name: 'Mira',
    job: 'Keep notes.',
    mcpServers: [],
    policy: 'yolo',
    routines: [],
  });

  const folder = join(dir, 'bots', bot.id);
  const {store, threads} = host.context;
  const spawned = store.createThread(bot.workspaceId, 'Look around').id;
  const stopped = new Set<string>();
  const discard = threads.discard.bind(threads);
  t.mock.method(threads, 'discard', (id: string) => {
    if (existsSync(folder)) stopped.add(id);
    discard(id);
  });

  await host.handlers.deleteBot(bot.id);

  assert.ok(stopped.has(spawned));
  assert.ok(stopped.has(bot.threadId));
});
