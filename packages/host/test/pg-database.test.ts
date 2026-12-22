import assert from 'node:assert/strict';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  utimesSync,
  writeFileSync,
} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {test} from 'node:test';

import type {SessionInfo} from '@n8n-werk/protocol/host-api/types';
import {LocalSandbox} from '@n8n-werk/sandbox';

import {copyStorage} from '../src/data/copy-storage.ts';
import {DataStore} from '../src/data/data-store.ts';
import {fileStorage} from '../src/data/file-storage.ts';
import {
  DATABASE_DIR,
  databaseInUse,
  dataState,
  openStorage,
} from '../src/data/pg/open-storage.ts';
import type {Storage} from '../src/data/storage.ts';
import {connectInMemory, createHost, type Host} from '../src/index.ts';
import {testEnv} from './host-env.ts';

/** A model that answers `reply`, so a turn ends on its own. */
function fakeRuntime(host: Host, work: string, reply: string): void {
  host.context.runtime = () =>
    ({
      model: {
        specificationVersion: 'v4',
        provider: 'fake',
        modelId: 'fake',
        supportedUrls: {},
        doGenerate: async () => {
          throw new Error('unused');
        },
        doStream: async () => ({
          stream: new ReadableStream({
            start(c) {
              c.enqueue({type: 'text-start', id: 't'});
              c.enqueue({type: 'text-delta', id: 't', delta: reply});
              c.enqueue({type: 'text-end', id: 't'});
              c.enqueue({
                type: 'finish',
                usage: {
                  inputTokens: {
                    total: 1,
                    noCache: 1,
                    cacheRead: 0,
                    cacheWrite: 0,
                  },
                  outputTokens: {total: 1, text: 1, reasoning: 0},
                },
                finishReason: {unified: 'stop', raw: 'stop'},
              });

              c.close();
            },
          }),
        }),
      },
      sandbox: new LocalSandbox({root: work, isolation: 'none'}),
      inputs: {image: true, pdf: false},
      label: 'fake',
    }) as never;
}

/** Runs one turn in a new thread of the first project (made when there's none) and gives the thread's id. */
async function turn(
  dataDir: string,
  storage: Storage,
  work: string,
  text: string,
  change?: (host: Host) => void,
): Promise<{threadId: string; host: Host}> {
  const host = await createHost({
    env: testEnv(dataDir),
    loadCatalog: false,
    storage,
  });

  fakeRuntime(host, work, `re: ${text}`);
  const client = connectInMemory(
    host.dispatcher(() => ({}) as never),
    host.events,
  );

  if (host.context.store.projects.length === 0)
    await client.invoke('createProject', {
      name: 'demo',
      sources: [{kind: 'folder', path: work}],
    });
  else await client.invoke('newThread', host.context.store.projects[0]!.id);

  const finished = new Promise<void>(resolve =>
    client.on('event', e => {
      if (e.type === 'turn.finished') resolve();
    }),
  );

  await client.invoke('sendMessage', {text, attachments: []});
  await finished;
  const threadId = host.context.store.activeThreadId!;

  change?.(host);
  client.close();
  await host.dispose(1000);

  return {threadId, host};
}

/** What a host on `storage` sees of a thread: the text of its user messages and replies. */
async function said(dataDir: string, storage: Storage, threadId: string) {
  const host = await createHost({
    env: testEnv(dataDir),
    loadCatalog: false,
    storage,
  });

  const client = connectInMemory(
    host.dispatcher(() => ({}) as never),
    host.events,
  );

  await client.invoke('openThread', threadId);
  const session = (await client.invoke('getSession')) as SessionInfo;
  const policy = host.context.settings.policy;
  client.close();
  await host.dispose(1000);

  return {
    policy,
    finished: session.events.filter(e => e.type === 'turn.finished').length,
    text: JSON.stringify(session.events),
  };
}

