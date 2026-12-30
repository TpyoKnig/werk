import assert from 'node:assert/strict';
import {createHash, randomBytes} from 'node:crypto';
import {mkdirSync, mkdtempSync, rmSync} from 'node:fs';
import type {AddressInfo} from 'node:net';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {after, before, test} from 'node:test';
import {setTimeout as wait} from 'node:timers/promises';

import {
  bootHost,
  type Host,
  passthroughImages,
  plainCipher,
  ServerSql,
} from '@n8n-werk/host';
import {
  API_VERSION_HEADER,
  HOST_API_VERSION,
} from '@n8n-werk/protocol/host-api/wire';
import {LocalSandbox, localBoxes, localSandboxes} from '@n8n-werk/sandbox';

import {type CloudServer, createCloudServer} from '../src/server';

/**
 * One account's computer, which keeps its own threads and syncs them, and two servers of the cloud on one database, over
 * HTTP: a phone may reach either.
 */
const url = process.env.LOOP_TEST_PG_URL;

let dir: string;
const servers: CloudServer[] = [];
const bases: string[] = [];
let token: string;
let laptop: Host;
let gate = Promise.resolve();

let open = () => {};

/** How many times the model was asked to wait since the last `hold`. */
let held = 0;

const usage = {
  inputTokens: {total: 1, noCache: 1, cacheRead: 0, cacheWrite: 0},
  outputTokens: {total: 1, text: 1, reasoning: 0},
};

/** Asks the user for `ask me`, waits for `open` after `please wait`, and else says `done`. */
const model = {
  specificationVersion: 'v4',
  provider: 'fake',
  modelId: 'fake',
  supportedUrls: {},
  doStream: async ({
    prompt,
    abortSignal,
  }: {
    prompt: {role: string; content: unknown}[];
    abortSignal?: AbortSignal;
  }) => {
    const last = prompt.at(-1)!;
    const text = last.role === 'user' ? JSON.stringify(last.content) : '';
    const asks = text.includes('ask me');

    if (text.includes('please wait')) {
      held++;
      await Promise.race([
        gate,
        new Promise((_, reject) => {
          abortSignal?.addEventListener('abort', () =>
            reject(abortSignal.reason),
          );
        }),
      ]);
    }

    return {
      stream: new ReadableStream({
        start(c) {
          if (asks)
            c.enqueue({
              type: 'tool-call',
              toolCallId: randomBytes(4).toString('hex'),
              toolName: 'ask_user',
              input: JSON.stringify({
                questions: [{type: 'confirm', prompt: 'Is red fine?'}],
              }),
            });
          else {
            c.enqueue({type: 'text-start', id: 't'});
            c.enqueue({type: 'text-delta', id: 't', delta: 'done'});
            c.enqueue({type: 'text-end', id: 't'});
          }

          c.enqueue({
            type: 'finish',
            usage,
            finishReason: {unified: asks ? 'tool-calls' : 'stop', raw: 'x'},
          });

          c.close();
        },
      }),
    };
  },
};

const runtime = () =>
  ({
    model,
    sandbox: new LocalSandbox({root: join(dir, 'work'), isolation: 'none'}),
    inputs: {image: true, pdf: false},
    label: 'fake',
  }) as never;

async function signIn(email: string): Promise<string> {
  const verifier = randomBytes(32).toString('base64url');
  const challenge = createHash('sha256').update(verifier).digest('base64url');
  const page = await fetch(
    `${bases[0]}/auth/start?${new URLSearchParams({redirect: '/', challenge, device: 'Test'})}`,
  );

  const state = /name="state" value="([^"]+)"/.exec(await page.text())![1]!;
  const back = await fetch(`${bases[0]}/auth/local`, {
    method: 'POST',
    body: new URLSearchParams({state, email, name: ''}),
    redirect: 'manual',
  });

  const code = new URL(
    back.headers.get('location')!,
    bases[0],
  ).searchParams.get('code');

  const res = await fetch(`${bases[0]}/auth/token`, {
    method: 'POST',
    body: JSON.stringify({code, verifier}),
  });

  return ((await res.json()) as {token: string}).token;
}

/** The phone, through one of the servers. */
const phone = async (at: number, name: string, ...args: unknown[]) => {
  const res = await fetch(`${bases[at]}/api/call`, {
    method: 'POST',
    headers: {
      [API_VERSION_HEADER]: String(HOST_API_VERSION),
      authorization: `Bearer ${token}`,
    },
    body: JSON.stringify({name, args}),
  });

  const body = (await res.json()) as {
    ok: boolean;
    value?: unknown;
    error?: string;
  };

  assert.ok(body.ok, `${name}: ${body.error}`);

  return body.value;
};

