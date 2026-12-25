import assert from 'node:assert/strict';
import {beforeEach, mock, test} from 'node:test';
import {setImmediate as settle} from 'node:timers/promises';

import type {N8nWerkApi} from '@n8n-werk/protocol/host-api/ipc';

import {remoteHost} from '../src/renderer/src/lib/remote-host.ts';
import type * as SignIn from '../src/renderer/src/lib/subscription-sign-in.ts';

/** What was asked of the host and the browser, in order. */
let calls: string[] = [];
let desktop: Partial<N8nWerkApi> | undefined;
let offered: boolean | undefined = true;
const host: Record<string, unknown> = {
  get capabilities() {
    return {local: Boolean(desktop), subscriptionSignIn: offered};
  },
};

mock.module('../src/renderer/src/lib/host.ts', {
  exports: {host, local: () => desktop},
});

// The dialog's store is all there is to see of a remote sign-in: read it without React.
mock.module('react', {
  exports: {
    useSyncExternalStore: (_subscribe: unknown, get: () => unknown) => get(),
  },
});

const settings = {credentials: []};
let page: {opener: unknown; closed: boolean; url?: string};
let claudeCodeName: typeof SignIn.claudeCodeName;
let disconnectedHint: typeof SignIn.disconnectedHint;
let subscriptions: typeof SignIn.subscriptions;
// Named as a plain function: there is no component here for it to be a hook of.
let shownSignIn: typeof SignIn.useRemoteSignIn;

beforeEach(async () => {
  // Imported once the mocks are in place, which a static import would run ahead of.
  ({
    claudeCodeName,
    disconnectedHint,
    subscriptions,
    useRemoteSignIn: shownSignIn,
  } = await import('../src/renderer/src/lib/subscription-sign-in.ts'));
  calls = [];
  desktop = undefined;
  offered = true;
  page = {opener: {}, closed: false};

  Object.assign(globalThis, {
    window: {
      open: (url: string) => {
        calls.push(`open ${url}`);

        return {
          get opener() {
            return page.opener;
          },
          set opener(value: unknown) {
            page.opener = value;
          },
          location: {replace: (to: string) => (page.url = to)},
          close: () => (page.closed = true),
        };
      },
    },
  });

  Object.assign(host, {
    startSubscriptionSignIn: async (provider: string) => {
      calls.push(`start ${provider}`);

      return {url: 'https://sign.in/1'};
    },
    completeSubscriptionSignIn: async (_provider: string, response: string) => {
      calls.push(`complete ${response}`);

      return {settings};
    },
    checkSubscriptionSignIn: async () => ({url: 'https://sign.in/1'}),
    cancelSubscriptionSignIn: async (provider: string) => {
      calls.push(`cancel ${provider}`);
    },
  });
});

/** Starts a remote sign-in and waits for its dialog. */
async function started() {
  const done = subscriptions()!.signInSubscription('anthropic');
  done.catch(() => {});
  await settle();

  return {done, signIn: shownSignIn()!};
}

test('offers sign-in only where the host does', () => {
  offered = undefined;
  assert.equal(subscriptions(), undefined);
  offered = true;
  assert.ok(subscriptions());
  assert.equal(claudeCodeName(), 'Claude Code on your server');
  assert.match(disconnectedHint(), /on your server/);
  desktop = {};
  assert.equal(claudeCodeName(), 'your local Claude Code CLI');
  assert.match(disconnectedHint(), /on this device/);
});

test('a new sign-in waits for the cancel before it to reach the host', async () => {
  let arrive!: () => void;
  host.cancelSubscriptionSignIn = () =>
    new Promise<void>(resolve => (arrive = resolve));
  (await started()).signIn.cancel();
  calls = [];

  const next = subscriptions()!.signInSubscription('anthropic');
  next.catch(() => {});
  await settle();
  assert.deepEqual(calls, ['open about:blank']);

  arrive();
  await settle();
  assert.deepEqual(calls, ['open about:blank', 'start anthropic']);
  shownSignIn()!.cancel();
  arrive();
});

test("uses the desktop's own sign-in, and cancels through the host", async () => {
  offered = undefined;
  desktop = {signInSubscription: async () => settings as never};
  const api = subscriptions()!;
  assert.equal(api.signInSubscription, desktop.signInSubscription);
  await api.cancelSubscriptionSignIn('openai');
  assert.deepEqual(calls, ['cancel openai']);
});

test('a web client says whether its server connects subscriptions', () => {
  const options = {base: 'http://127.0.0.1:1', onUnauthorized: () => {}};
  const events = mock.method(globalThis, 'fetch', () => new Promise(() => {}));

  try {
    assert.deepEqual(
      remoteHost({...options, subscriptionSignIn: true}).capabilities,
      {local: false, subscriptionSignIn: true},
    );
    assert.deepEqual(remoteHost(options).capabilities, {local: false});
  } finally {
    events.mock.restore();
  }
});

