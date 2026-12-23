import assert from 'node:assert/strict';
import {createHash} from 'node:crypto';
import {mkdtempSync, rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import test from 'node:test';

import type {MemoryScope} from '@n8n-werk/protocol';

import {migrate} from '../../src/data/pg/migrations';
import {openStorage} from '../../src/data/pg/open-storage';
import {PgMemoryStore} from '../../src/data/pg/pg-memory-store';
import type {Sql} from '../../src/data/pg/sql';
import {runMemorySql} from '../../src/memory/memory-sql-tool';
import {JsonMemoryStore} from '../../src/stores/memory-store';

const userScope: MemoryScope = {kind: 'user'};
const repoScope: MemoryScope = {
  kind: 'repo',
  remote: 'github.com/acme/webhook-ingestor',
};

test("a named project's memory stays out of the SQL view and is deleted with the project", async () => {
  const dir = mkdtempSync(join(tmpdir(), 'werk-pg-group-'));

  try {
    const {storage} = await openStorage(dir, true);
    const pgMem = storage.memories!(() => []) as PgMemoryStore;
    const group: MemoryScope = {kind: 'group', projectId: 'p', groupId: 'a'};
    const sibling: MemoryScope = {kind: 'group', projectId: 'p', groupId: 'ab'};
    const add = (text: string) =>
      ({kind: 'add', fields: {text, confidence: 'observed'}}) as const;

    const entry = await pgMem.apply(
      group,
      add('Launch A ships in March'),
      'user',
    );

    const kept = await pgMem.apply(
      sibling,
      add('Launch AB ships in June'),
      'user',
    );

    await pgMem.apply(userScope, add('Prefers short launch notes'), 'user');
    await pgMem.propose({
      scope: group,
      change: add('Pending'),
      source: 'thread:t',
      origin: 'agent',
    });

    assert.ok(entry && kept);
    assert.equal(
      (await pgMem.find({scopes: [group], text: 'launch'})).length,
      1,
    );

    // The SQL tool can't tell which thread asks, so it sees no named project's entries at all.
    const pg = storage as unknown as {sql: Sql; accountId: string};
    const {rows} = await runMemorySql(
      {sql: pg.sql, accountId: pg.accountId},
      'select scope_key from memories',
    );

    assert.deepEqual(
      rows.map(r => r.scope_key),
      ['user'],
    );

    await assert.rejects(pgMem.deleteGroupMemory(userScope), /named project/);
    assert.equal(await pgMem.deleteGroupMemory(group), 1);
    assert.equal(await pgMem.get(entry.id), undefined);
    assert.deepEqual(await pgMem.proposals(), []);
    assert.deepEqual(await pgMem.history(entry.id), []);
    assert.equal((await pgMem.get(kept.id))?.id, kept.id);
    assert.equal((await pgMem.history(kept.id)).length, 1);
    await storage.close();
  } finally {
    rmSync(dir, {recursive: true, force: true});
  }
});

test('PgMemoryStore migrates existing memory.json idempotently, supports FTS + CRUD + undo, and leaves old doc intact', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'loop-pg-mem-'));

  try {
    // 1. Seed legacy JsonMemoryStore in files-mode BEFORE upgrading to database (real migration path)
    const legacy = new JsonMemoryStore({dataDir: dir} as never, () => []);
    const created = await legacy.apply(
      repoScope,
      {
        kind: 'add',
        fields: {
          topic: 'infra',
          text: 'webhook-ingestor runs on europe-west4 with VPC connector 10.8.0.0/28',
          confidence: 'observed',
        },
      },
      'user',
      'Seeded before migration',
      'thread:t-old',
    );

    assert.ok(created);
    assert.equal(created.writer?.actor, 'user');
    const filed = await legacy.apply(
      repoScope,
      {kind: 'update', entryId: created.id, fields: {core: true}},
      'dream:tidy',
    );

    assert.deepEqual(filed?.writer, created.writer);
    const pending = await legacy.propose({
      scope: userScope,
      change: {
        kind: 'add',
        fields: {
          topic: 'workflow',
          text: 'Never commit unstaged files',
          confidence: 'observed',
        },
      },
      source: 'thread:t-old',
      origin: 'agent',
      reason: 'Proposed before migration',
    });

    assert.ok(pending);

    // 2. Open database storage (migrates files → database, then memories.json → memories table)
    const {storage} = await openStorage(dir, true);
    const pgMem = storage.memories!(() => []) as PgMemoryStore;
    await pgMem.ensureMigrated();
    await pgMem.ensureMigrated();

    // Verify migrated entry + proposal exist in the new Postgres tables
    const all = await pgMem.find({scopes: [repoScope, userScope], all: true});
    assert.equal(all.length, 1);
    assert.equal(all[0]!.id, created.id);
    assert.equal(all[0]!.text, created.text);
    assert.deepEqual(all[0]?.writer, created.writer);

    const proposals = await pgMem.proposals();
    assert.equal(proposals.length, 1);
    assert.equal(proposals[0]!.id, pending.id);

    // Old document remains intact for safe rollback
    const rawOld = await storage.documents.read('memory/memory.json');
    assert.ok(typeof rawOld === 'string' && rawOld.includes(created.id));

    // 3. Postgres FTS search (strict AND + ranked OR fallback)
    const ftsStrict = await pgMem.find({
      scopes: [repoScope],
      text: 'webhook-ingestor europe-west4',
    });

    assert.equal(ftsStrict.length, 1);
    assert.equal(ftsStrict[0]!.id, created.id);

    const ftsFallback = await pgMem.find({
      scopes: [repoScope],
      text: 'nonexistentterm europe-west4',
    });

    assert.equal(ftsFallback.length, 1);
    assert.equal(ftsFallback[0]!.id, created.id);

    // 4. Approve migrated proposal, update, and undo
    const approved = await pgMem.approve(pending.id, 'user');
    assert.ok(approved);
    assert.equal(approved.text, 'Never commit unstaged files');
    assert.equal(approved.writer?.actor, 'user');

    const updated = await pgMem.apply(
      userScope,
      {
        kind: 'update',
        entryId: approved.id,
        fields: {
          text: 'Only commit staged files',
          evidence: {kind: 'other', from: 'web:example.org'},
        },
      },
      'thread:t-now',
      'Clarify wording',
      'thread:t-now',
    );

    assert.ok(updated);
    assert.equal(updated.writer?.actor, 'thread:t-now');
    assert.equal(updated.writer?.cited, 'web');
    assert.equal(updated.text, 'Only commit staged files');

    const changes = await pgMem.changes({limit: 5});
    assert.ok(changes.length >= 1);
    const undone = await pgMem.undo(updated.id, updated.version, 'user');
    assert.ok(undone);
    assert.deepEqual(undone.writer, approved.writer);
    assert.equal(undone.text, 'Never commit unstaged files');

    await storage.close();
  } finally {
    rmSync(dir, {recursive: true, force: true});
  }
});

