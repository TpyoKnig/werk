import assert from 'node:assert/strict';
import {execFileSync} from 'node:child_process';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  writeFileSync,
} from 'node:fs';
import {tmpdir} from 'node:os';
import path from 'node:path';
import {test} from 'node:test';

import type {CoreEvent} from '@n8n-werk/protocol';
import {zipSync} from 'fflate';

import type {ExportDeps} from '../src/thread-bundle/export.ts';
import {testEnv} from './host-env.ts';

const enc = new TextEncoder();
let seq = 0;
const ev = (e: object) => ({sessionId: 'x', seq: seq++, ...e}) as CoreEvent;

/** Sam's app: a project in his home folder, a two-turn thread that read a file and leaked a key. */
async function samsThread() {
  const {WorkspaceStore} = await import('../src/stores/workspace-store.ts');
  const {SettingsStore} = await import('../src/stores/settings-store.ts');
  const home = mkdtempSync(path.join(tmpdir(), 'loop-sam-'));
  const repo = path.join(home, 'code', 'shop');
  mkdirSync(repo, {recursive: true});
  const store = await WorkspaceStore.open(null, path.join(home, 'data'));
  const settings = await SettingsStore.open(testEnv(path.join(home, 'data')));
  const project = store.createProject({
    name: 'shop',
    sources: [{kind: 'folder', path: repo}],
  });

  const thread = store.createThread(project.id, 'tests fail');
  const file = `${repo}/src/pay.ts`;
  const key = 'sk-ant-api03-' + 'a'.repeat(90);
  await store.saveThread(thread.id, {
    history: [
      {role: 'user', content: `why does ${file} fail? mail sam@example.com`},
      {role: 'assistant', content: `ANTHROPIC_API_KEY=${key} is set`},
      {role: 'user', content: 'and now?'},
      {role: 'assistant', content: 'fixed'},
    ],
    events: [
      ev({type: 'turn.started', text: `why does ${file} fail?`, at: 1}),
      ev({
        type: 'turn.finished',
        status: 'completed',
        usage: {inputTokens: 1, outputTokens: 1},
      }),
      ev({type: 'turn.started', text: 'and now?', at: 2}),
      ev({
        type: 'turn.finished',
        status: 'completed',
        usage: {inputTokens: 1, outputTokens: 1},
      }),
    ],
  });

  mkdirSync(store.attachmentsDir(thread.id), {recursive: true});
  writeFileSync(
    path.join(store.attachmentsDir(thread.id), 'shot.png'),
    Buffer.from([0x89, 0, 1, 2]),
  );

  return {home, repo, store, settings, thread, key};
}

async function exportIt(
  sam: Awaited<ReturnType<typeof samsThread>>,
  repo: ExportDeps['repo'] = async () => ({branch: 'main', commit: 'abc1234'}),
) {
  const {buildThreadExport, finishExport} =
    await import('../src/thread-bundle/export.ts');

  const prepared = await buildThreadExport(
    {
      store: sam.store,
      settings: sam.settings,
      catalog: {} as never,
      mcp: {servers: []} as never,
      memory: {get: async () => undefined} as never,
      homeDir: sam.home,
      dataDir: path.join(sam.home, 'data'),
      app: {version: '0.1.5', os: 'darwin', arch: 'arm64'},
      context: async () => ({system: `cwd ${sam.repo}`}) as never,
      repo,
    },
    sam.thread.id,
  );

  return {
    bytes: await finishExport(prepared, ' tests fail after the fix\n'),
    summary: prepared.summary,
  };
}

/** My app, with one model enabled, and a project of my own. */
async function myApp() {
  const {WorkspaceStore} = await import('../src/stores/workspace-store.ts');
  const home = mkdtempSync(path.join(tmpdir(), 'loop-me-'));
  const repo = path.join(home, 'work', 'shop');
  mkdirSync(repo, {recursive: true});
  const store = await WorkspaceStore.open(null, path.join(home, 'data'));
  const project = store.createProject({
    name: 'shop',
    sources: [{kind: 'folder', path: repo}],
  });

  const settings = {
    model: () => undefined,
    modelFor: () => ({id: 'mine', name: 'My model'}),
  } as never;

  return {home, repo, store, project, settings};
}

