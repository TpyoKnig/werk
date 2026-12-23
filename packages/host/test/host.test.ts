import assert from 'node:assert/strict';
import {randomBytes} from 'node:crypto';
import {mkdtempSync, readFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {test} from 'node:test';

import {
  connectInMemory,
  Dispatcher,
  type Handlers,
  HostEvents,
  hostId,
  KeyCipher,
} from '../src/index.ts';

test('KeyCipher round-trips and rejects values from another key', () => {
  const a = new KeyCipher(randomBytes(32));
  const b = new KeyCipher(randomBytes(32));
  const sealed = a.encrypt('sk-secret');

  assert.ok(sealed.startsWith('k1:'));
  assert.notEqual(a.encrypt('sk-secret'), sealed);
  assert.equal(a.decrypt(sealed), 'sk-secret');
  assert.equal(b.decrypt(sealed), undefined);
  assert.equal(a.decrypt('not-ours'), undefined);
  assert.throws(() => new KeyCipher(randomBytes(16)));
});

test('hostId is made once and kept', () => {
  const dir = mkdtempSync(join(tmpdir(), 'loop-host-'));
  const id = hostId(dir);

  assert.match(id, /^host_/);
  assert.equal(hostId(dir), id);
  assert.equal(readFileSync(join(dir, 'host-id'), 'utf8'), id);
});

function fakeHost() {
  const renamed: [string, string][] = [];
  const handlers = {
    renameThread: (id: string, title: string) => {
      renamed.push([id, title]);
    },
    pickFolders: () => ['/picked'],
  } as unknown as Handlers;

  const events = new HostEvents();

  return {dispatcher: new Dispatcher(() => handlers), events, renamed};
}

test('the dispatcher parses arguments against the contract before handlers run', async () => {
  const {dispatcher, renamed} = fakeHost();

  await dispatcher.call('renameThread', ['t1', 'New title']);
  assert.deepEqual(renamed, [['t1', 'New title']]);

  await assert.rejects(dispatcher.call('renameThread', ['t1', 42]));
  await assert.rejects(dispatcher.call('noSuchCall', []), /Unknown call/);
  assert.equal(renamed.length, 1);
});

test('a failed interview sign-up is not reported, as the report would link it to an install', async () => {
  const reported: string[] = [];
  const dispatcher = new Dispatcher(
    () => ({}) as Handlers,
    name => reported.push(name),
  );

  const invalid = {name: 'Ada', email: 'not-an-email', submissionId: 'x'};
  await assert.rejects(dispatcher.call('requestInterview', [invalid]));
  await assert.rejects(dispatcher.call('renameThread', ['t1', 42]));
  assert.deepEqual(reported, ['renameThread']);
});

test('an in-memory client gets copies of results and pushes, as over a wire', async () => {
  const {dispatcher, events} = fakeHost();
  const client = connectInMemory(dispatcher, events);
  const seen: unknown[] = [];
  const off = client.on('mcpChanged', p => seen.push(p));

  assert.deepEqual(await client.invoke('pickFolders'), ['/picked']);
  events.push('mcpChanged', null);
  off();
  events.push('mcpChanged', null);
  assert.deepEqual(seen, [null]);
  client.close();
});

test('remote clients cannot make local-only calls or see local-only pushes', async () => {
  const {dispatcher, events} = fakeHost();
  const client = connectInMemory(dispatcher, events, {remote: true});
  const seen: string[] = [];
  client.on('fullscreenChanged', () => seen.push('fullscreen'));
  client.on('mcpChanged', () => seen.push('mcp'));

  await assert.rejects(client.invoke('pickFolders'), /only works/);
  await client.invoke('renameThread', 't1', 'ok');
  events.push('fullscreenChanged', true);
  events.push('mcpChanged', null);
  assert.deepEqual(seen, ['mcp']);
});