test('opens the sign-in page from the click and finishes with the pasted code', async () => {
  const {done, signIn} = await started();
  // Opened before the host was asked, or the browser would block it.
  assert.deepEqual(calls, ['open about:blank', 'start anthropic']);
  assert.equal(page.url, 'https://sign.in/1');
  assert.equal(page.opener, null);
  assert.equal(signIn.url, 'https://sign.in/1');

  await signIn.submit('code');
  assert.equal(await done, settings);
  assert.equal(shownSignIn(), null);
});

test('closes the blank page when there is nothing to sign in to', async () => {
  host.startSubscriptionSignIn = async () => ({settings});
  assert.equal(
    await subscriptions()!.signInSubscription('anthropic'),
    settings,
  );
  assert.equal(page.closed, true);

  page.closed = false;
  host.startSubscriptionSignIn = async () => {
    throw new Error('refused');
  };
  await assert.rejects(
    subscriptions()!.signInSubscription('anthropic'),
    /refused/,
  );
  assert.equal(page.closed, true);
});

test('a refused code leaves the sign-in open, and a second page replaces the first', async () => {
  const {done, signIn} = await started();
  host.completeSubscriptionSignIn = async () => {
    throw new Error('mistyped');
  };
  await assert.rejects(signIn.submit('x'), /mistyped/);
  assert.equal(shownSignIn(), signIn);

  host.completeSubscriptionSignIn = async () => ({url: 'https://sign.in/2'});
  assert.equal(shownSignIn()!.again, undefined);
  await signIn.submit('y');
  assert.equal(shownSignIn()!.url, 'https://sign.in/2');
  // The new page starts with an empty field, so the dialog has to say why.
  assert.equal(shownSignIn()!.again, true);
  host.completeSubscriptionSignIn = async () => ({settings});
  await shownSignIn()!.submit('z');
  assert.equal(await done, settings);
});

test('checking catches up with what no call was waiting on', async () => {
  const {done, signIn} = await started();
  assert.equal(await signIn.check(), undefined);
  assert.equal(shownSignIn(), signIn);

  host.checkSubscriptionSignIn = async () => ({error: 'expired'});
  assert.equal(await signIn.check(), 'expired');

  host.checkSubscriptionSignIn = async () => ({url: 'https://sign.in/2'});
  await signIn.check();
  assert.equal(shownSignIn()!.url, 'https://sign.in/2');
  assert.equal(shownSignIn()!.again, true);

  host.checkSubscriptionSignIn = async () => ({settings});
  await shownSignIn()!.check();
  assert.equal(await done, settings);
  assert.equal(shownSignIn(), null);
});

test('a submit whose answer never comes is ended by a check that finds the sign-in done', async () => {
  const {done, signIn} = await started();
  host.completeSubscriptionSignIn = () => new Promise(() => {});
  const lost = signIn.submit('code');
  lost.catch(() => {});

  // Still pending on the host: checks see the same page and change nothing.
  assert.equal(await signIn.check(), undefined);
  assert.equal(shownSignIn(), signIn);

  host.checkSubscriptionSignIn = async () => ({settings});
  await signIn.check();
  assert.equal(await done, settings);
  assert.equal(shownSignIn(), null);
});

test('canceling while the host is still starting the sign-in opens no dialog', async () => {
  let answer!: (step: {url: string}) => void;
  host.startSubscriptionSignIn = () =>
    new Promise<{url: string}>(resolve => (answer = resolve));
  const done = subscriptions()!.signInSubscription('anthropic');
  done.catch(() => {});
  await settle();

  await subscriptions()!.cancelSubscriptionSignIn('anthropic');
  answer({url: 'https://sign.in/1'});
  await settle();
  // Before awaiting it: a sign-in that opened a dialog would wait for that.
  assert.equal(shownSignIn(), null);
  await assert.rejects(done, /canceled/);
  assert.equal(page.closed, true);
  // Told again, since the host may have begun it after the first cancel.
  assert.deepEqual(calls, [
    'open about:blank',
    'cancel anthropic',
    'cancel anthropic',
  ]);
});

test('a sign-in that another replaced leaves the newer dialog alone', async () => {
  const first = await started();
  let answer!: (step: {settings: typeof settings}) => void;
  host.completeSubscriptionSignIn = () =>
    new Promise<{settings: typeof settings}>(resolve => (answer = resolve));
  const submitting = first.signIn.submit('code');

  subscriptions()!
    .signInSubscription('openai')
    .catch(() => {});
  await settle();
  const newer = shownSignIn()!;
  assert.equal(newer.provider, 'openai');

  answer({settings});
  await submitting;
  assert.equal(await first.done, settings);
  assert.equal(shownSignIn(), newer);
  newer.cancel();
});

test('canceling from outside the dialog closes it and tells the host', async () => {
  const {done} = await started();
  calls = [];
  await subscriptions()!.cancelSubscriptionSignIn('anthropic');
  await assert.rejects(done, /canceled/);
  assert.equal(shownSignIn(), null);
  assert.deepEqual(calls, ['cancel anthropic']);

  await subscriptions()!.cancelSubscriptionSignIn('openai');
  assert.deepEqual(calls, ['cancel anthropic', 'cancel openai']);
});