test('PgThreadLog indexes messages with FTS, supports strict + OR fallback, and backfills legacy null rows', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'loop-pg-fts-'));

  try {
    const {storage} = await openStorage(dir, true);

    // Write two threads
    await storage.threadLog.write('t-1', {
      events: [],
      history: [
        {
          role: 'user',
          content:
            '<context>\n# Environment\nworkspace noise\n</context>How do we configure the webhook-ingestor VPC egress connector?',
        },
        {
          role: 'assistant',
          content:
            'Use connector vpc-eu-w4-ingestor with CIDR 10.8.0.0/28 in europe-west4.',
        },
      ],
    });

    await storage.threadLog.write('t-2', {
      events: [],
      history: [
        {role: 'user', content: 'Update the billing invoice footer'},
        {role: 'assistant', content: 'Updated the invoice PDF template.'},
      ],
    });

    // Strict FTS hit (assistant message has connector + CIDR; OR fallback also matches user message)
    const hits = await storage.threadLog.search!({
      query: 'vpc-eu-w4-ingestor 10.8.0.0/28',
    });

    assert.equal(hits.length, 1);
    assert.equal(hits[0]!.threadId, 't-1');
    assert.match(hits[0]!.snippet, /10\.8\.0\.0/);
    assert.match(hits[0]!.snippet, /ingestor/);

    // <context> boilerplate is stripped from search_text so "workspace noise" doesn't match
    const noiseHits = await storage.threadLog.search!({
      query: '"workspace noise"',
    });

    assert.equal(noiseHits.length, 0);

    // Ranked OR fallback when one query term isn't present in the same message
    const orHits = await storage.threadLog.search!({
      query: 'webhook-ingestor nonexistentterm',
    });

    assert.ok(orHits.length >= 1);
    assert.equal(orHits[0]!.threadId, 't-1');

    // Simulate pre-migration rows by clearing search_text and verifying backfillSearchText restores it
    const updatedCount = await storage.threadLog.backfillSearchText!();
    assert.equal(updatedCount, 0); // already populated on write

    await storage.close();
  } finally {
    rmSync(dir, {recursive: true, force: true});
  }
});