test('an export hides folders, redacts secrets, keeps binaries and flags personal data', async () => {
  const sam = await samsThread();
  const {bytes, summary} = await exportIt(sam);
  const {readThreadBundle} = await import('../src/thread-bundle/import.ts');
  const bundle = readThreadBundle(bytes);

  const thread = new TextDecoder().decode(bundle.files.get('thread.json'));
  assert.ok(!thread.includes(sam.home), 'no home folder');
  assert.ok(thread.includes('$project/src/pay.ts'));
  assert.ok(!thread.includes(sam.key), 'no key');
  assert.ok(thread.includes('ANTHROPIC_API_KEY='));
  assert.equal(summary.secretsRedacted >= 1, true);
  assert.ok(summary.personal.some(p => p.kind === 'email address'));
  assert.deepEqual(
    [...bundle.files.get('attachments/shot.png')!],
    [0x89, 0, 1, 2],
  );

  assert.equal(bundle.manifest.turns, 2);
  assert.equal(bundle.manifest.note, 'tests fail after the fix');
  assert.deepEqual(bundle.manifest.repos, [
    {folder: '$project', branch: 'main', commit: 'abc1234'},
  ]);

  const context = new TextDecoder().decode(
    bundle.files.get('context/thread-context.json'),
  );

  assert.equal(JSON.parse(context).system, 'cwd $project');
});

test("an export records its repository's remote, so an import can find the same repository", async () => {
  const sam = await samsThread();
  const {bytes} = await exportIt(sam, async () => ({
    branch: 'main',
    commit: 'abc1234',
    remote: 'github.com/acme/shop',
  }));

  const {readThreadBundle, importPreview} =
    await import('../src/thread-bundle/import.ts');

  const bundle = readThreadBundle(bytes);
  const repos = [
    {
      folder: '$project',
      branch: 'main',
      commit: 'abc1234',
      remote: 'github.com/acme/shop',
    },
  ];

  assert.deepEqual(bundle.manifest.repos, repos);
  assert.deepEqual(
    importPreview((await myApp()).settings, bundle, 't').repos,
    repos,
  );
});

test("an export records only its first folder's remote, the repository their $project was", async () => {
  const sam = await samsThread();
  const api = path.join(sam.home, 'code', 'api');
  mkdirSync(api, {recursive: true});
  sam.store.updateProject(sam.thread.projectId, {
    name: 'shop',
    sources: [
      {kind: 'folder', path: sam.repo},
      {kind: 'folder', path: api},
    ],
  });

  const {bytes} = await exportIt(sam, async dir => ({
    branch: 'main',
    commit: 'abc1234',
    remote: `github.com/acme/${path.basename(dir)}`,
  }));

  const {readThreadBundle} = await import('../src/thread-bundle/import.ts');

  assert.deepEqual(readThreadBundle(bytes).manifest.repos, [
    {
      folder: '$project',
      branch: 'main',
      commit: 'abc1234',
      remote: 'github.com/acme/shop',
    },
    {folder: '$project2', branch: 'main', commit: 'abc1234'},
  ]);
});

test('the review before saving shows the remote the file records, and none when it records none', async () => {
  const sam = await samsThread();
  const {bytes, summary} = await exportIt(sam, async () => ({
    branch: 'main',
    commit: 'abc1234',
    remote: 'github.com/acme/shop',
  }));

  const {readThreadBundle} = await import('../src/thread-bundle/import.ts');

  assert.equal(summary.remote, 'github.com/acme/shop');
  assert.equal(
    readThreadBundle(bytes).manifest.repos[0]?.remote,
    summary.remote,
  );

  assert.equal((await exportIt(sam)).summary.remote, undefined);
});

