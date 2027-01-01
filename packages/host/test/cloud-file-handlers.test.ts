import assert from 'node:assert/strict';
import {
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {test, type TestContext} from 'node:test';

import {fileTreeScope} from '@n8n-werk/protocol/host-api/file-tree';
import {type CloudProvider, CloudSandbox, localBoxes} from '@n8n-werk/sandbox';

import type {AppContext} from '../src/app-context.ts';
import {fileHandlers} from '../src/handlers/file-handlers.ts';
import {WorkspaceFileIndex} from '../src/workspace/file-index.ts';

/**
 * The file handlers over a workspace whose folder, "app", is on a cloud machine (a stand-in box), with a folder of the
 * same name on this computer beside it. `where` says which the open thread works in, and whether the host is a
 * cloud-only server. All of it is in one folder, which goes when the test ends; `outside` is a folder there that is
 * part of neither.
 */
async function setup(
  t: TestContext,
  where: {cloudOnly?: boolean; placement?: 'local' | 'cloud'; bot?: boolean} = {
    cloudOnly: true,
  },
  wrap: (p: CloudProvider) => CloudProvider = p => p,
) {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), 'loop-cloud-files-')));
  t.after(() => rmSync(dir, {recursive: true, force: true}));
  const outside = join(dir, 'outside');
  mkdirSync(outside);
  const boxes = localBoxes(join(dir, 'machine'));
  const box = new CloudSandbox({
    provider: wrap(boxes),
    repos: [{name: 'app', origin: async () => null}],
  });

  await box.ready();
  const here = join(dir, 'here', 'app');
  mkdirSync(here, {recursive: true});
  const trashed: string[] = [];
  // The checkout the tree shows.
  const scope = fileTreeScope({
    placement: where.cloudOnly ? 'cloud' : (where.placement ?? 'local'),
    workspaceId: 'w1',
    worktreeId: null,
    threadId: 't1',
  });

  const all = fileHandlers({
    store: {
      activeWorkspaceId: 'w1',
      activeThreadId: 't1',
      workspace: () => ({id: 'w1'}),
      placement: () => where.placement ?? 'local',
      mounts: () => [{name: 'app', path: here}],
      worktreeOf: () => undefined,
    },
    cloud: {sandbox: () => box},
    env: {
      cloudOnly: where.cloudOnly,
      desktop: where.cloudOnly
        ? undefined
        : {
            trashItem: async (p: string) => {
              trashed.push(p);
            },
          },
    },
    bots: {ofWorkspace: () => (where.bot ? {} : undefined)},
    fileWatch: {},
    previewStage: {page: () => 'preview-url'},
    fileIndex: new WorkspaceFileIndex(),
  } as unknown as Pick<
    AppContext,
    | 'store'
    | 'cloud'
    | 'env'
    | 'fileWatch'
    | 'previewStage'
    | 'bots'
    | 'fileIndex'
  >);

  // Handlers may answer synchronously; these always do it as a promise, for assert.rejects.
  const handlers = {
    createEntry: async (path: string, kind: 'file' | 'folder') =>
      all.createEntry(path, kind, scope),
    renamePath: async (path: string, name: string) =>
      all.renamePath(path, name, scope),
    duplicatePath: async (path: string) => all.duplicatePath(path, scope),
    deletePath: async (path: string) => all.deletePath(path, scope),
    listDir: all.listDir,
    searchFiles: all.searchFiles,
    saveFile: all.saveFile,
  };

  return {
    handlers,
    /** The folder on the machine, and the machine's folder for all its workspaces. */
    app: join(boxes.workdir, 'app'),
    workdir: boxes.workdir,
    here,
    outside,
    trashed,
  };
}