// Turning the flag on copies the files in and leaves them; turning it off copies everything back, newer work included.
test('the database flag copies files in, keeps them, and copies the newer data back out', async () => {
  const dataDir = realpathSync(mkdtempSync(join(tmpdir(), 'loop-pg-')));
  const work = join(dataDir, 'project');
  mkdirSync(work);

  const onFiles = await openStorage(dataDir, false);
  assert.equal(onFiles.backend, 'files');
  assert.equal(onFiles.copied, undefined, 'nothing to copy back');
  const before = await turn(dataDir, onFiles.storage, work, 'first on files');
  const workspaceFile = readFileSync(join(dataDir, 'workspace.json'), 'utf8');
  const threadFile = readFileSync(
    join(dataDir, 'threads', `${before.threadId}.json`),
    'utf8',
  );

  // On: everything comes across, and the files stay exactly as they were.
  const onDb = await openStorage(dataDir, true);
  assert.equal(onDb.backend, 'database');
  assert.equal(onDb.copied?.direction, 'files → database');
  assert.ok(onDb.copied.count.records > 0 && onDb.copied.count.threads === 1);
  assert.ok(databaseInUse(dataDir));
  const seen = await said(dataDir, onDb.storage, before.threadId);
  assert.equal(seen.finished, 1);
  assert.match(seen.text, /re: first on files/);

  // The host closed the database on dispose; open it again as the next launch would, with nothing to copy.
  const next = await openStorage(dataDir, true);
  assert.equal(next.copied, undefined, 'already in use: no copy');
  const during = await turn(
    dataDir,
    next.storage,
    work,
    'second on database',
    host => host.context.settings.update({policy: 'ask'}),
  );

  assert.equal(
    readFileSync(join(dataDir, 'workspace.json'), 'utf8'),
    workspaceFile,
    'files kept as they were',
  );

  assert.equal(
    readFileSync(join(dataDir, 'threads', `${before.threadId}.json`), 'utf8'),
    threadFile,
  );

  assert.ok(
    !existsSync(join(dataDir, 'threads', `${during.threadId}.json`)),
    'new work is only in the database',
  );

  // Main reads feature flags from settings.json before any host starts, so that one document is kept as a file too.
  assert.match(
    readFileSync(join(dataDir, 'settings.json'), 'utf8'),
    /"policy": ?"ask"/,
  );

  // Off: the newer data goes back into the files, and the database stays where it was.
  const back = await openStorage(dataDir, false);
  assert.equal(back.backend, 'files');
  assert.equal(back.copied?.direction, 'database → files');
  assert.ok(!databaseInUse(dataDir));
  assert.ok(
    existsSync(join(dataDir, DATABASE_DIR)),
    'the database is kept for next time',
  );

  const onFilesAgain = await said(dataDir, back.storage, during.threadId);
  assert.equal(onFilesAgain.policy, 'ask');
  assert.match(onFilesAgain.text, /re: second on database/);
  assert.match(
    (await said(dataDir, back.storage, before.threadId)).text,
    /re: first on files/,
  );
});

// Once the database is in use, touching or rewriting legacy flat files must never override or set aside the database.
test('database always wins once in use even if workspace.json is modified', async () => {
  const dataDir = realpathSync(mkdtempSync(join(tmpdir(), 'loop-pg-wins-')));
  const work = join(dataDir, 'project');
  mkdirSync(work);

  const first = await openStorage(dataDir, true);
  const inDb = await turn(dataDir, first.storage, work, 'in the database');
  assert.equal(dataState(dataDir), 'database');

  // Simulate legacy flat files being touched or written while the database is in use.
  await turn(dataDir, fileStorage(dataDir), work, 'stale file write');
  utimesSync(
    join(dataDir, 'workspace.json'),
    new Date('2026-12-15T00:00:00Z'),
    new Date('2026-12-15T00:00:00Z'),
  );

  assert.equal(dataState(dataDir), 'database');
  assert.ok(databaseInUse(dataDir));

  const reopened = await openStorage(dataDir, true);
  assert.equal(reopened.copied, undefined);
  assert.equal(existsSync(join(dataDir, DATABASE_DIR, 'pg-set-aside')), false);
  assert.match(
    (await said(dataDir, reopened.storage, inDb.threadId)).text,
    /re: in the database/,
  );
});

// The files are the data while the flag is off, so turning it on again starts from them, not the database's old copy.
test('turning the database on again starts from the files, not what the database had', async () => {
  const dataDir = realpathSync(mkdtempSync(join(tmpdir(), 'loop-pg-again-')));
  const work = join(dataDir, 'project');
  mkdirSync(work);

  const first = await openStorage(dataDir, true);
  const inDb = await turn(dataDir, first.storage, work, 'in the database');
  const off = await openStorage(dataDir, false);
  // Deleted while on files: the database still has it, but mustn't bring it back.
  const onFiles = await createHost({
    env: testEnv(dataDir),
    loadCatalog: false,
    storage: off.storage,
  });

  const client = connectInMemory(
    onFiles.dispatcher(() => ({}) as never),
    onFiles.events,
  );

  assert.ok(onFiles.context.store.threads.some(t => t.id === inDb.threadId));
  await client.invoke('deleteThread', inDb.threadId);
  client.close();
  await onFiles.dispose(1000);

  const on = await openStorage(dataDir, true);
  assert.equal(on.copied?.direction, 'files → database');
  const host = await createHost({
    env: testEnv(dataDir),
    loadCatalog: false,
    storage: on.storage,
  });

  const has = host.context.store.threads.some(t => t.id === inDb.threadId);
  await host.dispose(1000);
  assert.equal(has, false, 'the deleted thread stays deleted');
});

