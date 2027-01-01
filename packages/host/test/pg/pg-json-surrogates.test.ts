import assert from 'node:assert/strict';
import {createHash} from 'node:crypto';
import {mkdtempSync, rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import test from 'node:test';

import type {CoreEvent} from '@n8n-werk/protocol';

import {migrate} from '../../src/data/pg/migrations';
import {openStorage} from '../../src/data/pg/open-storage';
import {bodyJson, sanitizePgJson} from '../../src/data/pg/pg-helpers';
import {PgThreadLog} from '../../src/data/pg/pg-thread-log';
import type {Sql} from '../../src/data/pg/sql';
import {sessionView} from '../../src/views/workspace';

const ZERO_USAGE = {inputTokens: 0, outputTokens: 0};

test('sanitizePgJson and bodyJson replace lone UTF-16 surrogates and NUL without altering valid emojis or literal escapes', () => {
  const high = String.fromCharCode(0xd83d);
  const low = String.fromCharCode(0xde00);

  // Lone high, lone low, reversed pair, and NUL in values and object keys
  const sanitized = JSON.parse(
    bodyJson({
      high: `a${high}b`,
      low: `c${low}d`,
      reversed: `${low}${high}`,
      nulAndSurrogate: `x\0${high}y`,
      emoji: '😀🚀',
      literalSurrogate: '\\ud83d',
      literalNul: '\\u0000',
      [`key${high}`]: 'v',
    }),
  ) as Record<string, string>;

  assert.deepEqual(sanitized, {
    high: 'a\uFFFDb',
    low: 'c\uFFFDd',
    reversed: '\uFFFD\uFFFD',
    nulAndSurrogate: 'x\uFFFD\uFFFDy',
    emoji: '😀🚀',
    literalSurrogate: '\\ud83d',
    literalNul: '\\u0000',
    'key\uFFFD': 'v',
  });

  // Valid surrogate pair written as raw JSON escapes is preserved untouched
  const rawValidPair = '{"emoji":"\\ud83d\\ude00"}';
  assert.equal(sanitizePgJson(rawValidPair), rawValidPair);

  // Literal \ud83d in raw JSON is preserved untouched (same string reference)
  const rawLiteral = '{"note":"literal \\\\ud83d stays intact"}';
  assert.equal(sanitizePgJson(rawLiteral), rawLiteral);

  // A `__proto__` key is kept when the strings around it are changed
  assert.equal(
    sanitizePgJson('{"a":"\\u0000","__proto__":{"b":"\\u0000"}}'),
    '{"a":"\uFFFD","__proto__":{"b":"\uFFFD"}}',
  );
});

test('PgThreadLog recovers a stuck WERK-87/WERK-88 journal containing lone UTF-16 surrogates and accepts new writes with lone surrogates', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'werk-pg-surrogate-recover-'));

  try {
    const {storage} = await openStorage(dir, true);
    const pg = (storage as unknown as {sql: Sql}).sql;
    const log = new PgThreadLog(pg);
    const threadId = 't-werk-87';

    // 1. Seed a normal saved turn in thread_events / thread_messages.
    const baseEvents: CoreEvent[] = [
      {
        type: 'turn.started',
        sessionId: threadId,
        seq: 0,
        text: 'Build Slack triage mod',
      },
      {
        type: 'assistant.delta',
        sessionId: threadId,
        seq: 1,
        text: 'Working on it',
      },
      {
        type: 'turn.finished',
        sessionId: threadId,
        seq: 2,
        status: 'completed',
        usage: ZERO_USAGE,
      },
    ];

    await log.write(threadId, {
      history: [
        {role: 'user', content: 'Build Slack triage mod'},
        {role: 'assistant', content: 'Working on it'},
      ],
      events: baseEvents,
    });

    // 2. Simulate the exact pre-fix WERK-87 state: a journal entry with a lone high surrogate
    //    was accepted by thread_journal (no ->> partial index), then persist() failed on thread_events
    //    leaving the journal stuck across an app restart.
    const rawCorruptJournal =
      '{"events":[' +
      '{"type":"turn.started","sessionId":"t-werk-87","seq":3,"text":"Check Slack channels"},' +
      '{"type":"tool.finished","sessionId":"t-werk-87","seq":4,"callId":"c1","tool":"slack_read","output":"Channel \\ud83d triage \\ude00 done"},' +
      '{"type":"turn.finished","sessionId":"t-werk-87","seq":5,"status":"completed","usage":{"inputTokens":0,"outputTokens":0}}' +
      '],"checkpoint":{"at":2,"pending":[],"messages":[' +
      '{"role":"user","content":"Check Slack channels"},' +
      '{"role":"assistant","content":"Done \\ud83d"}' +
      ']}}';

    await pg.query(
      `insert into thread_journal (account_id, thread_id, body) values ('local', $1, $2::json)`,
      [threadId, rawCorruptJournal],
    );

    await pg.query(
      `update thread_logs set journal_version = nextval('versions') where account_id = 'local' and thread_id = $1`,
      [threadId],
    );

    // Simulate an app restart with a fresh PgThreadLog instance (empty in-memory caches).
    const restartedLog = new PgThreadLog(pg);

    // Confirm readEventTail detects the stuck journal.
    const tailBefore = await restartedLog.readEventTail(threadId, 400);
    assert.equal(tailBefore.hasJournal, true);

    // 3. Recovery must sanitize the lone surrogates, write cleanly into thread_events (passing
    //    both partial indexes on body->>'type'), and clear thread_journal.
    const recovered = await restartedLog.recover(threadId);
    assert.equal(recovered.recovered, true);
    assert.equal(recovered.events.length, 6);

    // Persisted rows in Postgres are sanitized so all subsequent reads and partial-index queries succeed.
    const persistedEvents = await new PgThreadLog(pg).readEvents(threadId);
    assert.equal(persistedEvents.length, 6);
    assert.equal(
      (persistedEvents[4] as {output?: string}).output,
      'Channel \uFFFD triage \uFFFD done',
    );

    const remainingJournal = await restartedLog.journal(threadId);
    assert.equal(remainingJournal.length, 0);

    // Tail read (evaluating body->>'type') now succeeds cleanly.
    const tailAfter = await restartedLog.readEventTail(threadId, 2);
    assert.equal(tailAfter.hasJournal, false);
    assert.equal(tailAfter.total, 6);
    assert.equal(tailAfter.omittedFinishedTurns, 1);

    // 4. Direct write() with lone surrogates also succeeds without error.
    const high = String.fromCharCode(0xd83d);
    await log.write('t-direct-surrogate', {
      history: [{role: 'user', content: `hello ${high} world`}],
      events: [
        {
          type: 'turn.started',
          sessionId: 't-direct-surrogate',
          seq: 0,
          text: `hello ${high} world`,
        },
        {
          type: 'turn.finished',
          sessionId: 't-direct-surrogate',
          seq: 1,
          status: 'completed',
          usage: ZERO_USAGE,
        },
      ],
    });

    const directTail = await log.readEventTail('t-direct-surrogate', 10);
    assert.equal(directTail.total, 2);
    assert.equal(
      (directTail.events[0] as {text?: string}).text,
      'hello \uFFFD world',
    );

    await storage.close();
  } finally {
    rmSync(dir, {recursive: true, force: true});
  }
});