test('the file tree creates, renames, moves, duplicates and deletes on a cloud machine, as it does on this computer', async t => {
  const {handlers, app, here} = await setup(t);

  await handlers.createEntry('app/new.txt', 'file');
  assert.equal(readFileSync(join(app, 'new.txt'), 'utf8'), '');
  await handlers.createEntry('app/sub', 'folder');
  assert.ok(lstatSync(join(app, 'sub')).isDirectory());
  // The folders in between are made, as they are on this computer.
  await handlers.createEntry('app/.config/deep/state.json', 'file');
  assert.ok(existsSync(join(app, '.config', 'deep', 'state.json')));

  for (const kind of ['file', 'folder'] as const) {
    await assert.rejects(
      handlers.createEntry('app/new.txt', kind),
      /^Error: app\/new\.txt already exists\.$/,
    );

    await assert.rejects(
      handlers.createEntry('app/sub', kind),
      /^Error: app\/sub already exists\.$/,
    );
  }

  writeFileSync(join(app, 'new.txt'), 'kept');
  await handlers.renamePath('app/new.txt', 'renamed.txt');
  assert.deepEqual(readdirSync(app).sort(), ['.config', 'renamed.txt', 'sub']);

  await assert.rejects(
    handlers.renamePath('app/renamed.txt', 'evil\\txt'),
    /^Error: A name can't contain a backslash\.$/,
  );

  await handlers.createEntry('app/b.txt', 'file');
  await assert.rejects(
    handlers.renamePath('app/renamed.txt', 'b.txt'),
    /^Error: b\.txt already exists\.$/,
  );

  await assert.rejects(
    handlers.renamePath('app/gone.txt', 'x.txt'),
    /^Error: app\/gone\.txt isn't in this project\.$/,
  );

  // A destination with a slash moves it there.
  await handlers.renamePath('app/renamed.txt', 'app/sub/renamed.txt');
  assert.equal(readFileSync(join(app, 'sub', 'renamed.txt'), 'utf8'), 'kept');
  await handlers.createEntry('app/sub/b.txt', 'file');
  await assert.rejects(
    handlers.renamePath('app/b.txt', 'app/sub/b.txt'),
    /^Error: app\/sub\/b\.txt already exists\.$/,
  );

  await assert.rejects(
    handlers.renamePath('app/b.txt', 'app/nowhere/b.txt'),
    /^Error: app\/nowhere\/b\.txt isn't in this project\.$/,
  );

  await handlers.createEntry('app/sub/child', 'folder');
  for (const into of ['app/sub', 'app/sub/moved', 'app/sub/child/moved'])
    await assert.rejects(
      handlers.renamePath('app/sub', into),
      /^Error: Can't move a folder into itself\.$/,
    );

  assert.equal(
    await handlers.duplicatePath('app/sub/renamed.txt'),
    'app/sub/renamed copy.txt',
  );

  assert.equal(
    await handlers.duplicatePath('app/sub/renamed.txt'),
    'app/sub/renamed copy 2.txt',
  );

  assert.equal(
    readFileSync(join(app, 'sub', 'renamed copy 2.txt'), 'utf8'),
    'kept',
  );

  assert.equal(await handlers.duplicatePath('app/sub'), 'app/sub copy');
  assert.deepEqual(readdirSync(join(app, 'sub copy')).sort(), [
    'b.txt',
    'child',
    'renamed copy 2.txt',
    'renamed copy.txt',
    'renamed.txt',
  ]);

  await assert.rejects(
    handlers.duplicatePath('app/gone.txt'),
    /^Error: app\/gone\.txt isn't in this project\.$/,
  );

  await handlers.deletePath('app/sub');
  await handlers.deletePath('app/b.txt');
  assert.deepEqual(readdirSync(app).sort(), ['.config', 'sub copy']);
  await assert.rejects(
    handlers.deletePath('app/b.txt'),
    /^Error: app\/b\.txt isn't in this project\.$/,
  );

  // What the tree shows next is what's there now.
  assert.deepEqual(
    (await handlers.listDir('app')).map(e => e.name),
    ['.config', 'sub copy'],
  );

  // None of it happened in this computer's folder of the same name.
  assert.deepEqual(readdirSync(here), []);
});

test('names with quotes, spaces, line breaks and leading dashes are changed on the machine as they are', async t => {
  const {handlers, app, workdir} = await setup(t);
  const names = [
    `it's "quoted" $(touch pwned) \`touch pwned\`.txt`,
    '-rf',
    'two\nlines.md',
    '; touch pwned; naïve 文件.txt',
  ];

  for (const name of names) {
    await handlers.createEntry(`app/${name}`, 'file');
    await handlers.renamePath(`app/${name}`, `${name}.bak`);
    const copy = await handlers.duplicatePath(`app/${name}.bak`);
    assert.ok(existsSync(join(workdir, copy)), JSON.stringify(copy));
    assert.equal(readdirSync(app).length, 2, JSON.stringify(name));
    await handlers.deletePath(copy);
    assert.deepEqual(readdirSync(app), [`${name}.bak`]);
    await handlers.deletePath(`app/${name}.bak`);
  }

  assert.deepEqual(readdirSync(app), []);
  assert.deepEqual(readdirSync(workdir), ['app']);
});

