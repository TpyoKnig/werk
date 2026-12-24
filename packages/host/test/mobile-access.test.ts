import assert from 'node:assert/strict';
import {mkdirSync, mkdtempSync, rmSync, writeFileSync} from 'node:fs';
import {createServer, type Server} from 'node:http';
import type {AddressInfo} from 'node:net';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {afterEach, beforeEach, test} from 'node:test';

import {callRemoteHost} from '@n8n-werk/protocol/host-api/http-transport';
import type {MobileAccessState} from '@n8n-werk/protocol/host-api/ipc';
import type {Viewing} from '@n8n-werk/protocol/host-api/open-thread';
import type {SessionInfo} from '@n8n-werk/protocol/host-api/types';
import {
  API_VERSION_HEADER,
  HOST_API_VERSION,
} from '@n8n-werk/protocol/host-api/wire';

import type {Dispatcher} from '../src/dispatcher';
import {HostEvents} from '../src/events';
import {DeviceStore} from '../src/http/devices';
import {MobileAccess} from '../src/http/mobile-access';
import {privateAddresses, privateKind} from '../src/http/network-addresses';
import {showOnHost} from '../src/http/show-on-host';
import {createHost} from '../src/index';
import {testEnv} from './host-env';

let dir: string;
let events: HostEvents;
let states: MobileAccessState[];
const open: {close(): Promise<void>}[] = [];

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'werk-mobile-'));
  mkdirSync(join(dir, 'web'));
  writeFileSync(join(dir, 'web', 'web.html'), '<title>n8n Werk</title>');
  events = new HostEvents();
  states = [];
});

afterEach(async () => {
  await Promise.all(open.splice(0).map(m => m.close()));
  rmSync(dir, {recursive: true, force: true});
});

/** Answers every call with its name, noting what was called. */
const calls: string[] = [];
const dispatcher = {
  call: async (name: string) => {
    calls.push(name);

    return name;
  },
} as unknown as Dispatcher;

function access(): MobileAccess {
  const mobile = new MobileAccess({
    dataDir: dir,
    webDir: join(dir, 'web'),
    host: {dispatcher, events},
    onChange: state => states.push(state),
    addresses: () => [
      {address: '100.64.0.7', kind: 'tailscale', name: 'utun4'},
    ],
    retryMs: 20,
  });

  open.push(mobile);

  return mobile;
}

async function freePort(): Promise<number> {
  const {server, port} = await occupy();
  await new Promise(resolve => server.close(resolve));

  return port;
}

async function occupy(): Promise<{server: Server; port: number}> {
  const server = createServer();
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));

  return {server, port: (server.address() as AddressInfo).port};
}

const post = (port: number, path: string, body: unknown, token?: string) =>
  fetch(`http://127.0.0.1:${port}${path}`, {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      [API_VERSION_HEADER]: String(HOST_API_VERSION),
      ...(token && {authorization: `Bearer ${token}`}),
    },
    body: JSON.stringify(body),
  });

const until = async (what: () => boolean) => {
  for (let i = 0; i < 200 && !what(); i++)
    await new Promise(resolve => setTimeout(resolve, 10));
  assert.ok(what(), 'timed out');
};

test('it is off, and listens nowhere, until the user turns it on', async () => {
  const mobile = access();
  await mobile.start();

  const {enabled, status, address, url} = mobile.state;
  assert.deepEqual(
    {enabled, status, address, url},
    {enabled: false, status: 'off', address: '127.0.0.1', url: null},
  );

  assert.throws(() => mobile.pair(), /not running/);
});

