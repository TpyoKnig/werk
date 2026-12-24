import assert from 'node:assert/strict';
import {existsSync, mkdtempSync, rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {after, test} from 'node:test';

import {
  type BoxPtyOptions,
  localBoxes,
  localMachines,
  machineEnv,
} from '../src/index.ts';

const root = mkdtempSync(join(tmpdir(), 'loop-boxes-'));
after(() => rmSync(root, {recursive: true, force: true}));

test('machine environments keep only what a shell needs, plus what is asked for', () => {
  const env = machineEnv(
    {
      PATH: '/usr/bin',
      HOME: '/home/a',
      LC_ALL: 'C',
      N8N_LOOP_SECRET_KEY: 'secret',
      N8N_LOOP_DATABASE_URL: 'postgres://x',
      GOOGLE_CLIENT_SECRET: 'g',
    },
    {TERM: 'xterm'},
  );

  assert.deepEqual(env, {
    PATH: '/usr/bin',
    HOME: '/home/a',
    LC_ALL: 'C',
    TERM: 'xterm',
  });
});

test("commands on a local box don't see the server's secrets", async () => {
  process.env.N8N_LOOP_SECRET_KEY = 'do-not-leak';

  try {
    const boxes = localBoxes(root);
    const id = await boxes.create({labels: {}});
    const r = await boxes.exec(id, 'env', {env: {ASKED: 'yes'}});

    assert.equal(r.exitCode, 0);
    assert.match(r.stdout, /^ASKED=yes$/m);
    assert.doesNotMatch(r.stdout, /do-not-leak/);
  } finally {
    delete process.env.N8N_LOOP_SECRET_KEY;
  }
});

test('a workspace’s folder goes with its last box, not with a late delete of an earlier one', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'loop-machines-'));

  try {
    const machines = localMachines(dir).forWorkspace!('one');
    const earlier = await machines.create({labels: {}});
    const replacement = await machines.create({labels: {}});
    const file = join(machines.workdir, 'unpushed.txt');
    await machines.writeFile(replacement, file, 'work');

    await machines.delete(earlier);
    await machines.delete('a-box-from-before-a-restart');
    assert.equal(await machines.readFile(replacement, file), 'work');

    await machines.delete(replacement);
    assert.equal(existsSync(join(dir, 'one')), false);
  } finally {
    rmSync(dir, {recursive: true, force: true});
  }
});

test('a local box opens a terminal that runs what is typed and ends', async () => {
  process.env.N8N_LOOP_SECRET_KEY = 'do-not-leak';
  const boxes = localBoxes(root);
  const id = await boxes.create({labels: {}});
  let out = '';
  const exited = new Promise<number>(resolve => {
    void openPty(boxes, id, {
      cwd: root,
      cols: 80,
      rows: 24,
      env: {GREETING: 'hello-from-pty'},
      onData: d => (out += d),
      onExit: resolve,
    }).then(pty => {
      pty.write('echo "$GREETING:${N8N_LOOP_SECRET_KEY:-none}"; exit 3\n');
    });
  });

  try {
    assert.equal(await exited, 3);
    assert.match(out, /hello-from-pty:none/);
    assert.doesNotMatch(out, /do-not-leak/);
    assert.doesNotMatch(out, /loop-tty/);
  } finally {
    delete process.env.N8N_LOOP_SECRET_KEY;
  }
});

test('a local terminal follows the window when it is resized', async () => {
  const boxes = localBoxes(root);
  const id = await boxes.create({labels: {}});
  let out = '';

  let sawSize: () => void = () => {};

  const sized = new Promise<void>(resolve => (sawSize = resolve));
  const pty = await openPty(boxes, id, {
    cwd: root,
    cols: 80,
    rows: 24,
    onData: d => {
      out += d;
      if (/SIZE=40 132/.test(out)) sawSize();
    },
    onExit: () => {},
  });

  try {
    pty.resize(132, 40);

    // The resize runs beside the shell; ask until it has landed.
    for (let i = 0; i < 20 && !/SIZE=40 132/.test(out); i++) {
      pty.write('echo SIZE=$(stty size)\n');
      await Promise.race([sized, new Promise(r => setTimeout(r, 250))]);
    }

    assert.match(out, /SIZE=40 132/);
    assert.doesNotMatch(out, /loop-tty/);
  } finally {
    pty.kill();
  }
});

function openPty(
  boxes: ReturnType<typeof localBoxes>,
  id: string,
  opts: BoxPtyOptions,
) {
  assert.ok(boxes.openPty, 'local boxes open terminals');

  return boxes.openPty(id, opts);
}
