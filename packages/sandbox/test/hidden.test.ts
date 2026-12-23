import assert from 'node:assert/strict';
import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import {tmpdir} from 'node:os';
import path from 'node:path';
import {test} from 'node:test';

import {LocalSandbox} from '../src/index.ts';
import {hiddenRules, seatbeltAvailable} from '../src/seatbelt.ts';

const macos = {skip: !seatbeltAvailable()};

function tempDir(prefix: string): string {
  return realpathSync(mkdtempSync(path.join(tmpdir(), prefix)));
}

/** A data folder as the app keeps it: secrets next to a worktree the agent works in. */
function dataFolder() {
  const data = path.join(tempDir('loop-hidden-'), 'n8n Werk');
  const worktree = path.join(data, 'worktrees', 'repo', 'feature');
  mkdirSync(worktree, {recursive: true});
  mkdirSync(path.join(data, 'database'));
  writeFileSync(path.join(data, 'auth.json'), '{"key":"sk-secret"}');
  writeFileSync(path.join(data, 'auth.json.123.1.tmp'), 'sk-secret-tmp');
  writeFileSync(path.join(data, 'database', 'pg'), 'sk-secret-db');
  writeFileSync(path.join(worktree, 'README.md'), 'hello');
  const hidden = [path.join(data, 'auth.json'), path.join(data, 'database')];

  return {data, worktree, hidden};
}

test('hidden paths deny reads and writes of the path, what is under it and its temp siblings', () => {
  const [rule] = hiddenRules(['/a/n8n Werk/auth.json']);

  assert.equal(
    rule,
    '(deny file-read* file-write* (subpath "/a/n8n Werk/auth.json") (regex #"^/a/n8n Werk/auth\\.json(\\.|-)[^/]*$"))',
  );

  assert.deepEqual(hiddenRules([]), []);
});

test('a hidden path with a double quote keeps its subpath rule only', () => {
  const [rule] = hiddenRules(['/a/"q"/auth.json']);
  assert.equal(
    rule,
    '(deny file-read* file-write* (subpath "/a/\\"q\\"/auth.json"))',
  );
});

test('file tools refuse hidden paths inside a mount, and other spellings of them', () => {
  const {data, hidden} = dataFolder();
  const sandbox = new LocalSandbox({root: data, isolation: 'none', hidden});
  const refused = /n8n Werk's own secrets/;

  assert.throws(() => sandbox.resolve('auth.json'), refused);
  assert.throws(() => sandbox.resolve('auth.json.123.1.tmp'), refused);
  assert.throws(() => sandbox.resolve('database/pg'), refused);
  assert.throws(() => sandbox.resolve('./worktrees/../auth.json'), refused);
  assert.throws(() => sandbox.locate('database'), refused);

  symlinkSync(path.join(data, 'auth.json'), path.join(data, 'link.json'));
  assert.throws(() => sandbox.resolve('link.json'), refused);

  if (process.platform === 'darwin')
    assert.throws(() => sandbox.resolve('AUTH.JSON'), refused);

  assert.equal(
    sandbox.resolve('worktrees/repo/feature/README.md'),
    path.join(data, 'worktrees/repo/feature/README.md'),
  );

  assert.equal(
    sandbox.resolve('auth.json.d/x'),
    path.join(data, 'auth.json.d/x'),
  );
});

test('the root of a multi-folder workspace leaves out a folder that is or sits inside a hidden path', () => {
  const {data, worktree, hidden} = dataFolder();
  const db = path.join(data, 'database');
  const pg = path.join(db, 'pg-data');
  mkdirSync(pg);
  const refused = /n8n Werk's own secrets/;
  const mounts = (...dirs: string[]) =>
    new LocalSandbox({
      mounts: dirs.map((p, i) => ({name: `m${i}`, path: p})),
      isolation: 'none',
      hidden,
    });

  for (const secret of [db, pg]) {
    const sandbox = mounts(worktree, secret);

    assert.deepEqual(
      sandbox.locate('.').map(l => l.abs),
      [worktree],
    );

    assert.throws(() => sandbox.locate('m1'), refused);
  }

  // A folder that only contains a hidden path stays: the tools skip the secrets inside it.
  assert.deepEqual(
    mounts(worktree, data)
      .locate('.')
      .map(l => l.abs),
    [worktree, data],
  );

  assert.throws(() => mounts(db, pg).locate('.'), refused);
});