async function until(
  check: () => unknown,
  what: string,
  ms = 15_000,
): Promise<void> {
  const deadline = Date.now() + ms;

  while (!(await check())) {
    assert.ok(Date.now() < deadline, `Timed out: ${what}`);
    await wait(20);
  }
}

const accountId = async () =>
  (await servers[0]!.accounts!.directory.authenticate(token))!.accountId;

/** What `server` runs the account's threads with. */
async function cloud(at: number) {
  const {context} = (await servers[at]!.accounts!.hosts.get(await accountId()))
    .host;

  context.runtime = runtime;

  return context;
}

before(async () => {
  if (!url) return;
  const db = `loop_test_${randomBytes(4).toString('hex')}`;
  const admin = new ServerSql(url);
  await admin.exec(`create database ${db}`);
  await admin.close();
  dir = mkdtempSync(join(tmpdir(), 'werk-devices-'));
  mkdirSync(join(dir, 'work'));
  const secretKey = randomBytes(32).toString('base64');

  for (const name of ['one', 'two']) {
    const server = await createCloudServer(
      {
        dataDir: join(dir, name),
        secretKey,
        databaseUrl: url.replace(/\/[^/]*$/, `/${db}`),
        publicUrl: 'http://localhost:1',
      },
      {cloudProvider: localBoxes(join(dir, 'boxes')), loadCatalog: false},
    );

    await new Promise<void>(resolve =>
      server.http.listen(0, '127.0.0.1', resolve),
    );

    servers.push(server);
    bases.push(
      `http://127.0.0.1:${(server.http.address() as AddressInfo).port}`,
    );
  }

  token = await signIn('ada@example.com');
  laptop = await bootHost({
    account: {serverUrl: bases[0]!, token},
    env: {
      dataDir: join(dir, 'laptop'),
      homeDir: join(dir, 'home'),
      cipher: plainCipher,
      sandboxes: localSandboxes('none'),
      images: passthroughImages,
      mcp: 'disabled',
      globalSkills: false,
    },
    loadCatalog: false,
    picksUpThreads: true,
  });

  laptop.context.runtime = runtime;
});

after(async () => {
  if (!url) return;
  await laptop.dispose(500);
  for (const server of servers) await server.close();
  rmSync(dir, {recursive: true, force: true});
});

type Context = Host['context'];

async function newThread(on: Context): Promise<string> {
  const project = on.store.createWorkspace({
    name: 'p',
    sources: [{kind: 'folder', path: join(dir, 'work')}],
  });

  const {id} = on.store.createThread(project.id, 't');
  await on.store.flush();

  return id;
}

const say = (on: Context, id: string, text: string) =>
  on.startTurn(id, {text, attachments: []});

const said = async (on: Context, id: string) =>
  (await on.store.loadThread(id)).events.flatMap(e =>
    e.type === 'turn.started' || e.type === 'turn.steered' ? [e.text] : [],
  );

const hold = () => {
  held = 0;
  gate = new Promise(resolve => {
    open = resolve;
  });
};

test(
  'a turn on the computer reaches the phone, and one from the phone reaches the computer',
  {skip: !url},
  async () => {
    const id = await newThread(laptop.context);
    await say(laptop.context, id, 'from the computer');
    const there = await cloud(0);
    await until(
      async () =>
        !!there.store.thread(id) && (await said(there, id)).length === 1,
      'it reached the cloud',
    );

    await phone(0, 'openThread', id);
    await say(there, id, 'from the phone');
    await until(
      async () => (await said(laptop.context, id)).length === 2,
      'it reached the computer',
    );

    await until(
      async () =>
        (await laptop.context.threads.events(id)).at(-1)?.type ===
        'turn.finished',
      'the computer shows it',
    );
  },
);

test(
  'both work on the thread at once: neither loses its turn',
  {skip: !url},
  async () => {
    const id = await newThread(laptop.context);
    await say(laptop.context, id, 'first');
    const there = await cloud(0);
    await until(
      async () =>
        !!there.store.thread(id) && (await said(there, id)).length === 1,
      'it synced',
    );

    hold();
    await say(there, id, 'please wait');
    await until(() => there.threads.running(id), 'the cloud runs it');
    await say(laptop.context, id, 'meanwhile');
    await until(
      async () => (await said(laptop.context, id)).includes('meanwhile'),
      'the computer ran its own',
    );

    // Long enough for its upload, which the cloud can't take now.
    await wait(4_000);
    assert.ok(there.threads.running(id));
    open();

    for (const on of [laptop.context, there])
      await until(async () => {
        const copies = on.store.threads.filter(t => t.id.startsWith(id));
        const all = await Promise.all(copies.map(t => said(on, t.id)));
        const texts = new Set(all.flat());

        return ['first', 'please wait', 'meanwhile'].every(t => texts.has(t));
      }, 'both turns are kept');
  },
);