test("an export reads the remote from the folder's origin, and only a server's, without credentials", async () => {
  const {repoState} = await import('../src/handlers/bundle-handlers.ts');
  const {readThreadBundle} = await import('../src/thread-bundle/import.ts');
  const sam = await samsThread();
  const git = (...args: string[]) =>
    execFileSync('git', args, {cwd: sam.repo, stdio: 'ignore'});

  git('init', '-q', '-b', 'main');
  git(
    '-c',
    'user.email=a@b',
    '-c',
    'user.name=a',
    'commit',
    '-q',
    '--allow-empty',
    '-m',
    'init',
  );

  for (const [origin, remote] of [
    ['https://user:tok3n@github.com/acme/api.git', 'github.com/acme/api'],
    ['git@github.com:acme/api.git', 'github.com/acme/api'],
    [sam.home, undefined],
    ['file:///srv/api', undefined],
    ['gcrypt::https://bob:tok3n@github.com/acme/api', undefined],
    ['hg::https://alice:tok3n@hg.example.com/api', undefined],
    ['gcrypt::/home/alice/private.git', undefined],
    ['codecommit::us-east-1://api', undefined],
  ] as const) {
    try {
      git('remote', 'remove', 'origin');
    } catch {
      // The first round has no origin yet.
    }

    git('remote', 'add', 'origin', origin);
    const {bytes} = await exportIt(sam, repoState);
    const [repo] = readThreadBundle(bytes).manifest.repos;

    assert.equal(repo?.folder, '$project', origin);
    assert.equal(repo?.branch, 'main', origin);
    assert.equal(repo?.remote, remote, origin);
    assert.equal('remote' in repo!, remote !== undefined, origin);
    assert.ok(!JSON.stringify(repo).includes('tok3n'), origin);
  }
});

test('an import is a new thread of mine, on my folders, with their turns kept out of my usage', async () => {
  const sam = await samsThread();
  const {bytes} = await exportIt(sam);
  const me = await myApp();
  const {readThreadBundle, importThreadBundle} =
    await import('../src/thread-bundle/import.ts');

  const meta = await importThreadBundle(
    {store: me.store, settings: me.settings, homeDir: me.home},
    readThreadBundle(bytes),
    me.project.id,
  );

  assert.notEqual(meta.id, sam.thread.id);
  assert.equal(meta.modelId, 'mine');
  assert.equal(meta.inheritedTurns, 2);
  assert.equal(meta.imported?.turns, 2);
  assert.equal(meta.imported?.source, undefined);
  assert.equal(meta.imported?.note, 'tests fail after the fix');
  assert.equal(meta.placement, 'local');
  assert.equal(meta.worktreeId, null);

  const data = await me.store.loadThread(meta.id);
  assert.ok(data.events.every(e => e.sessionId === meta.id));
  const first = data.events.find(e => e.type === 'turn.started');
  assert.equal(
    first?.type === 'turn.started' && first.text,
    `why does ${me.repo}/src/pay.ts fail?`,
  );

  assert.ok(
    existsSync(path.join(me.store.attachmentsDir(meta.id), 'shot.png')),
  );

  assert.ok(
    existsSync(
      path.join(
        me.store.importedDir(meta.id),
        'context',
        'thread-context.json',
      ),
    ),
  );
});

test('a desktop link uses the bundle preview; only confirming imports a new local thread', async () => {
  const {bundleHandlers} = await import('../src/handlers/bundle-handlers.ts');
  const {bytes} = await exportIt(await samsThread());
  const me = await myApp();
  const activated: string[] = [];
  let pending: Uint8Array | null = null;
  const handlers = bundleHandlers({
    store: me.store,
    settings: me.settings,
    env: {
      homeDir: me.home,
      desktop: {takeDevHubImport: async () => pending},
    },
    activate: (project: string, id: string) => {
      assert.equal(project, me.project.id);
      activated.push(id);
    },
  } as never);

  assert.equal(await handlers.openThreadImport('devhub'), null);
  pending = zipSync({'artifact.loopthread': bytes});
  await assert.rejects(
    async () => handlers.openThreadImport('devhub'),
    /no manifest/,
  );

  pending = bytes;
  const preview = await handlers.openThreadImport('devhub');
  assert.equal(preview?.title, 'tests fail');
  assert.deepEqual(preview.source, {kind: 'conveyor'});
  await handlers.discardThreadImport(preview.token);
  await assert.rejects(
    async () => handlers.importThread(preview.token, me.project.id),
    /expired/,
  );

  const again = await handlers.openThreadImport('devhub');
  assert.ok(again);
  assert.equal(me.store.threads.length, 0);
  assert.deepEqual(activated, []);
  await handlers.importThread(again.token, me.project.id);
  assert.equal(me.store.threads.length, 1);
  const thread = me.store.threads[0];
  assert.ok(thread);
  assert.deepEqual(activated, [thread.id]);
  assert.equal(thread.title, 'tests fail');
  assert.deepEqual(thread.imported?.source, {kind: 'conveyor'});
  assert.equal(thread.worktreeId, null);
  assert.equal(thread.inheritedTurns, 2);
});