test('recovers a newer pg-set-aside with JSON in-use mark and is idempotent on subsequent launches', async () => {
  const dataDir = realpathSync(mkdtempSync(join(tmpdir(), 'loop-pg-recover-')));

  const work = join(dataDir, 'project');
  mkdirSync(work);

  // Older data on flat files, then migrated to PG and used for newer work.
  await turn(dataDir, fileStorage(dataDir), work, 'stale flat-file thread');
  const first = await openStorage(dataDir, true);
  const newer = await turn(dataDir, first.storage, work, 'real recent work');

  // Simulate 0.1.76 files-newer bug: real pg moved to pg-set-aside, old flat files re-imported, JSON in-use written.
  const dbDir = join(dataDir, DATABASE_DIR);
  renameSync(join(dbDir, 'pg'), join(dbDir, 'pg-set-aside'));
  rmSync(join(dbDir, 'in-use'));
  const reimported = await openStorage(dataDir, true);
  await reimported.storage.close();
  assert.equal(reimported.copied?.direction, 'files → database');
  writeFileSync(
    join(dbDir, 'in-use'),
    `${JSON.stringify({at: new Date().toISOString(), files: {mtimeMs: 123, size: 45}})}\n`,
  );

  // Launch 1 after update: automatically restores pg-set-aside and keeps pg-replaced.
  const recovered = await openStorage(dataDir, true);

  try {
    assert.equal(existsSync(join(dbDir, 'pg-set-aside')), false);
    assert.ok(existsSync(join(dbDir, 'pg-replaced')));
    assert.match(
      readFileSync(join(dbDir, 'pg-set-aside-checked'), 'utf8'),
      /^restored /,
    );

    assert.match(
      (await said(dataDir, recovered.storage, newer.threadId)).text,
      /re: real recent work/,
    );
  } finally {
    await recovered.storage.close().catch(() => {});
  }

  // Launch 2: fast path, pg-set-aside-checked stays intact and restored data persists.
  const second = await openStorage(dataDir, true);

  try {
    assert.equal(second.copied, undefined);
    assert.match(
      (await said(dataDir, second.storage, newer.threadId)).text,
      /re: real recent work/,
    );
  } finally {
    await second.storage.close().catch(() => {});
  }
});

test('recovers pg-set-aside when re-imported pg has zero threads', async () => {
  const dataDir = realpathSync(mkdtempSync(join(tmpdir(), 'loop-pg-empty-')));
  const work = join(dataDir, 'project');
  mkdirSync(work);

  const first = await openStorage(dataDir, true);
  const real = await turn(dataDir, first.storage, work, 'only in set-aside');

  // Re-import from empty flat files -> pg has 0 threads.
  const dbDir = join(dataDir, DATABASE_DIR);
  renameSync(join(dbDir, 'pg'), join(dbDir, 'pg-set-aside'));
  rmSync(join(dbDir, 'in-use'));
  const emptyPg = await openStorage(dataDir, true);
  await emptyPg.storage.close();

  const recovered = await openStorage(dataDir, true);

  try {
    assert.equal(existsSync(join(dbDir, 'pg-set-aside')), false);
    assert.ok(existsSync(join(dbDir, 'pg-replaced')));
    assert.match(
      (await said(dataDir, recovered.storage, real.threadId)).text,
      /re: only in set-aside/,
    );
  } finally {
    await recovered.storage.close().catch(() => {});
  }
});