test('migration 19 scrubs legacy lone surrogates across all JSON tables without altering literal escapes or emojis', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'werk-pg-mig19-'));

  try {
    const {storage} = await openStorage(dir, true);
    const pg = (storage as unknown as {sql: Sql}).sql;

    // Roll back migration 19 marker so we can seed pre-migration rows and re-run migrate().
    await pg.query('delete from schema_migrations where id = 19');

    const rawBadMsg = '{"role":"assistant","content":"bad \\ud83d emoji 😀"}';
    const rawLiteralMsg =
      '{"role":"assistant","content":"literal \\\\ud83d ok"}';

    await pg.query(
      `insert into thread_messages (account_id, thread_id, idx, hash, body, search_text, turn_num)
       values ('local', 't-mig19', 0, 'old-hash', $1::json, '', 1),
              ('local', 't-mig19', 1, 'lit-hash', $2::json, '', 1)`,
      [rawBadMsg, rawLiteralMsg],
    );

    await pg.query(
      `insert into thread_journal (account_id, thread_id, body)
       values ('local', 't-mig19', '{"events":[{"type":"assistant.delta","text":"j \\ude00"}]}'::json)`,
    );

    await pg.query(
      `insert into records (account_id, kind, id, pos, data)
       values ('local', 'notes', 'r-sur', 0, '{"id":"r-sur","title":"rec \\ud83d"}'::json)`,
    );

    await pg.query(
      `insert into memories (account_id, id, scope_key, topic, status, updated_at, data, search_text)
       values ('local', 'm-sur', 'user', 'general', 'active', 1, '{"id":"m-sur","text":"mem \\ud83d"}'::json, 'mem')`,
    );

    await pg.query(
      `insert into scratchpad_pads (account_id, id, title, kind, ttl_ms, created_at, updated_at)
       values ('local', 'pad-1', 'Pad', 'general', 3600000, 1, 1)`,
    );

    await pg.query(
      `insert into scratchpad_entries (account_id, id, pad_id, entry_key, content, data, version, created_by, updated_by, created_at, updated_at, expires_at)
       values ('local', 'sp-1', 'pad-1', 'k1', 'c', '{"note":"sp \\ud83d"}'::json, 1, 'u', 'u', 1, 1, 9999999999999)`,
    );

    const ran = await migrate(pg);
    assert.deepEqual(ran, [19]);

    const msgs = await pg.query<{
      idx: number;
      hash: string;
      body: string;
      role: string;
    }>(
      `select idx, hash, body::text as body, (body->>'role') as role
       from thread_messages where account_id = 'local' and thread_id = 't-mig19' order by idx`,
    );

    assert.deepEqual(JSON.parse(msgs[0]!.body), {
      role: 'assistant',
      content: 'bad \uFFFD emoji 😀',
    });

    assert.equal(
      msgs[0]!.hash,
      createHash('sha1').update(msgs[0]!.body).digest('base64'),
    );

    // Literal \ud83d untouched
    assert.equal(msgs[1]!.body, rawLiteralMsg);
    assert.equal(msgs[1]!.hash, 'lit-hash');

    const [jRow] = await pg.query<{body: string}>(
      `select body::text as body from thread_journal where account_id = 'local' and thread_id = 't-mig19'`,
    );

    assert.deepEqual(JSON.parse(jRow!.body), {
      events: [{type: 'assistant.delta', text: 'j \uFFFD'}],
    });

    const [rRow] = await pg.query<{title: string}>(
      `select (data->>'title') as title from records where account_id = 'local' and kind = 'notes' and id = 'r-sur'`,
    );

    assert.equal(rRow!.title, 'rec \uFFFD');

    const [mRow] = await pg.query<{text: string}>(
      `select (data->>'text') as text from memories where account_id = 'local' and id = 'm-sur'`,
    );

    assert.equal(mRow!.text, 'mem \uFFFD');

    const [spRow] = await pg.query<{note: string}>(
      `select (data->>'note') as note from scratchpad_entries where account_id = 'local' and id = 'sp-1'`,
    );

    assert.equal(spRow!.note, 'sp \uFFFD');

    await storage.close();
  } finally {
    rmSync(dir, {recursive: true, force: true});
  }
});

test('sessionView tags thread load failures with errorSource "thread" instead of null', async () => {
  const info = await sessionView({
    settings: {
      model: () => undefined,
      modelFor: () => undefined,
    } as never,
    store: {
      activeWorkspaceId: 'p1',
      activeThreadId: 't1',
      thread: () => ({id: 't1', workspaceId: 'p1'}),
    } as never,
    threads: {
      eventTail: async () => {
        throw new Error('invalid input syntax for type json');
      },
    } as never,
    queue: {
      list: () => [],
      botQueueState: () => undefined,
    } as never,
    runtime: () => {
      throw new Error('should not be called when thread load failed');
    },
    catalog: {} as never,
    usage: {
      isLoaded: true,
      peekSpend: () => null,
      load: async () => {},
    } as never,
  });

  assert.equal(info.error, 'invalid input syntax for type json');
  assert.equal(info.errorSource, 'thread');
  assert.deepEqual(info.events, []);
});