test('a damaged, foreign or newer file is refused with a reason, and nothing is left behind', async () => {
  const {readThreadBundle, importThreadBundle} =
    await import('../src/thread-bundle/import.ts');

  assert.throws(() => readThreadBundle(enc.encode('not a zip')));
  assert.throws(
    () => readThreadBundle(zipSync({'a.txt': enc.encode('hi')})),
    /no manifest/,
  );

  assert.throws(
    () =>
      readThreadBundle(
        zipSync({
          'manifest.json': enc.encode(
            JSON.stringify({formatVersion: 99, app: {version: '9.0.0'}}),
          ),
        }),
      ),
    /newer version \(9\.0\.0\)/,
  );

  // A file that would land outside the thread's folders.
  assert.throws(() =>
    readThreadBundle(zipSync({'../../evil.sh': enc.encode('x')})),
  );

  const sam = await samsThread();
  const {bytes} = await exportIt(sam);
  const bundle = readThreadBundle(bytes);
  bundle.files.set('thread.json', enc.encode('{"oops":1}'));
  const me = await myApp();
  const before = me.store.threads.length;
  await assert.rejects(
    () =>
      importThreadBundle(
        {store: me.store, settings: me.settings, homeDir: me.home},
        bundle,
        me.project.id,
      ),
    /damaged/,
  );

  assert.equal(me.store.threads.length, before);
});

test('a long thread exports what one JSON.stringify of the cleaned thread gives, letting other work run meanwhile', async () => {
  const sam = await samsThread();
  const {buildThreadExport, finishExport} =
    await import('../src/thread-bundle/export.ts');

  const {Scrubber} = await import('../src/thread-bundle/scrub.ts');
  const {readThreadBundle} = await import('../src/thread-bundle/import.ts');

  // Enough repeated text, with paths, keys and email addresses, for the export to take more than one slice.
  const history = Array.from({length: 3000}, (_, i) => ({
    role: i % 2 ? 'assistant' : 'user',
    content: [
      {type: 'text', text: `step ${i} in ${sam.repo}/src/pay.ts`},
      {
        type: 'text',
        text: `ANTHROPIC_API_KEY=${sam.key} mail sam@example.com\n${'log line\n'.repeat(50)}`,
      },
    ],
  }));

  await sam.store.saveThread(sam.thread.id, {
    history: history as never,
    events: [ev({type: 'turn.started', text: 'go', at: 1})],
  });

  const context = {system: `cwd ${sam.repo}`, messages: history, usage: []};
  let ticks = 0;
  const timer = setInterval(() => ticks++, 0);

  const prepared = await buildThreadExport(
    {
      store: sam.store,
      settings: sam.settings,
      catalog: {} as never,
      mcp: {servers: []} as never,
      memory: {get: async () => undefined} as never,
      homeDir: sam.home,
      dataDir: path.join(sam.home, 'data'),
      app: {version: '0.1.5', os: 'darwin', arch: 'arm64'},
      context: async () => context as never,
      repo: async () => ({branch: 'main', commit: 'abc1234'}),
    },
    sam.thread.id,
  );

  clearInterval(timer);
  assert.ok(ticks > 0, 'timers ran while it exported');

  // What it wrote before it was split into slices: each file cleaned and stringified whole, in the same order.
  const reference = new Scrubber(
    {
      home: sam.home,
      projects: [sam.repo],
      thread: sam.store.attachmentsDir(sam.thread.id),
    },
    [],
  );

  const whole = (value: unknown, where: string) =>
    JSON.stringify(reference.json(value, where), null, 1);

  const bundle = readThreadBundle(await finishExport(prepared, undefined));
  const text = (name: string) =>
    new TextDecoder().decode(bundle.files.get(name));

  assert.equal(
    text('thread.json'),
    whole((await sam.store.threadSources(sam.thread.id)).saved, 'thread.json'),
  );

  // The Context page's messages are the saved conversation, so they're pointed to rather than written again.
  const {messages: _, ...page} = context;
  assert.equal(
    text('context/thread-context.json'),
    whole(
      {...page, messagesIn: 'thread.json history'},
      'context/thread-context.json',
    ),
  );

  // Repeated text is cleaned once, but still counted every time it appears: once per message.
  assert.equal(prepared.summary.secretsRedacted, reference.secrets);
  assert.equal(prepared.summary.secretsRedacted, 3000);
  assert.equal(prepared.summary.personal.length, reference.personal.length);
  assert.ok(!text('thread.json').includes(sam.key));

  // The size shown is the zip's, worked out without building it.
  const {writeZipAsync} = await import('../src/thread-bundle/zip.ts');
  assert.equal(
    prepared.summary.bytes,
    (await writeZipAsync(prepared.files)).byteLength,
  );
});