test(
  'an answer through another server goes on with the turn',
  {skip: !url},
  async () => {
    const [one, two] = [await cloud(0), await cloud(1)];
    const id = await newThread(one);
    await say(one, id, 'ask me');
    await until(() => one.threads.status(id) === 'waiting', 'it asks');
    await two.syncFromDisk();
    await phone(1, 'openThread', id);
    const request = (await two.threads.events(id)).find(
      e => e.type === 'approval.request',
    );

    assert.ok(request?.type === 'approval.request');
    await phone(1, 'sendToThread', id, {
      type: 'approval.respond',
      requestId: request.requestId,
      decision: 'approve',
    });

    await until(
      async () => (await one.store.runs.run(id))?.state === 'idle',
      'the turn ended',
    );

    assert.equal(await two.threads.lastEnded(id), 'completed');
  },
);

test(
  'a message and a stop through another server reach the running turn',
  {skip: !url},
  async () => {
    const [one, two] = [await cloud(0), await cloud(1)];
    const id = await newThread(one);
    hold();
    await say(one, id, 'please wait');
    await until(() => one.threads.running(id), 'the turn runs');
    // Sooner, the message would be part of what the model is first asked, and `open` would end the turn.
    await until(() => held === 1, 'the model is asked');
    await two.syncFromDisk();
    await say(two, id, 'please wait more');
    open();
    hold();
    await until(
      async () =>
        (await said(one, id)).length === 2 ||
        one.threads.cachedEvents(id).some(e => e.type === 'turn.steered'),
      'the message joined it',
    );

    await until(() => held === 1, 'the model is asked again');
    await phone(1, 'sendToThread', id, {type: 'session.cancel'});
    await until(() => !one.threads.running(id), 'the turn stopped');
    assert.equal(await one.threads.lastEnded(id), 'cancelled');
  },
);

test(
  'an account with a turn running is not put to sleep, though nobody watches',
  {skip: !url},
  async () => {
    const {hosts} = servers[1]!.accounts!;
    const on = await cloud(1);
    const id = await newThread(on);
    const account = await accountId();
    hold();
    await say(on, id, 'please wait');
    await until(() => on.threads.running(id), 'the turn runs');
    const now = Date.now;
    let ahead = 0;
    Date.now = () => now() + ahead;

    try {
      ahead = 24 * 3_600_000;
      assert.deepEqual(await hosts.evictIdle(), []);
      assert.ok(hosts.has(account));
    } finally {
      Date.now = now;
      open();
    }

    await until(() => !on.threads.running(id), 'the turn ended');
  },
);

test(
  'an app from before busy threads is not answered at once about one, so it does not send it again and again',
  {skip: !url},
  async () => {
    const on = await cloud(0);
    const id = await newThread(on);
    await say(on, id, 'first');
    await until(
      async () => (await on.store.runs.run(id))?.state === 'idle',
      'the first turn is over',
    );

    const thread = await on.store.loadThread(id);
    hold();
    await say(on, id, 'please wait');
    await until(() => on.threads.running(id), 'the turn runs');
    const upload = (body: object, ms: number) =>
      fetch(`${bases[0]}/api/sync/threads`, {
        method: 'POST',
        headers: {
          [API_VERSION_HEADER]: String(HOST_API_VERSION),
          authorization: `Bearer ${token}`,
        },
        body: JSON.stringify({
          version: 1,
          mode: 'merge',
          threads: {[id]: {history: thread.history, events: thread.events}},
          ...body,
        }),
        signal: AbortSignal.timeout(ms),
      });

    try {
      const res = await upload({preferIncoming: true, knowsBusy: true}, 5_000);
      const answer = (await res.json()) as {busyIds: string[]};
      assert.deepEqual(answer.busyIds, [id], JSON.stringify(answer));
      await assert.rejects(upload({preferIncoming: true}, 1_500), {
        name: 'TimeoutError',
      });
    } finally {
      open();
    }

    await until(() => !on.threads.running(id), 'the turn ended');
  },
);