test('a phone pairs with the link, uses the host, and is shut out at once when removed', async () => {
  const port = await freePort();
  const mobile = access();
  await mobile.set({
    port,
    enabled: true,
    publicUrl: 'https://mac.tailnet.ts.net/',
  });

  assert.equal(mobile.state.status, 'on');
  const page = await fetch(`http://127.0.0.1:${port}/`);
  assert.match(await page.text(), /n8n Werk/);
  assert.equal(
    (await post(port, '/api/call', {name: 'x', args: []})).status,
    401,
  );

  const {link} = mobile.pair();
  const secret = /^https:\/\/mac\.tailnet\.ts\.net\/#pair=([\w-]{43})$/.exec(
    link!,
  )?.[1];

  assert.ok(secret, link!);
  const paired = await post(port, '/api/pair', {code: secret, name: 'iPhone'});
  assert.equal(paired.status, 200);
  const {token} = (await paired.json()) as {token: string};
  assert.equal(
    (await post(port, '/api/pair', {code: secret, name: 'Again'})).status,
    403,
  );

  const ok = await post(
    port,
    '/api/call',
    {name: 'getWorkspace', args: []},
    token,
  );

  assert.deepEqual(await ok.json(), {ok: true, value: 'getWorkspace'});
  // The app hears about the phone, so its dialog can say it's paired.
  assert.equal(states.at(-1)?.devices[0]?.name, 'iPhone');

  const stream = await fetch(`http://127.0.0.1:${port}/api/events`, {
    headers: {
      authorization: `Bearer ${token}`,
      [API_VERSION_HEADER]: String(HOST_API_VERSION),
    },
  });

  const reader = stream.body!.getReader();
  await reader.read();
  mobile.revoke(mobile.state.devices[0]!.id);
  await assert.rejects(async () => {
    while (!(await reader.read()).done);
    throw new Error('ended');
  });

  assert.equal(
    (await post(port, '/api/call', {name: 'getWorkspace', args: []}, token))
      .status,
    401,
  );
});

test('a paired phone cannot pair or remove others', async () => {
  const port = await freePort();
  const mobile = access();
  await mobile.set({port, enabled: true});
  const {code} = mobile.pair();
  const {token} = (await (
    await post(port, '/api/pair', {code, name: 'iPhone'})
  ).json()) as {token: string};

  assert.equal((await post(port, '/api/pairings', {}, token)).status, 404);
  const {id} = mobile.state.devices[0]!;
  const removed = await fetch(`http://127.0.0.1:${port}/api/devices/${id}`, {
    method: 'DELETE',
    headers: {authorization: `Bearer ${token}`},
  });

  assert.equal(removed.status, 404);
  assert.equal(mobile.state.devices.length, 1);
});

test('what was chosen survives a restart, and a broken file means off', async () => {
  const port = await freePort();
  const first = access();
  await first.set({port, enabled: true});
  await first.close();

  const second = access();
  await second.start();
  assert.equal(second.state.status, 'on');
  assert.equal(second.state.port, port);
  await second.close();

  writeFileSync(join(dir, 'mobile-access.json'), '{"enabled": "yes", ');
  const third = access();
  await third.start();
  assert.equal(third.state.status, 'off');
});

test('turning it off again works after the first try could not be saved', async () => {
  const port = await freePort();
  const mobile = access();
  await mobile.set({port, enabled: true});

  // A folder in the file's place, so the write fails.
  const file = join(dir, 'mobile-access.json');
  rmSync(file);
  mkdirSync(file);
  await assert.rejects(mobile.set({enabled: false}));
  assert.equal(mobile.state.enabled, true);
  assert.equal(mobile.state.status, 'on');
  assert.equal((await fetch(`http://127.0.0.1:${port}/`)).status, 200);

  rmSync(file, {recursive: true});
  const {enabled, status} = await mobile.set({enabled: false});
  assert.deepEqual({enabled, status}, {enabled: false, status: 'off'});
  await assert.rejects(fetch(`http://127.0.0.1:${port}/`));
});

test('a port in use is reported, and it starts once the port is free', async () => {
  const {server, port} = await occupy();
  const mobile = access();
  await mobile.set({port, enabled: true});
  assert.equal(mobile.state.status, 'error');
  assert.match(mobile.state.error!, /in use by another app/);

  await new Promise(resolve => server.close(resolve));
  await until(() => mobile.state.status === 'on');
  assert.equal(mobile.state.error, undefined);
});

test('it listens only on this computer or one of its private addresses', async () => {
  const mobile = access();
  await assert.rejects(mobile.set({address: '0.0.0.0'}), /private network/);
  await assert.rejects(mobile.set({address: '8.8.8.8'}), /private network/);
  await mobile.set({address: '100.64.0.7'});
  assert.equal(mobile.state.url, `http://100.64.0.7:${mobile.state.port}`);
});