test("a zip's size is worked out exactly, whatever its names and contents", async () => {
  const {writeZipAsync, zipSize} = await import('../src/thread-bundle/zip.ts');
  const files = new Map([
    ['thread.json', enc.encode('{"a":1}'.repeat(5000))],
    ['attachments/schéma größe.png', new Uint8Array([0x89, 1, 2, 3])],
    ['empty.txt', new Uint8Array()],
  ]);

  assert.equal(await zipSize(files), (await writeZipAsync(files)).byteLength);
});

test("the Context page keeps its messages when they aren't the saved conversation", async () => {
  const sam = await samsThread();
  const {buildThreadExport} = await import('../src/thread-bundle/export.ts');
  const ahead = [{role: 'user', content: 'not saved yet'}];

  const prepared = await buildThreadExport(
    {
      store: sam.store,
      settings: sam.settings,
      catalog: {} as never,
      mcp: {servers: []} as never,
      memory: {get: async () => undefined} as never,
      homeDir: sam.home,
      dataDir: path.join(sam.home, 'data'),
      app: {version: '0.1.5', os: 'darwin', arch: 'arm64'},
      context: async () => ({system: 'x', messages: ahead, usage: []}) as never,
      repo: async () => null,
    },
    sam.thread.id,
  );

  const page = JSON.parse(
    new TextDecoder().decode(prepared.files.get('context/thread-context.json')),
  );

  assert.deepEqual(page.messages, ahead);
  assert.equal(page.messagesIn, undefined);
});

test('the sliced JSON writer gives the same bytes as JSON.stringify, at every depth', async () => {
  const {Pace, prettyJsonBytes} = await import('../src/thread-bundle/pace.ts');
  const values: unknown[] = [
    {},
    [],
    'text',
    42,
    null,
    {
      a: [1, 'two\nlines', {b: []}, {}, [[]], undefined, () => 1],
      skipped: undefined,
      fn: () => 1,
      when: new Date(0),
      unicode: 'émoji 🎉 \u2028 "quoted" \\',
      ['__proto__']: {x: 1},
      nested: {deep: {deeper: {deepest: [{k: 'v'}, [1, [2, [3]]]]}}},
      n: [NaN, Infinity, -0, 1.5e300],
    },
    [undefined, {only: undefined}, {first: undefined, second: 2}],
  ];

  for (const value of values)
    for (const depth of [0, 1, 2, 3, 4, 8]) {
      const bytes = await prettyJsonBytes(value, new Pace(), depth);
      assert.equal(
        new TextDecoder().decode(bytes),
        JSON.stringify(value, null, 1) ?? '',
        `depth ${depth}: ${JSON.stringify(value)}`,
      );
    }
});

test('the paced string mapper gives what mapStrings gives, mapping strings in the same order', async () => {
  const {mapStrings, mapStringsPaced} =
    await import('../src/thread-bundle/scrub.ts');

  const {Pace} = await import('../src/thread-bundle/pace.ts');
  const value = {
    a: ['x', {b: 'y', c: [1, null, 'z']}, []],
    d: {},
    e: 'w',
    f: true,
    ['__proto__']: {g: 'v'},
  };

  const recorder = (seen: string[]) => (s: string) => {
    seen.push(s);

    return s.toUpperCase();
  };

  const syncSeen: string[] = [];
  const pacedSeen: string[] = [];
  const sync = mapStrings(value, recorder(syncSeen));
  const paced = await mapStringsPaced(value, recorder(pacedSeen), new Pace());

  assert.deepEqual(paced, sync);
  assert.deepEqual(pacedSeen, syncSeen);
  // Same keys in the same order, `__proto__` included as a key of its own.
  assert.equal(JSON.stringify(paced), JSON.stringify(sync));
});

