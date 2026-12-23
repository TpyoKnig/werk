import assert from 'node:assert/strict';
import {execFileSync} from 'node:child_process';
import {mkdirSync, mkdtempSync, rmSync, writeFileSync} from 'node:fs';
import {devNull, tmpdir} from 'node:os';
import {join} from 'node:path';
import {mock, test} from 'node:test';

import {
  acquireWatch,
  CheckoutWatch,
  coalesce,
  FileWatch,
  isIgnoredChange,
  parentDir,
  throttle,
} from '../src/file-watch.ts';

test('changes inside .git, node_modules, and build/cache dirs are ignored', () => {
  assert.ok(isIgnoredChange('.git/index.lock'));
  assert.ok(isIgnoredChange('web/node_modules/x/y.js'));
  assert.ok(isIgnoredChange('src/.DS_Store'));
  assert.ok(isIgnoredChange('.turbo/cache/abc'));
  assert.ok(isIgnoredChange('packages/app/dist/index.js'));
  assert.ok(isIgnoredChange('packages/app/.vitest/results.json'));
  assert.ok(isIgnoredChange('coverage/lcov.info'));
  assert.ok(!isIgnoredChange('src/.gitignore'));
  assert.ok(!isIgnoredChange('src/node_modules_notes.md'));
  assert.ok(!isIgnoredChange('src/distribute.ts'));
  assert.ok(!isIgnoredChange('src/build/config.ts'));
  assert.ok(!isIgnoredChange('scripts/out/gen.ts'));
  assert.ok(!isIgnoredChange('src/target/index.ts'));
});

test('parentDir gives the tree path of the folder holding a change', () => {
  assert.equal(parentDir('app', 'a.txt'), 'app');
  assert.equal(parentDir('app', 'src\\lib\\a.txt'), 'app/src/lib');
});

test('coalesce pushes each folder once, after the debounce', () => {
  mock.timers.enable({apis: ['setTimeout']});
  const seen: string[][] = [];
  const c = coalesce(100, dirs => seen.push(dirs));

  c.add('app/src');
  mock.timers.tick(60);
  c.add('app/src');
  c.add('app');
  mock.timers.tick(39);
  assert.deepEqual(seen, []);
  mock.timers.tick(1);
  assert.deepEqual(seen, [['app/src', 'app']]);

  c.add('app');
  c.cancel();
  mock.timers.tick(200);
  assert.equal(seen.length, 1);
  mock.timers.reset();
});

test('FileWatch reports the folder of a new file, not churn in .git', async () => {
  const root = mkdtempSync(join(tmpdir(), 'filewatch-'));
  mkdirSync(join(root, 'sub'));
  mkdirSync(join(root, '.git'));
  const seen: string[][] = [];
  const watch = new FileWatch(
    dirs => seen.push(dirs),
    () => {},
  );

  try {
    watch.start([{name: 'app', abs: root}]);

    // Under load macOS can start watching late and miss a single write, so write until the change shows (5s at most).
    for (let i = 0; i < 50 && !seen.flat().includes('app/sub'); i++) {
      writeFileSync(join(root, '.git', 'HEAD'), String(i));
      writeFileSync(join(root, 'sub', 'a.txt'), String(i));
      await new Promise(r => setTimeout(r, 100));
    }

    // macOS also reports `sub` itself changing, so `app` may come too.
    const dirs = seen.flat();
    assert.ok(dirs.includes('app/sub'), String(dirs));
    assert.ok(!dirs.includes('app/.git'), String(dirs));
  } finally {
    watch.stop();
    rmSync(root, {recursive: true});
  }
});

test('a folder let go of and taken again in time keeps its watch', () => {
  mock.timers.enable({apis: ['setTimeout']});
  let opened = 0;
  let closed = 0;

  const watch = () => {
    opened++;

    return {close: () => closed++};
  };

  const take = () =>
    acquireWatch(
      '/kept/folder',
      true,
      undefined,
      {onEvent: () => {}, onError: () => {}},
      watch,
    );

  take()();
  mock.timers.tick(9999);
  // As opening another thread of the same checkout does: its watch is stopped, then started again.
  const release = take();
  mock.timers.tick(60_000);
  assert.deepEqual([opened, closed], [1, 0]);

  release();
  mock.timers.tick(10_000);
  assert.deepEqual([opened, closed], [1, 1]);
  mock.timers.reset();
});

test('FileWatch.start throws for a folder that is gone', () => {
  const watch = new FileWatch(
    () => {},
    () => {},
  );

  assert.throws(() => watch.start([{name: 'a', abs: '/no/such/folder'}]));
});

test('throttle calls once after the delay, then at most once per gap', () => {
  mock.timers.enable({apis: ['setTimeout', 'Date']});
  let calls = 0;
  const t = throttle(125, 3000, () => calls++);

  t.call();
  t.call();
  mock.timers.tick(124);
  assert.equal(calls, 0);
  mock.timers.tick(1);
  assert.equal(calls, 1);

  t.call();
  mock.timers.tick(2999);
  assert.equal(calls, 1);
  mock.timers.tick(1);
  assert.equal(calls, 2);

  t.call();
  t.cancel();
  mock.timers.tick(5000);
  assert.equal(calls, 2);
  mock.timers.reset();
});