test('a client cannot reach outside the workspace on the machine: not by a link, by dots, by a full path, nor into another workspace', async t => {
  const {handlers, app, workdir, outside} = await setup(t);
  // Another workspace's folder on the same machine.
  const other = join(workdir, 'other');

  for (const dir of [outside, other]) {
    mkdirSync(dir, {recursive: true});
    writeFileSync(join(dir, 'keep.txt'), 'keep');
  }

  await handlers.createEntry('app/a.txt', 'file');
  symlinkSync(outside, join(app, 'link'));
  symlinkSync('../other', join(app, 'next'));
  const refused = /isn't in this project/;

  for (const [path, dir] of [
    ['app/link', outside],
    ['app/next', other],
    ['app/../other', other],
    ['app/./../other', other],
    ['../other', other],
    ['other', other],
    [other, other],
    [outside, outside],
  ] as const) {
    await assert.rejects(
      handlers.createEntry(`${path}/new.txt`, 'file'),
      refused,
    );

    await assert.rejects(
      handlers.createEntry(`${path}/new/deep`, 'folder'),
      refused,
    );

    await assert.rejects(
      handlers.renamePath('app/a.txt', `${path}/a.txt`),
      refused,
    );

    await assert.rejects(
      handlers.renamePath(`${path}/keep.txt`, 'moved.txt'),
      refused,
    );

    await assert.rejects(
      handlers.renamePath(`${path}/keep.txt`, 'app/moved.txt'),
      refused,
    );

    await assert.rejects(handlers.duplicatePath(`${path}/keep.txt`), refused);
    await assert.rejects(handlers.deletePath(`${path}/keep.txt`), refused);
    assert.deepEqual(readdirSync(dir), ['keep.txt'], path);
  }

  // A plain name can't climb either.
  await assert.rejects(handlers.renamePath('app/a.txt', '..'), refused);
  await assert.rejects(
    handlers.renamePath('app/link/keep.txt', '../stolen.txt'),
    refused,
  );

  // The workspace's folder itself isn't an entry of the tree: the machine's other folders stay as they are.
  for (const root of ['app', 'app/', 'app/.', 'app/link/..']) {
    await assert.rejects(handlers.deletePath(root), refused);
    await assert.rejects(handlers.duplicatePath(root), refused);
    await assert.rejects(handlers.renamePath(root, 'taken'), refused);
  }

  assert.deepEqual(readdirSync(workdir).sort(), ['app', 'other']);

  // A link whose target is gone isn't written through.
  symlinkSync(join(outside, 'planted.txt'), join(app, 'dangling'));
  await assert.rejects(
    handlers.createEntry('app/dangling', 'file'),
    /already exists/,
  );

  assert.deepEqual(readdirSync(outside), ['keep.txt']);

  // The links themselves are the workspace's: they can still be removed, and only they are.
  for (const link of ['link', 'next', 'dangling'])
    await handlers.deletePath(`app/${link}`);
  assert.deepEqual(readdirSync(app), ['a.txt']);
  assert.equal(readFileSync(join(outside, 'keep.txt'), 'utf8'), 'keep');
  assert.equal(readFileSync(join(other, 'keep.txt'), 'utf8'), 'keep');
});

test('a new file saved on a cloud machine does not replace what was given its name meanwhile', async t => {
  // What comes between looking whether the name is free and writing the file.
  let meanwhile = () => {};
  let answersLost = 0;
  let lostWith = {code: 'ECONNRESET'};
  const written: string[] = [];
  const {handlers, app} = await setup(t, {cloudOnly: true}, p => ({
    ...p,
    async writeFile(id, abs, data) {
      meanwhile();
      written.push(abs);

      return p.writeFile(id, abs, data);
    },
    async exec(id, command, opts) {
      const res = await p.exec(id, command, opts);
      if (answersLost-- > 0)
        throw Object.assign(new Error('The answer was lost.'), lostWith);

      return res;
    },
  }));

  const text = `it's "new" $(touch pwned) 文件\n\nno last line break`;
  const name = `it's "new".md`;
  assert.deepEqual(await handlers.saveFile(`app/deep/${name}`, text, null), {
    saved: true,
  });

  assert.equal(readFileSync(join(app, 'deep', name), 'utf8'), text);

  // Moved there from the file tree, say from another device.
  writeFileSync(join(app, 'a.txt'), 'the only copy');
  meanwhile = () => renameSync(join(app, 'a.txt'), join(app, 'new.txt'));
  assert.deepEqual(await handlers.saveFile('app/new.txt', text, null), {
    saved: false,
    text: 'the only copy',
  });

  assert.equal(readFileSync(join(app, 'new.txt'), 'utf8'), 'the only copy');

  // The command is sent again when its answer is lost, and then finds the file it made itself.
  meanwhile = () => {};
  answersLost = 1;
  assert.deepEqual(await handlers.saveFile('app/lost.txt', text, null), {
    saved: true,
  });

  assert.equal(readFileSync(join(app, 'lost.txt'), 'utf8'), text);
  assert.deepEqual(readdirSync(app).sort(), ['deep', 'lost.txt', 'new.txt']);

  // Nor is it sent again after every failure; the text isn't left elsewhere on the machine then either.
  answersLost = 1;
  lostWith = {code: 'OTHER'};
  await assert.rejects(
    async () => handlers.saveFile('app/failed.txt', text, null),
    /The answer was lost/,
  );

  assert.equal(written.length, 4);
  assert.deepEqual(written.filter(existsSync), []);
});