test('restores newer pg-set-aside AND merges new threads created in pg after in-use', async () => {
  const dataDir = realpathSync(mkdtempSync(join(tmpdir(), 'loop-pg-merge-')));
  const work = join(dataDir, 'project');
  const otherWork = join(dataDir, 'other-project');
  mkdirSync(work);
  mkdirSync(otherWork);

  // Stale flat-file thread, then real PG work in pg-set-aside.
  await turn(dataDir, fileStorage(dataDir), work, 'stale flat-file thread');
  const first = await openStorage(dataDir, true);
  const lost = await turn(
    dataDir,
    first.storage,
    work,
    'real work before update',
  );

  // Simulate files-newer re-import, then user creates a brand-new thread while broken.
  const dbDir = join(dataDir, DATABASE_DIR);
  renameSync(join(dbDir, 'pg'), join(dbDir, 'pg-set-aside'));
  rmSync(join(dbDir, 'in-use'));

  const reimported = await openStorage(dataDir, true);
  const afterBug = await turn(
    dataDir,
    reimported.storage,
    otherWork,
    'created while broken',
  );

  const recovered = await openStorage(dataDir, true);

  try {
    assert.equal(existsSync(join(dbDir, 'pg-set-aside')), false);
    assert.ok(existsSync(join(dbDir, 'pg-replaced')));
    assert.match(
      readFileSync(join(dbDir, 'pg-set-aside-checked'), 'utf8'),
      /^restored:merged=1 /,
    );

    const host = await createHost({
      env: testEnv(dataDir),
      loadCatalog: false,
      storage: recovered.storage,
    });

    const client = connectInMemory(
      host.dispatcher(() => ({}) as never),
      host.events,
    );

    await client.invoke('openThread', lost.threadId);
    const lostSession = (await client.invoke('getSession')) as SessionInfo;
    assert.match(
      JSON.stringify(lostSession.events),
      /re: real work before update/,
    );

    await client.invoke('openThread', afterBug.threadId);
    const afterSession = (await client.invoke('getSession')) as SessionInfo;
    assert.match(
      JSON.stringify(afterSession.events),
      /re: created while broken/,
    );

    client.close();
    await host.dispose(1000);
  } finally {
    await recovered.storage.close().catch(() => {});
  }
});

test('does not swap an older pg-set-aside when pg is newer and in-use is newer than both', async () => {
  const dataDir = realpathSync(mkdtempSync(join(tmpdir(), 'loop-pg-older-')));
  const work = join(dataDir, 'project');
  mkdirSync(work);

  const first = await openStorage(dataDir, true);
  await turn(dataDir, first.storage, work, 'weeks-old set-aside');

  const dbDir = join(dataDir, DATABASE_DIR);
  renameSync(join(dbDir, 'pg'), join(dbDir, 'pg-set-aside'));
  rmSync(join(dbDir, 'in-use'));

  const current = await openStorage(dataDir, true);
  const newer = await turn(dataDir, current.storage, work, 'newer live pg');

  // Make in-use newer than pg's latest thread so we specifically test the asideLatest <= currentLatest guard.
  writeFileSync(
    join(dbDir, 'in-use'),
    `${new Date(Date.now() + 60_000).toISOString()}\n`,
  );

  const reopened = await openStorage(dataDir, true);

  try {
    assert.ok(existsSync(join(dbDir, 'pg-set-aside')));
    assert.equal(existsSync(join(dbDir, 'pg-replaced')), false);
    assert.match(
      readFileSync(join(dbDir, 'pg-set-aside-checked'), 'utf8'),
      /^skipped:pg-newer /,
    );

    assert.match(
      (await said(dataDir, reopened.storage, newer.threadId)).text,
      /re: newer live pg/,
    );
  } finally {
    await reopened.storage.close().catch(() => {});
  }
});

test('recovers pg-set-aside if pg is missing while in-use exists (mid-setAside crash)', async () => {
  const dataDir = realpathSync(mkdtempSync(join(tmpdir(), 'loop-pg-missing-')));

  const work = join(dataDir, 'project');
  mkdirSync(work);

  const first = await openStorage(dataDir, true);
  const saved = await turn(dataDir, first.storage, work, 'survived crash');

  const dbDir = join(dataDir, DATABASE_DIR);
  renameSync(join(dbDir, 'pg'), join(dbDir, 'pg-set-aside'));

  const reopened = await openStorage(dataDir, true);

  try {
    assert.equal(existsSync(join(dbDir, 'pg-set-aside')), false);
    assert.match(
      readFileSync(join(dbDir, 'pg-set-aside-checked'), 'utf8'),
      /^restored:missing-pg /,
    );

    assert.match(
      (await said(dataDir, reopened.storage, saved.threadId)).text,
      /re: survived crash/,
    );
  } finally {
    await reopened.storage.close().catch(() => {});
  }
});

