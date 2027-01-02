import assert from 'node:assert/strict';
import {spawn, spawnSync} from 'node:child_process';
import {once} from 'node:events';
import {
  chmodSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  readlinkSync,
  realpathSync,
  renameSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import {tmpdir} from 'node:os';
import path from 'node:path';
import {test, type TestContext} from 'node:test';
import {setTimeout as sleep} from 'node:timers/promises';

import {
  type CloudProvider,
  CloudSandbox,
  daytona,
  dispatchCloudProviderRpc,
  type FileTreeEdit,
  localBoxes,
  remoteCloudProvider,
} from '../src/index.ts';

/**
 * A box with one empty workspace folder, `app`, and what each command it was sent looked like. All of it is under
 * `tmp`, which goes when the test ends; `outside` is a folder there that is no part of the box.
 */
async function machine(
  t: TestContext,
  wrap: (p: CloudProvider) => CloudProvider = p => p,
) {
  const tmp = realpathSync(mkdtempSync(path.join(tmpdir(), 'loop-file-tree-')));
  t.after(() => rmSync(tmp, {recursive: true, force: true}));
  const outside = path.join(tmp, 'outside');
  mkdirSync(outside);
  const boxes = localBoxes(path.join(tmp, 'machine'));

  const commands: {command: string; env?: Record<string, string>}[] = [];
  const provider = wrap({
    ...boxes,
    exec(id, command, opts) {
      commands.push({command, env: opts?.env});

      return boxes.exec(id, command, opts);
    },
  });

  const sandbox = new CloudSandbox({
    provider,
    repos: [{name: 'app', origin: async () => null}],
  });

  await sandbox.ready();
  commands.length = 0;
  const app = path.join(boxes.workdir, 'app');

  return {
    sandbox,
    app,
    workdir: boxes.workdir,
    outside,
    commands,
    edit: (edit: FileTreeEdit) => sandbox.editFileTree(edit),
  };
}

/** For `machine`: these programs, each the text of a `sh` script, are found on the box before its own. */
function instead(t: TestContext, programs: Record<string, string>) {
  const bin = mkdtempSync(path.join(tmpdir(), 'loop-file-tree-bin-'));
  t.after(() => rmSync(bin, {recursive: true, force: true}));
  for (const [name, script] of Object.entries(programs))
    writeFileSync(path.join(bin, name), `#!/bin/sh\n${script}\n`, {
      mode: 0o755,
    });

  return (p: CloudProvider): CloudProvider => ({
    ...p,
    exec: (id, command, opts) =>
      p.exec(id, command, {
        ...opts,
        env: {...opts?.env, PATH: `${bin}:${process.env.PATH}`},
      }),
  });
}

/**
 * A box as `machine` gives, where the first time the program runs `tool` it stops just before it, as if the machine
 * had gone slow there. `reached` resolves once it has stopped, and `go` lets it run on.
 */
async function stoppedAt(t: TestContext, tool: string) {
  const gate = mkdtempSync(path.join(tmpdir(), 'loop-file-tree-gate-'));
  const go = () => writeFileSync(path.join(gate, 'go'), '');
  // A test that fails half way still lets the program end.
  t.after(go);
  t.after(() => rmSync(gate, {recursive: true, force: true}));
  mkdirSync(path.join(gate, 'armed'));
  const real = spawnSync('/bin/sh', ['-c', `command -v ${tool}`])
    .stdout.toString()
    .trim();

  // Only one caller gets to remove the folder, so only the first stops.
  writeFileSync(
    path.join(gate, tool),
    [
      '#!/bin/sh',
      `if rmdir '${gate}/armed' 2>/dev/null; then`,
      `  : >'${gate}/reached'`,
      `  until [ -e '${gate}/go' ]; do sleep 0.01; done`,
      'fi',
      `exec '${real}' "$@"`,
      '',
    ].join('\n'),
    {mode: 0o755},
  );

  const box = await machine(t, p => ({
    ...p,
    exec: (id, command, opts) =>
      p.exec(id, command, {
        ...opts,
        env: {...opts?.env, PATH: `${gate}:${process.env.PATH}`},
      }),
  }));

  return {
    ...box,
    async reached() {
      while (!existsSync(path.join(gate, 'reached'))) await sleep(5);
    },
    go,
  };
}

/** Names a shell would trip on if one were ever part of a command. */
const AWKWARD = [
  'two words.txt',
  "it's.txt",
  'say "hi".txt',
  'line\nbreak.txt',
  '-rf',
  '--help.txt',
  'naïve 文件 🗂.txt',
  '$(touch pwned).txt',
  '`touch pwned`.txt',
  '; touch pwned #.txt',
  '*.txt',
  ' padded ',
  'back\\slash.txt',
  'ends with a line break\n',
];

test('each change is made in the box: create, rename, move, duplicate, delete', async t => {
  const {app, edit} = await machine(t);

  assert.deepEqual(
    await edit({op: 'create', path: `${app}/a.txt`, kind: 'file'}),
    {done: true, copy: ''},
  );

  assert.equal(readFileSync(`${app}/a.txt`, 'utf8'), '');

  // Folders in between are made, as they are for a file made on this computer.
  await edit({op: 'create', path: `${app}/deep/er/sub`, kind: 'folder'});
  assert.ok(lstatSync(`${app}/deep/er/sub`).isDirectory());
  await edit({op: 'create', path: `${app}/new/in.txt`, kind: 'file'});
  assert.ok(existsSync(`${app}/new/in.txt`));

  writeFileSync(`${app}/a.txt`, 'kept');
  await edit({op: 'rename', from: `${app}/a.txt`, to: `${app}/b.txt`});
  assert.ok(!existsSync(`${app}/a.txt`));
  await edit({op: 'rename', from: `${app}/b.txt`, to: `${app}/deep/b.txt`});
  assert.equal(readFileSync(`${app}/deep/b.txt`, 'utf8'), 'kept');

  assert.deepEqual(await edit({op: 'duplicate', path: `${app}/deep/b.txt`}), {
    done: true,
    copy: 'b copy.txt',
  });

  assert.deepEqual(await edit({op: 'duplicate', path: `${app}/deep/b.txt`}), {
    done: true,
    copy: 'b copy 2.txt',
  });

  assert.equal(readFileSync(`${app}/deep/b copy 2.txt`, 'utf8'), 'kept');

  // A folder's copy is named whole, dots and all, and has what the folder has.
  mkdirSync(`${app}/v1.2`);
  writeFileSync(`${app}/v1.2/inner.txt`, 'in');
  symlinkSync('inner.txt', `${app}/v1.2/link`);
  assert.deepEqual(await edit({op: 'duplicate', path: `${app}/v1.2`}), {
    done: true,
    copy: 'v1.2 copy',
  });

  assert.equal(readFileSync(`${app}/v1.2 copy/inner.txt`, 'utf8'), 'in');
  assert.ok(lstatSync(`${app}/v1.2 copy/link`).isSymbolicLink());

  // A name without an extension, and one that is all extension.
  writeFileSync(`${app}/Makefile`, '');
  writeFileSync(`${app}/.env`, '');
  assert.equal(
    (await edit({op: 'duplicate', path: `${app}/Makefile`})).done &&
      existsSync(`${app}/Makefile copy`),
    true,
  );

  assert.deepEqual(await edit({op: 'duplicate', path: `${app}/.env`}), {
    done: true,
    copy: '.env copy',
  });

  await edit({op: 'delete', path: `${app}/deep`});
  assert.ok(!existsSync(`${app}/deep`));
  await edit({op: 'delete', path: `${app}/Makefile`});
  assert.ok(!existsSync(`${app}/Makefile`));
});

test('a name is never part of the command: awkward ones are changed as they are and run nothing', async t => {
  const {app, workdir, edit, commands} = await machine(t);

  for (const name of AWKWARD) {
    const label = JSON.stringify(name);
    const renamed = `${name}.moved`;

    assert.deepEqual(
      await edit({op: 'create', path: `${app}/${name}`, kind: 'file'}),
      {done: true, copy: ''},
      label,
    );

    assert.ok(readdirSync(app).includes(name), label);

    assert.deepEqual(
      await edit({
        op: 'rename',
        from: `${app}/${name}`,
        to: `${app}/${renamed}`,
      }),
      {done: true, copy: ''},
      label,
    );

    assert.deepEqual(readdirSync(app), [renamed], label);

    const dup = await edit({op: 'duplicate', path: `${app}/${renamed}`});
    assert.ok(dup.done, label);
    assert.ok(readdirSync(app).includes(dup.copy), `${label} as ${dup.copy}`);

    for (const entry of [renamed, dup.copy])
      assert.deepEqual(
        await edit({op: 'delete', path: `${app}/${entry}`}),
        {done: true, copy: ''},
        label,
      );

    assert.deepEqual(readdirSync(app), [], label);
  }

  // The same for a folder with such a name, moved with what's in it.
  await edit({op: 'create', path: `${app}/-d 'q'\n/in.txt`, kind: 'file'});
  await edit({op: 'rename', from: `${app}/-d 'q'\n`, to: `${app}/$HOME`});
  assert.deepEqual(readdirSync(`${app}/$HOME`), ['in.txt']);

  // Nothing a name said was run, here or in the folder commands start in.
  assert.deepEqual(readdirSync(workdir), ['app']);
  assert.ok(!existsSync(path.join(app, 'pwned')));

  // One program did all of it: what differed between the edits was only ever in the environment.
  assert.equal(new Set(commands.map(c => c.command)).size, 1);
  assert.ok(commands.every(c => !c.command.includes('pwned')));
  assert.ok(commands.every(c => c.env?.TREE_ROOTS === app));
});

test('a name already taken is refused, and nothing is overwritten', async t => {
  const {app, outside, edit} = await machine(t);
  const taken = {done: false, why: 'exists'};

  writeFileSync(`${app}/a.txt`, 'a');
  writeFileSync(`${app}/b.txt`, 'b');
  mkdirSync(`${app}/dir`);
  writeFileSync(`${app}/dir/a.txt`, 'inner');

  for (const kind of ['file', 'folder'] as const) {
    assert.deepEqual(
      await edit({op: 'create', path: `${app}/a.txt`, kind}),
      taken,
    );

    assert.deepEqual(
      await edit({op: 'create', path: `${app}/dir`, kind}),
      taken,
    );
  }

  assert.deepEqual(
    await edit({op: 'rename', from: `${app}/a.txt`, to: `${app}/b.txt`}),
    taken,
  );

  // Onto a folder isn't "into" it either.
  assert.deepEqual(
    await edit({op: 'rename', from: `${app}/a.txt`, to: `${app}/dir`}),
    taken,
  );

  assert.deepEqual(
    await edit({op: 'rename', from: `${app}/a.txt`, to: `${app}/dir/a.txt`}),
    taken,
  );

  // A link whose target is gone still has the name, and nothing is written where it points.
  symlinkSync(path.join(outside, 'planted.txt'), `${app}/dangling`);
  assert.deepEqual(
    await edit({op: 'create', path: `${app}/dangling`, kind: 'file'}),
    taken,
  );

  assert.deepEqual(
    await edit({op: 'rename', from: `${app}/a.txt`, to: `${app}/dangling`}),
    taken,
  );

  assert.deepEqual(readdirSync(outside), []);

  // A link to a file isn't that file under another name: moving the file onto it would leave only the link.
  symlinkSync('b.txt', `${app}/to-b`);
  assert.deepEqual(
    await edit({op: 'rename', from: `${app}/b.txt`, to: `${app}/to-b`}),
    taken,
  );

  assert.deepEqual(
    await edit({op: 'rename', from: `${app}/to-b`, to: `${app}/b.txt`}),
    taken,
  );

  assert.equal(readFileSync(`${app}/a.txt`, 'utf8'), 'a');
  assert.equal(readFileSync(`${app}/b.txt`, 'utf8'), 'b');
  assert.equal(readFileSync(`${app}/dir/a.txt`, 'utf8'), 'inner');

  // What isn't there can't be renamed, copied or deleted.
  const gone = {done: false, why: 'source'};
  assert.deepEqual(
    await edit({op: 'rename', from: `${app}/none`, to: `${app}/x`}),
    gone,
  );

  assert.deepEqual(await edit({op: 'duplicate', path: `${app}/none`}), gone);
  assert.deepEqual(await edit({op: 'delete', path: `${app}/none`}), gone);
});

test('the machine refuses what is outside the workspace once links are followed, whatever the path says', async t => {
  const {app, workdir, outside, edit} = await machine(t);
  // Other workspaces' folders on the same machine, beside this one. The second one's name starts as this one's does.
  const other = path.join(workdir, 'other');
  const longer = path.join(workdir, 'app-private');
  const from = {done: false, why: 'source'};
  const to = {done: false, why: 'destination'};

  for (const dir of [outside, other, longer]) {
    mkdirSync(path.join(dir, 'sub'), {recursive: true});
    writeFileSync(path.join(dir, 'keep.txt'), 'keep');
  }

  writeFileSync(`${app}/a.txt`, 'a');
  mkdirSync(`${app}/sub`);
  symlinkSync(outside, `${app}/out`);
  symlinkSync('../../other', `${app}/sub/up`);
  symlinkSync('../app-private', `${app}/longer`);

  for (const [link, dir] of [
    [`${app}/out`, outside],
    [`${app}/sub/up`, other],
    [`${app}/longer`, longer],
    [longer, longer],
    // No link at all: a path that is simply somewhere else, or climbs out with `..`.
    [outside, outside],
    [`${app}/../other`, other],
    [`${app}/sub/../../other`, other],
  ] as const) {
    for (const kind of ['file', 'folder'] as const) {
      assert.deepEqual(
        await edit({op: 'create', path: `${link}/new`, kind}),
        to,
        link,
      );

      assert.deepEqual(
        await edit({op: 'create', path: `${link}/made/deep/new`, kind}),
        to,
        link,
      );
    }

    assert.deepEqual(
      await edit({op: 'rename', from: `${app}/a.txt`, to: `${link}/a.txt`}),
      to,
      link,
    );

    assert.deepEqual(
      await edit({op: 'rename', from: `${link}/keep.txt`, to: `${app}/got`}),
      from,
      link,
    );

    assert.deepEqual(
      await edit({op: 'duplicate', path: `${link}/keep.txt`}),
      from,
      link,
    );

    assert.deepEqual(
      await edit({op: 'delete', path: `${link}/keep.txt`}),
      from,
      link,
    );

    assert.deepEqual(
      await edit({op: 'delete', path: `${link}/sub`}),
      from,
      link,
    );

    assert.deepEqual(readdirSync(dir).sort(), ['keep.txt', 'sub'], link);
    assert.deepEqual(readdirSync(path.join(dir, 'sub')), [], link);
  }

  // The workspace's own folder isn't an entry in it: it can't be renamed, copied beside itself or deleted.
  for (const root of [app, `${app}/sub/..`]) {
    assert.deepEqual(await edit({op: 'delete', path: root}), from);
    assert.deepEqual(await edit({op: 'duplicate', path: root}), from);
    assert.deepEqual(
      await edit({op: 'rename', from: root, to: `${workdir}/gone`}),
      from,
    );
  }

  const folders = ['app', 'app-private', 'other'];
  assert.deepEqual(readdirSync(workdir).sort(), folders);

  // Dots after a folder that isn't there yet can't be followed until it is made: nothing is, on either side of them.
  for (const kind of ['file', 'folder'] as const)
    for (const dotted of [
      `${app}/new/../../planted/x`,
      `${app}/new/../../planted`,
      `${app}/new/./x`,
      `${app}/new//x`,
      `${app}/new/`,
      'app/new',
    ])
      assert.deepEqual(
        await edit({op: 'create', path: dotted, kind}),
        to,
        dotted,
      );
  assert.deepEqual(
    await edit({op: 'rename', from: `${app}/a.txt`, to: `${app}/new/../b`}),
    to,
  );

  assert.deepEqual(readdirSync(workdir).sort(), folders);
  assert.ok(!existsSync(`${app}/new`));

  // Folders aren't made through a link that leads nowhere yet, so none appear where it points.
  symlinkSync(path.join(outside, 'later'), `${app}/later`);
  await assert.rejects(
    edit({op: 'create', path: `${app}/later/deep/new`, kind: 'folder'}),
  );

  assert.deepEqual(readdirSync(outside).sort(), ['keep.txt', 'sub']);

  // Copying a link copies the link, not what it leads to; and a link is the workspace's own to delete.
  assert.deepEqual(await edit({op: 'duplicate', path: `${app}/out`}), {
    done: true,
    copy: 'out copy',
  });

  assert.ok(lstatSync(`${app}/out copy`).isSymbolicLink());
  for (const link of ['out', 'out copy', 'sub/up', 'later'])
    assert.deepEqual(await edit({op: 'delete', path: `${app}/${link}`}), {
      done: true,
      copy: '',
    });
  assert.equal(readFileSync(`${app}/a.txt`, 'utf8'), 'a');
  assert.equal(readFileSync(path.join(outside, 'keep.txt'), 'utf8'), 'keep');
  assert.equal(readFileSync(path.join(other, 'keep.txt'), 'utf8'), 'keep');
});

test('what a repository brings with it (links out of the workspace, a pipe) leads no change out of the workspace', async t => {
  const {app, outside, edit} = await machine(t);
  const done = {done: true, copy: ''};
  const taken = {done: false, why: 'exists'};
  mkdirSync(path.join(outside, 'sub'));
  writeFileSync(path.join(outside, 'keep.txt'), 'keep');
  writeFileSync(`${app}/a.txt`, 'a');
  mkdirSync(`${app}/dir/sub`, {recursive: true});
  writeFileSync(`${app}/dir/in.txt`, 'in');
  // As a clone can hold them: links to a folder and to a file outside, inside a folder too, and a pipe.
  symlinkSync(outside, `${app}/out`);
  symlinkSync(path.join(outside, 'keep.txt'), `${app}/kept`);
  symlinkSync(outside, `${app}/dir/out`);
  symlinkSync(path.join(outside, 'keep.txt'), `${app}/dir/kept`);
  symlinkSync('.', `${app}/here`);
  spawnSync('mkfifo', [`${app}/pipe`, `${app}/dir/pipe`]);

  // A name one of them has is taken: nothing is moved onto it, into it or through it.
  for (const name of ['out', 'kept', 'pipe'])
    for (const edited of [
      {op: 'rename', from: `${app}/a.txt`, to: `${app}/${name}`},
      {op: 'rename', from: `${app}/dir`, to: `${app}/${name}`},
      {op: 'create', path: `${app}/${name}`, kind: 'file'},
      {op: 'create', path: `${app}/${name}`, kind: 'folder'},
    ] as const)
      assert.deepEqual(await edit(edited), taken, JSON.stringify(edited));

  // A copy doesn't take a name one of them has, and a copy of one of them is a link like it.
  symlinkSync(path.join(outside, 'keep.txt'), `${app}/a copy.txt`);
  symlinkSync(outside, `${app}/dir copy`);
  assert.deepEqual(await edit({op: 'duplicate', path: `${app}/a.txt`}), {
    done: true,
    copy: 'a copy 2.txt',
  });

  // The folder's copy has its links and its pipe as they are, not what the links lead to.
  assert.deepEqual(await edit({op: 'duplicate', path: `${app}/dir`}), {
    done: true,
    copy: 'dir copy 2',
  });

  assert.deepEqual(readdirSync(`${app}/dir copy 2`).sort(), [
    'in.txt',
    'kept',
    'out',
    'pipe',
    'sub',
  ]);

  assert.equal(readlinkSync(`${app}/dir copy 2/out`), outside);
  assert.ok(lstatSync(`${app}/dir copy 2/pipe`).isFIFO());
  assert.deepEqual(await edit({op: 'duplicate', path: `${app}/kept`}), {
    done: true,
    copy: 'kept copy',
  });

  assert.equal(
    readlinkSync(`${app}/kept copy`),
    path.join(outside, 'keep.txt'),
  );

  // Moved, a link is still the link; a folder can't be moved into itself by way of one.
  assert.deepEqual(
    await edit({op: 'rename', from: `${app}/kept`, to: `${app}/dir/sub/k`}),
    done,
  );

  assert.deepEqual(
    await edit({op: 'rename', from: `${app}/out`, to: `${app}/dir/sub/o`}),
    done,
  );

  assert.equal(readlinkSync(`${app}/dir/sub/o`), outside);
  await assert.rejects(
    edit({op: 'rename', from: `${app}/dir`, to: `${app}/here/dir/sub/in`}),
  );

  assert.deepEqual(readdirSync(`${app}/dir/sub`).sort(), ['k', 'o']);

  // Deleted, each takes only itself with it, and a folder only what is in it.
  for (const name of [
    'dir/sub/k',
    'dir/sub/o',
    'a copy.txt',
    'dir copy',
    'kept copy',
    'dir copy 2',
    'dir',
    'pipe',
    'here',
  ])
    assert.deepEqual(await edit({op: 'delete', path: `${app}/${name}`}), done);
  assert.deepEqual(readdirSync(app).sort(), ['a copy 2.txt', 'a.txt']);
  assert.deepEqual(readdirSync(outside).sort(), ['keep.txt', 'sub']);
  assert.deepEqual(readdirSync(path.join(outside, 'sub')), []);
  assert.equal(readFileSync(path.join(outside, 'keep.txt'), 'utf8'), 'keep');
});

test('copies made at the same moment each get a name of their own', async t => {
  const {app, outside, edit} = await machine(t);
  mkdirSync(`${app}/dir`);
  writeFileSync(`${app}/dir/in.txt`, 'in');
  writeFileSync(`${app}/run.sh`, '#!/bin/sh\n');
  // Set outright: the mode a file is made with is cut down by whatever umask the tests run under.
  chmodSync(`${app}/run.sh`, 0o755);
  symlinkSync('run.sh', `${app}/link`);
  // A copy of this one must not be made through an earlier copy of it, which leads to the same folder.
  symlinkSync(outside, `${app}/out`);

  for (const [name, stem, ext] of [
    ['dir', 'dir', ''],
    ['run.sh', 'run', '.sh'],
    ['link', 'link', ''],
    ['out', 'out', ''],
  ] as const) {
    const made = await Promise.all(
      Array.from({length: 12}, async () =>
        edit({op: 'duplicate', path: `${app}/${name}`}),
      ),
    );

    assert.deepEqual(
      made.map(m => m.done && m.copy).sort(),
      Array.from(
        {length: 12},
        (_, i) => `${stem} copy${i ? ` ${i + 1}` : ''}${ext}`,
      ).sort(),
      name,
    );
  }

  for (const entry of readdirSync(app)) {
    // A folder's copies hold what the folder holds, not one another.
    if (entry.startsWith('dir'))
      assert.deepEqual(readdirSync(`${app}/${entry}`), ['in.txt'], entry);
    // A file's copies are whole, and can be run as it can.
    else if (entry.startsWith('run')) {
      assert.equal(readFileSync(`${app}/${entry}`, 'utf8'), '#!/bin/sh\n');
      assert.equal(statSync(`${app}/${entry}`).mode & 0o777, 0o755, entry);
    } else
      assert.equal(
        readlinkSync(`${app}/${entry}`),
        entry.startsWith('out') ? outside : 'run.sh',
        entry,
      );
  }

  assert.equal(readdirSync(app).length, 52);
  assert.deepEqual(readdirSync(outside), []);
});

test('a pipe is not copied, as it is not on this computer, and is still an entry to rename or delete', async t => {
  const {app, edit} = await machine(t);
  spawnSync('mkfifo', [`${app}/pipe`]);

  await assert.rejects(
    edit({op: 'duplicate', path: `${app}/pipe`}),
    /^Error: pipe is not a file, a folder or a link\.$/,
  );

  assert.deepEqual(readdirSync(app), ['pipe']);

  assert.deepEqual(
    await edit({op: 'rename', from: `${app}/pipe`, to: `${app}/p`}),
    {done: true, copy: ''},
  );

  assert.deepEqual(await edit({op: 'delete', path: `${app}/p`}), {
    done: true,
    copy: '',
  });

  assert.deepEqual(readdirSync(app), []);
});

test('entries given one name at the same moment: one gets it, and the others stay as they were', async t => {
  const {app, outside, edit} = await machine(t);
  // Whichever of these gets the name first, none of the others may end up in it or go where it leads.
  symlinkSync(outside, `${app}/out`);
  mkdirSync(`${app}/dir`);
  writeFileSync(`${app}/dir/in.txt`, 'in');
  const files = Array.from({length: 10}, (_, i) => `f${i}.txt`);
  for (const f of files) writeFileSync(`${app}/${f}`, f);
  const names = ['out', 'dir', ...files];

  const made = await Promise.all(
    names.map(async name =>
      edit({op: 'rename', from: `${app}/${name}`, to: `${app}/x`}),
    ),
  );

  const won = names.filter((_, i) => made[i]?.done);
  assert.equal(won.length, 1, JSON.stringify(made));
  assert.deepEqual(
    made.filter(m => !m.done),
    Array.from({length: 11}, () => ({done: false, why: 'exists'})),
  );

  assert.deepEqual(readdirSync(outside), []);
  assert.deepEqual(
    readdirSync(app).sort(),
    ['x', ...names.filter(n => n !== won[0])].sort(),
  );

  for (const f of files.filter(n => n !== won[0]))
    assert.equal(readFileSync(`${app}/${f}`, 'utf8'), f);
  if (won[0] === 'dir') assert.deepEqual(readdirSync(`${app}/x`), ['in.txt']);
  else if (won[0] === 'out') assert.equal(readlinkSync(`${app}/x`), outside);
  else assert.equal(readFileSync(`${app}/x`, 'utf8'), won[0]);
  if (won[0] !== 'dir') assert.deepEqual(readdirSync(`${app}/dir`), ['in.txt']);
});

test('folders still to be made are not made through a link that takes the name of one meanwhile', async t => {
  // Short waits for one another, or the rounds take half a minute.
  const {app, outside, edit} = await machine(
    t,
    instead(t, {sleep: 'exec /bin/sleep 0.01'}),
  );

  // A matter of timing, so many times over: a link to a folder outside is renamed `new` while files are being made
  // under a folder `new` that isn't there yet.
  for (let round = 0; round < 40; round++) {
    symlinkSync(outside, `${app}/out`);
    await Promise.all([
      edit({op: 'rename', from: `${app}/out`, to: `${app}/new`}),
      ...Array.from({length: 8}, async (_, i) => {
        await sleep(i * 2);

        // One that meets the rename half way may fail. What it may not do is make a folder where the link leads.
        return edit({
          op: 'create',
          path: `${app}/new/d${i}/deep/x.txt`,
          kind: 'file',
        }).catch(() => null);
      }),
    ]);

    assert.deepEqual(readdirSync(outside), [], `round ${round}`);
    rmSync(`${app}/new`, {recursive: true, force: true});
    rmSync(`${app}/out`, {force: true});
  }
});

// What a second device could send while a change is part made. Each pair of changes takes the name the first one is
// about to use and gives it to a link that leads out of the workspace.
const MEANWHILE: {
  about: string;
  first: (app: string) => FileTreeEdit;
  tool: string;
  others: (app: string) => [FileTreeEdit, FileTreeEdit];
  left: string[];
}[] = [
  {
    about: "a rename's new name",
    first: app => ({op: 'rename', from: `${app}/a.txt`, to: `${app}/x`}),
    tool: 'mv',
    others: app => [
      {op: 'delete', path: `${app}/x`},
      {op: 'rename', from: `${app}/out`, to: `${app}/x`},
    ],
    left: ['dir', 'to-keep', 'x'],
  },
  {
    about: 'the folder a move goes into',
    first: app => ({op: 'rename', from: `${app}/a.txt`, to: `${app}/dir/x`}),
    tool: 'mv',
    others: app => [
      {op: 'delete', path: `${app}/dir`},
      {op: 'rename', from: `${app}/out`, to: `${app}/dir`},
    ],
    left: ['dir', 'to-keep'],
  },
  {
    about: "the name of a folder's copy",
    first: app => ({op: 'duplicate', path: `${app}/dir`}),
    tool: 'cp',
    others: app => [
      {op: 'delete', path: `${app}/dir copy`},
      {op: 'rename', from: `${app}/out`, to: `${app}/dir copy`},
    ],
    left: ['a.txt', 'dir', 'dir copy', 'to-keep'],
  },
  {
    about: "the name of a file's copy",
    first: app => ({op: 'duplicate', path: `${app}/a.txt`}),
    tool: 'cp',
    others: app => [
      {op: 'delete', path: `${app}/a copy.txt`},
      {op: 'rename', from: `${app}/to-keep`, to: `${app}/a copy.txt`},
    ],
    left: ['a copy.txt', 'a.txt', 'dir', 'out'],
  },
];

for (const {about, first, tool, others, left} of MEANWHILE)
  test(`one change is made at a time: others wait for one that is part made, so ${about} can't be given to a link meanwhile`, async t => {
    const {app, outside, edit, reached, go} = await stoppedAt(t, tool);
    writeFileSync(path.join(outside, 'keep.txt'), 'keep');
    writeFileSync(`${app}/a.txt`, 'a');
    mkdirSync(`${app}/dir`);
    writeFileSync(`${app}/dir/in.txt`, 'in');
    symlinkSync(outside, `${app}/out`);
    symlinkSync(path.join(outside, 'keep.txt'), `${app}/to-keep`);

    const one = edit(first(app));
    await reached();

    let waiting = true;
    const [a, b] = others(app);
    const made = (async () => {
      const results = [await edit(a), await edit(b)];
      waiting = false;

      return results;
    })();

    // Long enough for both to have been made, were nothing holding them back.
    await sleep(300);
    assert.ok(waiting, 'the other changes were made before the first was done');
    go();

    assert.equal((await one).done, true);
    assert.deepEqual(await made, [
      {done: true, copy: ''},
      {done: true, copy: ''},
    ]);

    // Nothing went where the links lead.
    assert.deepEqual(readdirSync(outside), ['keep.txt']);
    assert.equal(readFileSync(path.join(outside, 'keep.txt'), 'utf8'), 'keep');
    assert.deepEqual(readdirSync(app).sort(), left);
  });

test('a process on the machine that gives a name to a link just before it is used has nothing moved or copied through the link', async t => {
  // The program takes a name and then moves or copies onto it. Here a process on the machine comes between those two
  // steps, which no change from the file tree can (see above), and puts a link to a folder outside in the way.
  const swapped = (app: string, outside: string, name: string) => {
    rmSync(`${app}/${name}`, {recursive: true, force: true});
    symlinkSync(outside, `${app}/${name}`);
  };

  for (const {about, tool, first, meanwhile} of [
    {
      about: 'the new name of a file',
      tool: 'mv',
      first: (app: string): FileTreeEdit => ({
        op: 'rename',
        from: `${app}/a.txt`,
        to: `${app}/x`,
      }),
      meanwhile: (app: string, outside: string) => swapped(app, outside, 'x'),
    },
    {
      about: 'the new name of a folder',
      tool: 'mv',
      first: (app: string): FileTreeEdit => ({
        op: 'rename',
        from: `${app}/dir`,
        to: `${app}/x`,
      }),
      meanwhile: (app: string, outside: string) => swapped(app, outside, 'x'),
    },
    {
      about: "the name of a link's copy",
      tool: 'ln',
      first: (app: string): FileTreeEdit => ({
        op: 'duplicate',
        path: `${app}/out`,
      }),
      meanwhile: (app: string, outside: string) =>
        swapped(app, outside, 'out copy'),
    },
    {
      // Not the name but the folder it is in: the file is renamed where it is, which is no longer at that path.
      about: 'the folder a file is renamed in',
      tool: 'mv',
      first: (app: string): FileTreeEdit => ({
        op: 'rename',
        from: `${app}/dir/in.txt`,
        to: `${app}/dir/y`,
      }),
      meanwhile: (app: string, outside: string) => {
        renameSync(`${app}/dir`, `${app}/moved`);
        symlinkSync(outside, `${app}/dir`);
      },
    },
  ]) {
    const {app, outside, edit, reached, go} = await stoppedAt(t, tool);
    writeFileSync(`${app}/a.txt`, 'a');
    mkdirSync(`${app}/dir`);
    writeFileSync(`${app}/dir/in.txt`, 'in');
    symlinkSync(outside, `${app}/out`);

    // A `mv` either puts the entry in the link's place or won't move it: either way the change may fail.
    const one = edit(first(app)).catch(() => null);
    await reached();
    meanwhile(app, outside);
    go();
    await one;

    assert.deepEqual(readdirSync(outside), [], about);
    // Both files are still in the workspace, once each, under one name or another.
    assert.deepEqual(
      readdirSync(app, {recursive: true, withFileTypes: true})
        .filter(entry => entry.isFile())
        .map(entry =>
          readFileSync(path.join(entry.parentPath, entry.name), 'utf8'),
        )
        .sort(),
      ['a', 'in'],
      about,
    );
  }
});

test('a command on the machine that keeps the lock has a change given up after a while, and not made later either', async t => {
  const log = mkdtempSync(path.join(tmpdir(), 'loop-file-tree-slept-'));
  t.after(() => rmSync(log, {recursive: true, force: true}));
  // Each wait is noted and not waited for.
  const {app, workdir, edit} = await machine(
    t,
    instead(t, {sleep: `echo "$1" >>'${log}/'$PPID`}),
  );

  writeFileSync(`${app}/a.txt`, 'a');

  const holder = spawn(
    '/bin/sh',
    [
      '-c',
      'exec 9<"$1"; flock 9 2>/dev/null || lockf 9; echo held; exec sleep 600',
      'sh',
      workdir,
    ],
    {stdio: ['ignore', 'pipe', 'inherit']},
  );

  t.after(() => holder.kill('SIGKILL'));
  await once(holder.stdout, 'data');

  await Promise.all(
    (
      [
        {op: 'create', path: `${app}/new.txt`, kind: 'file'},
        {op: 'rename', from: `${app}/a.txt`, to: `${app}/b.txt`},
        {op: 'duplicate', path: `${app}/a.txt`},
        {op: 'delete', path: `${app}/a.txt`},
      ] as const
    ).map(async change =>
      assert.rejects(
        edit(change),
        /^Error: Something else is changing files on this machine, so nothing was changed\./,
        change.op,
      ),
    ),
  );

  const waits = readdirSync(log).map(f =>
    readFileSync(path.join(log, f), 'utf8')
      .trim()
      .split('\n')
      .reduce((sum, s) => sum + Number(s), 0),
  );

  // Long enough for changes that take turns, and well inside the two minutes a change is allowed.
  assert.equal(waits.length, 4);
  for (const s of waits) assert.ok(s > 15 && s < 25, `waited ${s} s`);

  const gone = once(holder, 'exit');
  holder.kill('SIGKILL');
  await gone;
  await sleep(300);
  assert.deepEqual(readdirSync(app), ['a.txt']);
  assert.equal((await edit({op: 'delete', path: `${app}/a.txt`})).done, true);
});

test('a copy that fails half way is taken away again, and only that copy', async t => {
  const full = [
    'for to; do :; done',
    'if [ -d "$to" ]; then mkdir "$to/sub"; to="$to/sub/part"; fi',
    'echo part >"$to"',
    'echo "No space left on device" >&2',
    'exit 1',
  ].join('\n');

  const {app, edit} = await machine(t, instead(t, {cp: full}));
  writeFileSync(`${app}/a.txt`, 'a');
  writeFileSync(`${app}/a copy.txt`, 'kept');
  mkdirSync(`${app}/dir`);
  writeFileSync(`${app}/dir/in.txt`, 'in');
  mkdirSync(`${app}/dir copy`);
  writeFileSync(`${app}/dir copy/kept.txt`, 'kept');

  for (const name of ['a.txt', 'dir'])
    await assert.rejects(
      edit({op: 'duplicate', path: `${app}/${name}`}),
      /^Error: No space left on device$/,
    );

  assert.deepEqual(readdirSync(app, {recursive: true}).sort(), [
    'a copy.txt',
    'a.txt',
    'dir',
    'dir copy',
    path.join('dir copy', 'kept.txt'),
    path.join('dir', 'in.txt'),
  ]);

  assert.equal(readFileSync(`${app}/a copy.txt`, 'utf8'), 'kept');
  assert.equal(readFileSync(`${app}/a.txt`, 'utf8'), 'a');
});

test('a working folder that cannot be locked has no change made in it, and none is waited for', async t => {
  // As on a network disk without locks: BusyBox ends with the same code as for a lock something else has.
  const none = 'echo "No locks available" >&2; exit 1';
  const {app, edit} = await machine(t, instead(t, {flock: none, lockf: none}));
  writeFileSync(`${app}/a.txt`, 'a');
  await assert.rejects(
    edit({op: 'delete', path: `${app}/a.txt`}),
    /can't change files from the file tree/,
  );

  assert.ok(existsSync(`${app}/a.txt`));
});

test('a machine that cannot make one change at a time makes none', async t => {
  // No program here holds a lock: the shell's own commands still run, and nothing else is found.
  const {app, edit} = await machine(t, p => ({
    ...p,
    exec: (id, command, opts) =>
      p.exec(
        id,
        command,
        opts?.env?.TREE_OP
          ? {...opts, env: {...opts.env, PATH: '/nowhere'}}
          : opts,
      ),
  }));

  writeFileSync(`${app}/a.txt`, 'a');
  await assert.rejects(
    edit({op: 'delete', path: `${app}/a.txt`}),
    /can't change files from the file tree/,
  );

  assert.ok(existsSync(`${app}/a.txt`));
});

test('a change whose answer is lost is not made a second time, and a box that stopped is still woken for one', async t => {
  let lose = true;
  let stopped = false;
  let edits = 0;
  const gone = (code: string) => Object.assign(new Error(code), {code});

  const {app, edit} = await machine(t, p => ({
    ...p,
    async stat(id, abs) {
      if (!stopped) return p.stat(id, abs);
      stopped = false;
      throw gone('ECONNREFUSED');
    },
    async exec(id, command, opts) {
      const res = await p.exec(id, command, opts);
      if (!opts?.env?.TREE_OP) return res;
      edits++;
      if (!lose) return res;
      lose = false;
      // The change was made; what's lost is only the word that it was.
      throw gone('ECONNRESET');
    },
  }));

  writeFileSync(`${app}/a.txt`, 'a');
  await assert.rejects(
    edit({op: 'duplicate', path: `${app}/a.txt`}),
    /ECONNRESET/,
  );

  assert.deepEqual(readdirSync(app).sort(), ['a copy.txt', 'a.txt']);
  assert.equal(edits, 1);

  stopped = true;
  assert.deepEqual(await edit({op: 'delete', path: `${app}/a copy.txt`}), {
    done: true,
    copy: '',
  });

  assert.equal(stopped, false);
  assert.equal(edits, 2);
  assert.deepEqual(readdirSync(app), ['a.txt']);
});

test('nothing is changed when the change to make never reaches the machine', async t => {
  // A provider that runs commands but drops their environment.
  const {app, edit} = await machine(t, p => ({
    ...p,
    exec: (id, command, opts) => p.exec(id, command, {...opts, env: {}}),
  }));

  writeFileSync(`${app}/a.txt`, 'a');
  await assert.rejects(
    edit({op: 'delete', path: `${app}/a.txt`}),
    /can't change files from the file tree/,
  );

  assert.ok(existsSync(`${app}/a.txt`));
});

test('a name the environment cannot carry whole is refused before anything runs', async t => {
  const {app, edit, commands, sandbox} = await machine(t);

  await assert.rejects(
    edit({op: 'create', path: `${app}/a\0/../../etc`, kind: 'file'}),
    /can't be used/,
  );

  // Folders are told to the program one to a line.
  await assert.rejects(
    sandbox
      .view([{name: 'app', path: `${app}\n/`}])
      .editFileTree({op: 'create', path: '/etc/x', kind: 'file'}),
    /can't be used/,
  );

  assert.equal(commands.length, 0);
});

test('the same changes go through a remote provider, as from the desktop app to a server or a server to its box', async t => {
  const sent: {op?: string; args?: unknown[]}[] = [];
  const {app, edit} = await machine(t, backend =>
    remoteCloudProvider({
      serverUrl: 'https://server.test',
      token: 't',
      workdir: backend.workdir,
      fetch: (async (_url: string, init: RequestInit) => {
        const body = JSON.parse(String(init.body)) as {
          op: string;
          args: unknown[];
        };

        // Setting the box up runs commands without options, which the far side must have (JSON has no `undefined`).
        if (body.op === 'exec') body.args[2] ??= {};
        sent.push(body);

        return Response.json({
          ok: true,
          value:
            (await dispatchCloudProviderRpc(backend, body.op, body.args)) ??
            null,
        });
      }) as typeof fetch,
    }),
  );

  const name = `it's "$(touch pwned)"\n-x`;
  sent.length = 0;
  await edit({op: 'create', path: `${app}/${name}`, kind: 'file'});
  assert.deepEqual(await edit({op: 'duplicate', path: `${app}/${name}`}), {
    done: true,
    copy: `${name} copy`,
  });

  await edit({op: 'delete', path: `${app}/${name}`});
  assert.deepEqual(readdirSync(app), [`${name} copy`]);

  // Only calls an older server already answers, with the name in the environment it was sent.
  assert.deepEqual([...new Set(sent.map(s => s.op))].sort(), ['exec', 'stat']);
  const execs = sent
    .filter(s => s.op === 'exec')
    .map(s => s.args as [string, string, {env: Record<string, string>}]);

  assert.ok(execs.every(([, command]) => !command.includes('pwned')));
  assert.ok(execs.some(([, , o]) => o.env.TREE_TO === `${app}/${name}`));
});

test("daytona is sent the names as the command's environment, and its wrapping of the command leaves the program whole", async t => {
  const root = realpathSync(mkdtempSync(path.join(tmpdir(), 'loop-dayt-')));
  t.after(() => rmSync(root, {recursive: true, force: true}));
  const app = path.join(root, 'app');
  mkdirSync(app);
  const bodies: {command: string; envs?: Record<string, string>}[] = [];

  // A toolbox that runs an edit it's sent on this computer, with the environment it's sent.
  const provider = daytona({
    apiKey: 'k',
    apiUrl: 'https://d.test/api',
    fetch: (async (url: string, init: RequestInit) => {
      if (url.endsWith('/sandbox/b1'))
        return Response.json({
          id: 'b1',
          state: 'started',
          toolboxProxyUrl: 'https://tb.test/',
        });

      if (!url.endsWith('/process/execute'))
        return new Response('nope', {status: 404});

      const body = JSON.parse(String(init.body)) as (typeof bodies)[number];
      if (!body.envs?.TREE_OP) return Response.json({exitCode: 0, result: ''});
      bodies.push(body);
      // The folder it is told to lock is the machine's working folder, which this computer doesn't have.
      assert.equal(body.envs.TREE_HOME, provider.workdir);
      const ran = spawnSync('/bin/sh', ['-c', body.command], {
        cwd: root,
        env: {PATH: process.env.PATH, ...body.envs, TREE_HOME: root},
        encoding: 'utf8',
      });

      return Response.json({exitCode: ran.status, result: ran.stdout});
    }) as typeof fetch,
  });

  const box = new CloudSandbox({
    provider,
    boxId: 'b1',
    repos: [{name: 'app', origin: async () => null}],
  }).view([{name: 'app', path: app}]);

  const edit = (e: FileTreeEdit) => box.editFileTree(e);
  const name = `it's "$(touch pwned)"\n-x.txt`;
  await edit({op: 'create', path: `${app}/${name}`, kind: 'file'});
  assert.deepEqual(await edit({op: 'duplicate', path: `${app}/${name}`}), {
    done: true,
    copy: `it's "$(touch pwned)"\n-x copy.txt`,
  });

  assert.deepEqual(
    await edit({op: 'create', path: `${app}/${name}`, kind: 'file'}),
    {done: false, why: 'exists'},
  );

  symlinkSync(root, `${app}/out`);
  assert.deepEqual(await edit({op: 'delete', path: `${app}/out/app`}), {
    done: false,
    why: 'source',
  });

  await edit({op: 'delete', path: `${app}/${name}`});
  assert.deepEqual(readdirSync(app).sort(), [
    `it's "$(touch pwned)"\n-x copy.txt`,
    'out',
  ]);

  assert.deepEqual(readdirSync(root), ['app']);

  // A failure's reason comes back through the wrapper too.
  await assert.rejects(
    edit({
      op: 'create',
      path: `${app}/it's "$(touch pwned)"\n-x copy.txt/under-a-file`,
      kind: 'file',
    }),
    /exist|directory/i,
  );

  assert.equal(bodies.length, 6);
  for (const b of bodies) assert.ok(!b.command.includes('pwned'));
});
