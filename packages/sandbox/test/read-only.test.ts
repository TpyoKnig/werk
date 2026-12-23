import assert from 'node:assert/strict';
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
import {test, type TestContext} from 'node:test';

import {type IsolationMode, LocalSandbox} from '../src/index.ts';
import {seatbeltAvailable} from '../src/seatbelt.ts';

function fixture(t: TestContext, isolation: IsolationMode) {
  const parent = realpathSync(mkdtempSync(join(tmpdir(), 'loop-ro-')));
  t.after(() => rmSync(parent, {recursive: true, force: true}));
  const root = join(parent, 'checkout');
  const other = join(parent, 'other');
  mkdirSync(root);
  mkdirSync(other);
  writeFileSync(join(root, 'README.md'), 'hello');

  const sandbox = new LocalSandbox({root, isolation, readOnlyMounts: true});
  // A folder the user allowed is read like the mounts, and as closed to writes.
  sandbox.allowFolder(other);

  return {root, other, sandbox};
}

/** Reads work; a write by a command fails, sandboxed or asked to run outside, in the mount and an allowed folder. */
async function readsButNeverWrites(t: TestContext, isolation: IsolationMode) {
  const {root, other, sandbox} = fixture(t, isolation);
  assert.equal(sandbox.canEscalate, false);
  const read = await sandbox.exec('cat README.md');
  assert.equal(read.output, 'hello', read.output);

  for (const dir of [root, other])
    for (const unsandboxed of [false, true]) {
      const wrote = await sandbox.exec(`echo x > "${dir}/new.txt"`, {
        unsandboxed,
      });

      assert.notEqual(wrote.exitCode, 0, wrote.output);
      assert.equal(existsSync(join(dir, 'new.txt')), false);
    }

  // Commands still have somewhere to put scratch files.
  const scratch = await sandbox.exec(
    'f="${TMPDIR:-/tmp}/loop-ro-scratch-$$" && echo x > "$f" && rm "$f"',
  );

  assert.equal(scratch.exitCode, 0, scratch.output);
}

test('a read-only sandbox reads files and refuses to write them', async t => {
  const {root, sandbox} = fixture(t, 'none');
  assert.equal(await sandbox.readFile('README.md'), 'hello');
  await assert.rejects(sandbox.writeFile('README.md', 'changed'), /read-only/);
  await assert.rejects(sandbox.writeFile('new.txt', 'x'), /read-only/);
  assert.equal(existsSync(join(root, 'new.txt')), false);
});

test('without OS isolation a read-only sandbox runs no commands', async t => {
  const {sandbox} = fixture(t, 'none');
  assert.equal(sandbox.canEscalate, false);
  await assert.rejects(sandbox.exec('true'), /Commands are unavailable/);
  await assert.rejects(
    sandbox.exec('true', {unsandboxed: true}),
    /Commands are unavailable/,
  );

  assert.match(sandbox.description, /read-only/);
});

test(
  'under Seatbelt, commands read a read-only sandbox and cannot write it',
  {skip: !seatbeltAvailable()},
  t => readsButNeverWrites(t, 'seatbelt'),
);

test(
  'under Bubblewrap, commands read a read-only sandbox and cannot write it',
  {skip: process.platform !== 'linux'},
  t => readsButNeverWrites(t, 'bubblewrap'),
);