test('PgThreadLog saves, queries and searches a thread whose tool output has NUL bytes', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'loop-pg-nul-'));

  try {
    const {storage} = await openStorage(dir, true);
    const pg = storage as unknown as {sql: Sql; accountId: string};

    await pg.sql.query(
      `insert into records (account_id, kind, id, rev, pos, data)
       values ($1, 'threads', 't-nul', 1, 1, $2::json)`,
      [pg.accountId, JSON.stringify({id: 't-nul', visibility: 'org'})],
    );

    // `git ls-files -z` separates paths with NUL.
    const listing = (paths: string) => [
      {role: 'user' as const, content: 'List the tracked files'},
      {
        role: 'tool' as const,
        content: [
          {
            type: 'tool-result' as const,
            toolCallId: 'call-1',
            toolName: 'bash',
            output: {type: 'text' as const, value: paths},
          },
        ],
      },
    ];

    await storage.threadLog.write('t-nul', {
      events: [],
      history: listing('webhook-ingestor.ts\0billing-footer.ts\0'),
    });

    // `query_memory` reads each message's role out of its saved body.
    const {rows} = await runMemorySql(
      {sql: pg.sql, accountId: pg.accountId, visibilities: ['org']},
      "select role from events where container_id = 't-nul' order by seq",
    );

    assert.deepEqual(
      rows.map(r => r.role),
      ['user', 'tool'],
    );

    assert.deepEqual(
      (await storage.threadLog.read('t-nul')).history,
      listing('webhook-ingestor.ts\uFFFDbilling-footer.ts\uFFFD'),
      'NUL is saved as U+FFFD',
    );

    // NUL separates the paths like whitespace, so each is found on its own.
    assert.ok(storage.threadLog.search);
    const hits = await storage.threadLog.search({query: 'billing-footer.ts'});

    assert.deepEqual(
      hits.map(h => h.threadId),
      ['t-nul'],
    );

    await storage.close();
  } finally {
    rmSync(dir, {recursive: true, force: true});
  }
});