test('private addresses are recognised, Tailscale first, without public or virtual ones', () => {
  assert.equal(privateKind('100.127.255.255'), 'tailscale');
  assert.equal(privateKind('100.128.0.1'), null);
  assert.equal(privateKind('172.32.0.1'), null);
  assert.equal(privateKind('169.254.1.1'), null);

  const entry = (address: string, internal = false) =>
    ({address, internal, family: 'IPv4'}) as never;

  assert.deepEqual(
    privateAddresses({
      lo0: [entry('127.0.0.1', true)],
      en0: [entry('192.168.1.5'), entry('203.0.113.9')],
      bridge100: [entry('192.168.64.1')],
      utun4: [entry('100.101.102.103')],
    }).map(a => a.address),
    ['100.101.102.103', '192.168.1.5'],
  );
});

test('ten wrong guesses end a code, but not the secret in its link', () => {
  const devices = new DeviceStore(dir);
  const {code, secret} = devices.newPairingCode();
  for (let i = 0; i < 9; i++)
    assert.equal(devices.pair('nope', 'X'), undefined);
  const second = devices.newPairingCode();
  devices.pair('nope', 'X');
  assert.equal(devices.pair(code, 'X'), undefined);
  assert.ok(devices.pair(second.code, 'Typed in'));
  assert.ok(devices.pair(secret, 'Scanned'));
});

test('a call from a phone showing another thread opens that thread first', () => {
  const opened: string[] = [];
  const store = {
    activeThreadId: 'b' as string | null,
    activeProjectId: 'p',
    draftRevision: '1',
  };

  const show = showOnHost(store, {
    callSync: (_: string, [id]: string[]) => {
      opened.push(id!);
      store.activeThreadId = id!;
    },
  } as unknown as Dispatcher);

  show({projectId: 'p', threadId: 'b'});
  assert.deepEqual(opened, []);
  show({projectId: 'p', threadId: 'a'});
  assert.deepEqual(opened, ['a']);

  // A new thread can't be brought back, so its message must not go to the one open now.
  const draft = {projectId: 'p', threadId: null, draftRevision: '1'};
  assert.throws(() => show(draft), /Start the new/);
  store.activeThreadId = null;
  show(draft);
  assert.throws(() => show({...draft, projectId: 'q'}), /Start the new/);
  assert.throws(() => show({...draft, draftRevision: '0'}), /Start the new/);
  assert.throws(() => show({projectId: 'p', threadId: null}), /Start the new/);
});

test("a new thread's message never starts it in the worktree another device has since picked", async t => {
  const host = await createHost({
    env: {...testEnv(join(dir, 'data')), webClientDir: join(dir, 'web')},
    loadCatalog: false,
  });

  const {handlers, context: ctx} = host;
  open.push({close: () => host.dispose()});
  t.mock.method(ctx, 'runtime', () => ({}));
  t.mock.method(ctx, 'startTurn', async () => {});
  await handlers.createProject({
    name: 'App',
    sources: [{kind: 'folder', path: dir}],
  });

  const projectId = ctx.store.activeProjectId!;
  for (const id of ['a', 'b'])
    ctx.store.addWorktree(projectId, {id, createdAt: 0, repos: []});

  const mobile = ctx.mobile!;
  const port = await freePort();
  await mobile.set({port, enabled: true});
  const {code} = mobile.pair();
  const {token} = (await (
    await post(port, '/api/pair', {code, name: 'iPhone'})
  ).json()) as {token: string};

  const phone = <T>(name: string, args: unknown[], viewing?: Viewing) =>
    callRemoteHost<T>({base: `http://127.0.0.1:${port}`, token}, name, args, {
      viewing,
    });

  const message = [{text: 'Hi', attachments: []}];
  const started = await phone<string>('newThread', [projectId, 'a']);
  const {threadId, draftRevision} = await phone<SessionInfo>('getSession', []);
  assert.equal(draftRevision, started);

  // The computer starts one in the other worktree, and the phone doesn't hear of it.
  await handlers.newThread(projectId, 'b');
  const viewing = {projectId, threadId, draftRevision};
  await assert.rejects(phone('sendMessage', message, viewing), /Start the new/);
  assert.equal(ctx.store.threads.length, 0);
  assert.equal(ctx.store.draftWorktreeId, 'b');

  await phone('newThread', [projectId, 'a']);
  await phone('sendMessage', message, viewing);
  assert.deepEqual(
    ctx.store.threads.map(thread => thread.worktreeId),
    ['a'],
  );
});