test('re-exporting an import keeps where it came from first', async () => {
  const sam = await samsThread();
  const {bytes} = await exportIt(sam);
  const me = await myApp();
  const {readThreadBundle, importThreadBundle} =
    await import('../src/thread-bundle/import.ts');

  const {SettingsStore} = await import('../src/stores/settings-store.ts');
  const meta = await importThreadBundle(
    {store: me.store, settings: me.settings, homeDir: me.home},
    readThreadBundle(bytes),
    me.project.id,
  );

  const again = await exportIt({
    ...sam,
    home: me.home,
    repo: me.repo,
    store: me.store,
    settings: await SettingsStore.open(testEnv(path.join(me.home, 'data'))),
    thread: meta,
  });

  const manifest = readThreadBundle(again.bytes).manifest;
  assert.equal(manifest.importedFrom?.threadId, sam.thread.id);
  assert.equal(manifest.importedFrom?.importedFrom, undefined);
  void readFileSync;
});

test('restorePaths leaves identifiers like $projectName and $threadId untouched while restoring path placeholders', async () => {
  const {restorePaths} = await import('../src/thread-bundle/scrub.ts');
  const input =
    'const $projectName = "app"; const $project_id = 1; const $threadId = 42; ' +
    'paths: $project/src, $project2/api, $thread/img.png, ~/notes.md';

  const restored = restorePaths(input, {
    home: '/Users/bob',
    projects: ['/Users/bob/work/shop', '/Users/bob/work/api'],
    thread: '/Users/bob/data/attachments/t1',
  });

  assert.equal(
    restored,
    'const $projectName = "app"; const $project_id = 1; const $threadId = 42; ' +
      'paths: /Users/bob/work/shop/src, /Users/bob/work/api/api, /Users/bob/data/attachments/t1/img.png, /Users/bob/notes.md',
  );
});

test('export scrubs secrets from attachment and page filenames, disambiguates collisions, and round-trips on import', async () => {
  const sam = await samsThread();
  const {threadPagesRoot} = await import('../src/canvas/preview-files');
  const keyA = 'AKIAIOSFODNN7EXAMPLE';
  const keyB = 'AKIAI44QH8DHBEXAMPLE';
  writeFileSync(
    path.join(sam.store.attachmentsDir(sam.thread.id), `${keyA}.txt`),
    'first\n',
  );

  writeFileSync(
    path.join(sam.store.attachmentsDir(sam.thread.id), `${keyB}.txt`),
    'second\n',
  );

  const pagesDir = threadPagesRoot(sam.repo, sam.thread.id);
  mkdirSync(pagesDir, {recursive: true});
  writeFileSync(path.join(pagesDir, `${keyA}.html`), '<p>page</p>');

  const {bytes} = await exportIt(sam);
  const {readThreadBundle, importThreadBundle} =
    await import('../src/thread-bundle/import.ts');

  const bundle = readThreadBundle(bytes);
  const names = [...bundle.files.keys()];

  assert.equal(
    names.some(n => n.includes(keyA) || n.includes(keyB)),
    false,
  );

  const {REDACTED_SECRET} =
    await import('@n8n-werk/protocol/host-api/thread-bundle');

  assert.ok(names.includes(`attachments/${REDACTED_SECRET}.txt`));
  assert.ok(names.includes(`attachments/${REDACTED_SECRET}-2.txt`));
  assert.ok(names.includes(`pages/${REDACTED_SECRET}.html`));

  const me = await myApp();
  const imported = await importThreadBundle(
    {store: me.store, settings: me.settings, homeDir: me.home},
    bundle,
    me.project.id,
  );

  assert.ok(
    existsSync(
      path.join(me.store.attachmentsDir(imported.id), `${REDACTED_SECRET}.txt`),
    ),
  );

  assert.ok(
    existsSync(
      path.join(
        me.store.attachmentsDir(imported.id),
        `${REDACTED_SECRET}-2.txt`,
      ),
    ),
  );

  assert.equal(
    readFileSync(
      path.join(
        threadPagesRoot(me.repo, imported.id),
        `${REDACTED_SECRET}.html`,
      ),
      'utf8',
    ),
    '<p>page</p>',
  );
});