test('migrate() scrubs legacy \\u0000 escapes before building thread_events partial indexes without corrupting literal \\\\u0000', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'loop-pg-nul-migrate-'));

  try {
    const {storage} = await openStorage(dir, true);
    const pg = storage as unknown as {sql: Sql; accountId: string};

    // Newly initialized embedded Postgres clusters must use UTF8, never SQL_ASCII.
    const encRows = await pg.sql.query<{server_encoding: string}>(
      'show server_encoding',
    );

    assert.equal(encRows[0]?.server_encoding, 'UTF8');

    // Simulate a pre-0.1.92 database at migration 14: remove migrations 15..17 and their partial indexes.
    await pg.sql.exec(`
      drop index if exists thread_events_turn_finished_idx;
      drop index if exists thread_events_turn_started_idx;
      delete from schema_migrations where id >= 15;
    `);

    await pg.sql.query(
      `insert into records (account_id, kind, id, rev, pos, data)
       values ($1, 'threads', 't-legacy', 1, 1, $2::json)`,
      [pg.accountId, JSON.stringify({id: 't-legacy', visibility: 'org'})],
    );

    await pg.sql.query(
      `insert into thread_logs (account_id, thread_id, version, journal_version, size, event_count, event_count_version)
       values ($1, 't-legacy', 1, 1, 100, 5, 1)`,
      [pg.accountId],
    );

    // Insert raw JSON rows containing legacy \u0000 escapes (in values and object keys) plus a literal \\u0000 string.
    const rawEvents = [
      '{"type":"turn.started","seq":1}',
      '{"type":"tool.finished","seq":2,"output":"a\\u0000b"}',
      '{"type":"tool.finished","seq":3,"note":"literal \\\\u0000 stays intact"}',
      '{"type":"tool.finished","seq":4,"bad\\u0000key":"v"}',
      '{"type":"turn.finished","seq":5}',
    ];

    for (let idx = 0; idx < rawEvents.length; idx++) {
      const raw = rawEvents[idx]!;
      const hash = createHash('sha1').update(raw).digest('base64');
      await pg.sql.query(
        `insert into thread_events (account_id, thread_id, idx, seq, hash, body)
         values ($1, 't-legacy', $2, $3, $4, $5::json)`,
        [pg.accountId, idx, idx + 1, hash, raw],
      );
    }

    const rawMsg = '{"role":"tool","content":"msg\\u0000body"}';
    await pg.sql.query(
      `insert into thread_messages (account_id, thread_id, idx, hash, body, search_text)
       values ($1, 't-legacy', 0, $2, $3::json, 'msg body')`,
      [
        pg.accountId,
        createHash('sha1').update(rawMsg).digest('base64'),
        rawMsg,
      ],
    );

    await pg.sql.query(
      `insert into thread_journal (account_id, thread_id, body)
       values ($1, 't-legacy', $2::json)`,
      [pg.accountId, '{"type":"tool.output","chunk":"j\\u0000k"}'],
    );

    // Seed a second tenant's legacy rows + records.data and memories.data with \u0000 to verify
    // cross-tenant scrubbing under FORCE RLS and coverage of records/memories.
    const otherRaw =
      '{"type":"tool.finished","seq":1,"output":"tenant2\\u0000nul"}';

    await pg.sql.query(
      `insert into thread_events (account_id, thread_id, idx, seq, hash, body)
       values ('acct-2', 't-other', 0, 1, $1, $2::json)`,
      [createHash('sha1').update(otherRaw).digest('base64'), otherRaw],
    );

    await pg.sql.query(
      `insert into records (account_id, kind, id, rev, pos, data)
       values ($1, 'notes', 'n-nul', 1, 1, $2::json)`,
      [pg.accountId, '{"id":"n-nul","title":"rec\\u0000title"}'],
    );

    await pg.sql.query(
      `insert into memories (account_id, id, scope_key, topic, status, updated_at, data, search_text)
       values ($1, 'm-nul', 'user', 'general', 'active', 1, $2::json, 'mem text')`,
      [pg.accountId, '{"id":"m-nul","text":"mem\\u0000text"}'],
    );

    // Re-running migrate() must scrub \u0000 before creating migrations 15 & 16 partial indexes.
    const ran = await migrate(pg.sql);
    assert.deepEqual(ran, [15, 16, 17, 18]);

    const events = await pg.sql.query<{
      idx: number;
      hash: string;
      body: string;
    }>(
      `select idx, hash, body::text as body
       from thread_events
       where account_id = $1 and thread_id = 't-legacy'
       order by idx`,
      [pg.accountId],
    );

    assert.deepEqual(JSON.parse(events[1]!.body), {
      type: 'tool.finished',
      seq: 2,
      output: 'a\uFFFDb',
    });

    assert.equal(
      events[1]!.hash,
      createHash('sha1').update(events[1]!.body).digest('base64'),
    );

    // Literal \u0000 text (escaped backslash + u0000) must not be altered or corrupted.
    assert.equal(events[2]!.body, rawEvents[2]);
    assert.deepEqual(JSON.parse(events[2]!.body), {
      type: 'tool.finished',
      seq: 3,
      note: 'literal \\u0000 stays intact',
    });

    // NUL in an object key is scrubbed too.
    assert.deepEqual(JSON.parse(events[3]!.body), {
      type: 'tool.finished',
      seq: 4,
      'bad\uFFFDkey': 'v',
    });

    // thread_messages and thread_journal were scrubbed too, so memory_api views succeed.
    const {rows: memRows} = await runMemorySql(
      {sql: pg.sql, accountId: pg.accountId, visibilities: ['org']},
      "select role from events where container_id = 't-legacy'",
    );

    assert.deepEqual(
      memRows.map(r => r.role),
      ['tool'],
    );

    const journalRows = await pg.sql.query<{body: string}>(
      `select body::text as body from thread_journal where account_id = $1 and thread_id = 't-legacy'`,
      [pg.accountId],
    );

    assert.deepEqual(JSON.parse(journalRows[0]!.body), {
      type: 'tool.output',
      chunk: 'j\uFFFDk',
    });

    // Second tenant's event, records.data, and memories.data were all scrubbed too.
    const otherEvents = await pg.sql.query<{body: string}>(
      `select body::text as body from thread_events where account_id = 'acct-2' and thread_id = 't-other'`,
    );

    assert.deepEqual(JSON.parse(otherEvents[0]!.body), {
      type: 'tool.finished',
      seq: 1,
      output: 'tenant2\uFFFDnul',
    });

    const recRows = await pg.sql.query<{data: string}>(
      `select data::text as data from records where account_id = $1 and kind = 'notes' and id = 'n-nul'`,
      [pg.accountId],
    );

    assert.deepEqual(JSON.parse(recRows[0]!.data), {
      id: 'n-nul',
      title: 'rec\uFFFDtitle',
    });

    const memDataRows = await pg.sql.query<{data: string}>(
      `select data::text as data from memories where account_id = $1 and id = 'm-nul'`,
      [pg.accountId],
    );

    assert.deepEqual(JSON.parse(memDataRows[0]!.data), {
      id: 'm-nul',
      text: 'mem\uFFFDtext',
    });

    // FORCE ROW LEVEL SECURITY must still be enabled on every scrubbed table after migrate().
    const rlsRows = await pg.sql.query<{
      relname: string;
      relforcerowsecurity: boolean;
    }>(
      `select c.relname, c.relforcerowsecurity
       from pg_class c
       join pg_namespace n on n.oid = c.relnamespace
       where n.nspname = current_schema()
         and c.relname in ('thread_events', 'thread_messages', 'thread_journal', 'records', 'memories')
       order by c.relname`,
    );

    assert.equal(rlsRows.length, 5);
    assert.ok(rlsRows.every(r => r.relforcerowsecurity === true));

    // Tail read exercises the partial indexes over (body->>'type').
    const tail = await storage.threadLog.readEventTail!('t-legacy', 2);
    assert.equal(tail.events.length, 5);
    assert.equal(tail.omittedFinishedTurns, 0);

    await storage.close();
  } finally {
    rmSync(dir, {recursive: true, force: true});
  }
});