test('file search finds what was just made, renamed or deleted on a cloud machine', async t => {
  const {handlers} = await setup(t);

  await handlers.createEntry('app/first.txt', 'file');
  assert.deepEqual(await handlers.searchFiles('', 'first'), ['app/first.txt']);

  await handlers.createEntry('app/second.txt', 'file');
  assert.deepEqual(await handlers.searchFiles('', 'second'), [
    'app/second.txt',
  ]);

  await handlers.renamePath('app/second.txt', 'third.txt');
  assert.deepEqual(await handlers.searchFiles('', 'second'), []);
  assert.deepEqual(await handlers.searchFiles('', 'third'), ['app/third.txt']);

  const copy = await handlers.duplicatePath('app/third.txt');
  assert.deepEqual(await handlers.searchFiles('', 'copy'), [copy]);

  await handlers.deletePath('app/first.txt');
  assert.deepEqual(await handlers.searchFiles('', 'first'), []);
});

test('file search is not left stale by a change that failed part way', async t => {
  // The copy is made, but the machine's answer is that the time for it ran out.
  const {handlers} = await setup(t, {cloudOnly: true}, p => ({
    ...p,
    async exec(id, command, opts) {
      const res = await p.exec(id, command, opts);

      return opts?.env?.TREE_OP === 'duplicate'
        ? {...res, timedOut: true}
        : res;
    },
  }));

  await handlers.createEntry('app/a.txt', 'file');
  assert.deepEqual(await handlers.searchFiles('', 'a'), ['app/a.txt']);
  await assert.rejects(
    handlers.duplicatePath('app/a.txt'),
    /took too long\. The change may be done, part done or still going on/,
  );
  assert.deepEqual(await handlers.searchFiles('', 'copy'), ['app/a copy.txt']);
});

test('in the desktop app a cloud thread changes its machine and a local one this computer, which alone has a trash', async t => {
  const cloud = await setup(t, {placement: 'cloud'});

  await cloud.handlers.createEntry('app/a.txt', 'file');
  assert.equal(
    await cloud.handlers.duplicatePath('app/a.txt'),
    'app/a copy.txt',
  );

  await cloud.handlers.renamePath('app/a copy.txt', 'b.txt');
  await cloud.handlers.deletePath('app/a.txt');
  assert.deepEqual(readdirSync(cloud.app), ['b.txt']);
  assert.deepEqual(readdirSync(cloud.here), []);
  // Nothing of the machine's can go to this computer's trash: there a delete is for good.
  assert.deepEqual(cloud.trashed, []);

  const local = await setup(t, {placement: 'local'});

  await local.handlers.createEntry('app/a.txt', 'file');
  assert.equal(
    await local.handlers.duplicatePath('app/a.txt'),
    'app/a copy.txt',
  );

  await local.handlers.renamePath('app/a copy.txt', 'b.txt');
  await local.handlers.deletePath('app/a.txt');
  assert.deepEqual(local.trashed, [join(local.here, 'a.txt')]);
  assert.deepEqual(readdirSync(local.here).sort(), ['a.txt', 'b.txt']);
  assert.deepEqual(readdirSync(local.app), []);
});

test("a bot's folder is changed where the tree lists it from: the host's own disk, on a cloud-only server too", async t => {
  const {handlers, app, here} = await setup(t, {cloudOnly: true, bot: true});

  await handlers.createEntry('app/notes.md', 'file');
  await handlers.renamePath('app/notes.md', 'plan.md');
  assert.equal(await handlers.duplicatePath('app/plan.md'), 'app/plan copy.md');
  await handlers.deletePath('app/plan.md');
  assert.deepEqual(readdirSync(here), ['plan copy.md']);
  assert.deepEqual(readdirSync(app), []);
  assert.deepEqual(
    (await handlers.listDir('app')).map(e => e.name),
    ['plan copy.md'],
  );
});