test('ignores an unreadable pg-set-aside folder without touching pg', async () => {
  const dataDir = realpathSync(mkdtempSync(join(tmpdir(), 'loop-pg-corrupt-')));

  const work = join(dataDir, 'project');
  mkdirSync(work);

  const first = await openStorage(dataDir, true);
  const live = await turn(dataDir, first.storage, work, 'live database work');

  const dbDir = join(dataDir, DATABASE_DIR);
  mkdirSync(join(dbDir, 'pg-set-aside'));
  writeFileSync(
    join(dbDir, 'pg-set-aside', 'PG_VERSION'),
    'not-a-pg-cluster\n',
  );

  const reopened = await openStorage(dataDir, true);

  try {
    assert.match(
      readFileSync(join(dbDir, 'pg-set-aside-checked'), 'utf8'),
      /^skipped:unreadable /,
    );

    assert.equal(existsSync(join(dbDir, 'pg-replaced')), false);
    assert.match(
      (await said(dataDir, reopened.storage, live.threadId)).text,
      /re: live database work/,
    );
  } finally {
    await reopened.storage.close().catch(() => {});
  }
});

test('re-migrates from files if pg exists without an in-use mark (interrupted first migration)', async () => {
  const dataDir = realpathSync(mkdtempSync(join(tmpdir(), 'loop-pg-partial-')));

  const work = join(dataDir, 'project');
  mkdirSync(work);

  const onFiles = await turn(
    dataDir,
    fileStorage(dataDir),
    work,
    'from flat files',
  );

  const partial = await openStorage(dataDir, true);
  await partial.storage.close();

  // Simulate crash before in-use was written.
  rmSync(join(dataDir, DATABASE_DIR, 'in-use'));
  assert.equal(dataState(dataDir), 'files');

  const retried = await openStorage(dataDir, true);

  try {
    assert.equal(retried.copied?.direction, 'files → database');
    assert.equal(dataState(dataDir), 'database');
    assert.match(
      (await said(dataDir, retried.storage, onFiles.threadId)).text,
      /re: from flat files/,
    );
  } finally {
    await retried.storage.close().catch(() => {});
  }
});

test('PgRecords write.order does not delete or tombstone rows created concurrently by another writer', async () => {
  const dataDir = realpathSync(mkdtempSync(join(tmpdir(), 'loop-pg-order-')));
  const opened = await openStorage(dataDir, true);

  try {
    const specs = [
      {kind: 'projects', scope: 'account', ordered: true},
    ] as const;

    const records = opened.storage.workspace;

    interface Row {
      id: string;
      name: string;
      sources: unknown[];
    }
    const writerA = await DataStore.open(records, specs);
    writerA.records<Row>('projects').push({
      id: 'p1',
      name: 'First',
      sources: [],
    });

    writerA.commit();
    await writerA.flush();

    const writerB = await DataStore.open(records, specs);
    writerB.records<Row>('projects').push({
      id: 'p2',
      name: 'From B',
      sources: [],
    });

    writerB.commit();
    await writerB.flush();

    // Writer A adds p3 without having reloaded p2 (emitting write.order: ['p1', 'p3']).
    writerA.records<Row>('projects').push({
      id: 'p3',
      name: 'From A',
      sources: [],
    });

    writerA.commit();
    await writerA.flush();

    const reloaded = await DataStore.open(records, specs);
    assert.deepEqual(
      reloaded.records<{id: string}>('projects').map(r => r.id),
      ['p1', 'p3', 'p2'],
    );

    assert.deepEqual(await opened.storage.tombstones!('projects'), []);
  } finally {
    await opened.storage.close().catch(() => {});
  }
});

test('copyStorage removes destination rows deleted in the source when switching back to files', async () => {
  const dataDir = realpathSync(
    mkdtempSync(join(tmpdir(), 'loop-copy-delete-')),
  );

  const files = fileStorage(dataDir);
  const pg = await openStorage(dataDir, true);

  try {
    interface Row {
      id: string;
      name: string;
      sources: unknown[];
    }

    const specs = [
      {kind: 'projects', scope: 'account', ordered: true},
    ] as const;

    // Seed project A in files and copy to Postgres.
    const fileStore = await DataStore.open(files.workspace, specs);
    fileStore.records<Row>('projects').push({
      id: 'p-a',
      name: 'Project A',
      sources: [],
    });

    fileStore.commit();
    await fileStore.flush();

    await copyStorage(files, pg.storage);

    // Delete project A in Postgres only (workspace.json still has it).
    const pgStore = await DataStore.open(pg.storage.workspace, specs);
    pgStore.records<Row>('projects').splice(0, 1);
    pgStore.commit();
    await pgStore.flush();

    // Switch back to files: copyStorage(db, files) must delete p-a from workspace.json.
    await copyStorage(pg.storage, files);

    const reloaded = await DataStore.open(files.workspace, specs);
    assert.deepEqual(reloaded.records<Row>('projects'), []);
  } finally {
    await pg.storage.close().catch(() => {});
    await files.close().catch(() => {});
    rmSync(dataDir, {recursive: true, force: true});
  }
});