test('a hidden path outside the mounts is refused rather than offered for approval', () => {
  const {worktree, data, hidden} = dataFolder();
  const sandbox = new LocalSandbox({root: worktree, isolation: 'none', hidden});
  const secret = path.join(data, 'auth.json');

  assert.equal(sandbox.outsideFolder(secret), undefined);
  sandbox.allowFolder(data);
  assert.throws(() => sandbox.resolve(secret), /n8n Werk's own secrets/);
});

test(
  'a Seatbelt command cannot read hidden paths but still reads and writes its worktree',
  macos,
  async () => {
    const {data, worktree, hidden} = dataFolder();
    const sandbox = new LocalSandbox({
      root: worktree,
      isolation: 'seatbelt',
      hidden,
    });

    const secrets = await sandbox.exec(
      [
        `cat "${data}/auth.json"`,
        `cat "${data}/AUTH.JSON"`,
        `cat "${data}/auth.json.123.1.tmp"`,
        `cat "${data}/database/pg"`,
        // Seatbelt checks the path a file is opened by: a link the command makes would be a way around it.
        `ln "${data}/auth.json" hard.json`,
        `cp "${data}/auth.json" copy.json`,
        `echo overwritten > "${data}/auth.json"`,
        'true',
      ].join('; '),
    );

    assert.doesNotMatch(secrets.output, /sk-secret/);
    assert.equal(
      secrets.output.match(/Operation not permitted/gi)?.length,
      7,
      secrets.output,
    );

    assert.equal(
      readFileSync(path.join(data, 'auth.json'), 'utf8'),
      '{"key":"sk-secret"}',
    );

    const work = await sandbox.exec(
      `cat README.md && echo changed > notes.txt && cat notes.txt && ls "${data}"`,
    );

    assert.equal(work.exitCode, 0, work.output);
    assert.match(work.output, /^hellochanged$/m);
    // Names stay listable; only contents are refused.
    assert.match(work.output, /auth\.json/);
  },
);

test(
  'hidden paths stay refused when a mount or approved folder contains the data folder',
  macos,
  async () => {
    const {data, hidden} = dataFolder();
    const sandbox = new LocalSandbox({
      root: path.dirname(data),
      isolation: 'seatbelt',
      hidden,
    });

    sandbox.allowFolder(data);

    const r = await sandbox.exec(
      `cat "${data}/auth.json"; echo x > "${data}/auth.json"; echo ok > "${data}/other.txt" && cat "${data}/other.txt"`,
    );

    assert.doesNotMatch(r.output, /sk-secret/);
    assert.equal(
      r.output.match(/Operation not permitted/gi)?.length,
      2,
      r.output,
    );

    assert.match(r.output, /^ok$/m);
  },
);

test(
  'a read-only sandbox, as the Orchestrator has, keeps hidden paths closed too',
  macos,
  async () => {
    const {data, hidden} = dataFolder();
    const sandbox = new LocalSandbox({
      root: data,
      isolation: 'seatbelt',
      readOnlyMounts: true,
      hidden,
    });

    assert.throws(() => sandbox.resolve('auth.json'), /n8n Werk's own secrets/);

    // Asking to run outside the sandbox changes nothing in a read-only one.
    for (const unsandboxed of [false, true]) {
      const r = await sandbox.exec(
        `cat auth.json database/pg; grep -r sk-secret . ; cat worktrees/repo/feature/README.md`,
        {unsandboxed},
      );

      assert.doesNotMatch(r.output, /sk-secret/);
      assert.match(r.output, /hello/);
    }
  },
);