test('throttle backs off under sustained churn and resets once quiet', () => {
  mock.timers.enable({apis: ['setTimeout', 'Date']});
  let calls = 0;
  const t = throttle(125, 3000, () => calls++, 10_000);

  // First event fires after delay (125ms).
  t.call();
  mock.timers.tick(125);
  assert.equal(calls, 1);

  // Sustained churn: arrives during 3s cooldown -> fires at +3s, next gap doubles to 6s.
  t.call();
  mock.timers.tick(3000);
  assert.equal(calls, 2);

  // Arrives during 6s cooldown -> fires at +6s, next gap caps at 10s.
  t.call();
  mock.timers.tick(5999);
  assert.equal(calls, 2);
  mock.timers.tick(1);
  assert.equal(calls, 3);

  // Arrives during 10s cooldown -> fires at +10s.
  t.call();
  mock.timers.tick(9999);
  assert.equal(calls, 3);
  mock.timers.tick(1);
  assert.equal(calls, 4);

  // Quiet period > 10s -> resets gap back to 3s.
  mock.timers.tick(11_000);
  t.call();
  mock.timers.tick(125);
  assert.equal(calls, 5);
  t.call();
  mock.timers.tick(3000);
  assert.equal(calls, 6);

  mock.timers.reset();
});

/** A repository with one commit and a linked worktree whose a.txt is edited, not staged. */
function repoWithWorktree() {
  const root = mkdtempSync(join(tmpdir(), 'checkoutwatch-'));
  const main = join(root, 'main');
  const wt = join(root, 'wt');
  mkdirSync(main);
  const git = (cwd: string, ...args: string[]) =>
    execFileSync(
      'git',
      [
        '-c',
        'user.name=t',
        '-c',
        'user.email=t@example.com',
        '-c',
        'commit.gpgsign=false',
        ...args,
      ],
      // No global config: a daemon it starts (e.g. git-ai writing notes refs) would trigger the watch by itself.
      {cwd, env: {...process.env, GIT_CONFIG_GLOBAL: devNull}},
    );

  git(main, 'init', '-q');
  writeFileSync(join(main, 'a.txt'), '1');
  git(main, 'add', 'a.txt');
  git(main, 'commit', '-qm', 'one');
  git(main, 'worktree', 'add', '-q', wt);
  writeFileSync(join(wt, 'a.txt'), '2');

  return {root, wt, git};
}

/** Repeats `step` until `onChange` has been called, for 5s at most: under load macOS can start watching late. */
async function seenAfter(watch: () => number, step: (i: number) => void) {
  for (let i = 0; i < 50 && watch() === 0; i++) {
    step(i);
    await new Promise(r => setTimeout(r, 100));
  }

  return watch();
}

test('CheckoutWatch sees staging and new branches, which git keeps outside a linked worktree', async () => {
  const {root, wt, git} = repoWithWorktree();
  let staged = 0;
  let branched = 0;
  const watchStaging = new CheckoutWatch(() => staged++);
  const watchBranches = new CheckoutWatch(() => branched++);

  try {
    // macOS reports the setup's own file writes to a watch started right after them; let them pass first.
    await new Promise(r => setTimeout(r, 300));
    await watchStaging.start([{name: 'app', abs: wt}]);
    // Only the index changes, in the main repository's .git/worktrees/wt; the files stay as they are.
    assert.ok(
      await seenAfter(
        () => staged,
        i =>
          git(
            wt,
            ...(i % 2 ? ['restore', '--staged', 'a.txt'] : ['add', 'a.txt']),
          ),
      ),
    );

    watchStaging.stop();

    await watchBranches.start([{name: 'app', abs: wt}]);
    assert.ok(
      await seenAfter(
        () => branched,
        i => git(wt, 'branch', `b${i}`),
      ),
    );
  } finally {
    watchStaging.stop();
    watchBranches.stop();
    rmSync(root, {recursive: true});
  }
});

test('CheckoutWatch stopped while it starts watches nothing', async () => {
  const {root, wt, git} = repoWithWorktree();
  let seen = 0;
  const watch = new CheckoutWatch(() => seen++);

  try {
    const started = watch.start([{name: 'app', abs: wt}]);
    watch.stop();
    await started;
    git(wt, 'add', 'a.txt');
    await new Promise(r => setTimeout(r, 500));
    assert.equal(seen, 0);
  } finally {
    watch.stop();
    rmSync(root, {recursive: true});
  }
});

test('CheckoutWatch watches a folder outside git for its files alone', async () => {
  const root = mkdtempSync(join(tmpdir(), 'checkoutwatch-plain-'));
  let seen = 0;
  const watch = new CheckoutWatch(() => seen++);

  try {
    await watch.start([{name: 'app', abs: root}]);
    assert.ok(
      await seenAfter(
        () => seen,
        i => writeFileSync(join(root, 'a.txt'), String(i)),
      ),
    );
  } finally {
    watch.stop();
    rmSync(root, {recursive: true});
  }
});

test('CheckoutWatch skips missing folders without throwing ENOENT', async () => {
  const root = mkdtempSync(join(tmpdir(), 'checkoutwatch-missing-'));
  let seen = 0;
  const watch = new CheckoutWatch(() => seen++);

  try {
    await watch.start([{name: 'gone', abs: join(root, 'does-not-exist')}]);
    await watch.start([
      {name: 'gone', abs: join(root, 'does-not-exist')},
      {name: 'present', abs: root},
    ]);

    assert.ok(
      await seenAfter(
        () => seen,
        i => writeFileSync(join(root, 'a.txt'), String(i)),
      ),
    );
  } finally {
    watch.stop();
    rmSync(root, {recursive: true});
  }
});
