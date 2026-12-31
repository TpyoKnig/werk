import assert from 'node:assert/strict';
import {beforeEach, mock, test} from 'node:test';
import {setImmediate as settle} from 'node:timers/promises';

import type {N8nWerkApi} from '@n8n-werk/protocol/host-api/ipc';
import type {
  ChatGptSignInCompleteResult,
  SubscriptionSignInState,
} from '@n8n-werk/protocol/host-api/types';

import type * as SignIn from '../src/renderer/src/lib/subscription-sign-in.ts';

/** What was asked of the host and the browser, in order. */
let calls: string[] = [];
let desktop: Partial<N8nWerkApi> | undefined;
const host: Record<string, unknown> = {};

mock.module('../src/renderer/src/lib/host.ts', {
  exports: {host, local: () => desktop},
});

// The dialog's store is all there is to see of a Claude sign-in: read it without React.
mock.module('react', {
  exports: {
    useSyncExternalStore: (_subscribe: unknown, get: () => unknown) => get(),
  },
});

const settings = {credentials: []} as never;
const page = {sessionId: 's1', authorizeUrl: 'https://sign.in/1'};
let completeSignIn: typeof SignIn.completeSignIn;
let signInSubscription: typeof SignIn.signInSubscription;
let cancelSubscriptionSignIn: typeof SignIn.cancelSubscriptionSignIn;
let answerLost: string;
// Named as a plain function: there is no component here for it to be a hook of.
let shownSignIn: typeof SignIn.useClaudeCodeSignIn;
/** Where the host says the sign-in stands; a function that throws stands for a host out of reach. */
let state: () => SubscriptionSignInState;

beforeEach(async () => {
  // Imported once the mocks are in place, which a static import would run ahead of.
  ({
    completeSignIn,
    signInSubscription,
    cancelSubscriptionSignIn,
    SIGN_IN_ANSWER_LOST: answerLost,
    useClaudeCodeSignIn: shownSignIn,
  } = await import('../src/renderer/src/lib/subscription-sign-in.ts'));

  calls = [];
  desktop = undefined;
  state = () => ({status: 'completing'});

  Object.assign(globalThis, {
    window: {open: (url: string) => calls.push(`open ${url}`)},
  });

  Object.assign(host, {
    startClaudeSignIn: async () => {
      calls.push('start');

      return {status: 'code', ...page};
    },
    completeClaudeSignIn: async (_sessionId: string, code: string) => {
      calls.push(`complete ${code}`);

      return settings;
    },
    checkSubscriptionSignIn: async () => state(),
    cancelSubscriptionSignIn: async (provider: string) => {
      calls.push(`cancel ${provider}`);
    },
  });
});

/** A `complete…` call that is out, with the checks that run beside it under the test's clock. */
function sent(
  send: () => Promise<ChatGptSignInCompleteResult>,
  signal?: AbortSignal,
) {
  mock.timers.enable({apis: ['setInterval']});
  const done = completeSignIn(page, send, signal);
  done.catch(() => {});

  return {
    done,
    /** Lets one check run and be answered. */
    async check() {
      mock.timers.tick(2000);
      await settle();
    },
    stop: () => mock.timers.reset(),
  };
}

const never = () => new Promise<never>(() => {});

const unreachable = async (): Promise<never> => {
  throw new TypeError('Failed to fetch');
};

test('an answer that arrives is the answer, and a refusal is not waited on', async () => {
  const answered = sent(async () => ({status: 'connected', settings}));
  assert.deepEqual(await answered.done, {status: 'connected', settings});
  answered.stop();

  const refused = sent(async () => {
    throw new Error('mistyped');
  });

  await assert.rejects(refused.done, /mistyped/);
  refused.stop();
});

test('an answer that never comes is made up for by what the host says of the sign-in', async () => {
  for (const send of [never, unreachable]) {
    const connected = sent(send);
    // Still finishing on the host: nothing to tell yet.
    await connected.check();
    state = () => ({status: 'connected', settings});
    await connected.check();
    assert.deepEqual(await connected.done, {status: 'connected', settings});
    connected.stop();

    state = () => ({status: 'completing'});
    const failed = sent(send);
    state = () => ({status: 'failed', error: 'OpenAI said no'});
    await failed.check();
    await assert.rejects(failed.done, /OpenAI said no/);
    failed.stop();

    // The host restarted, and knows of no sign-in.
    const expired = sent(send);
    state = () => ({status: 'expired'});
    await expired.check();
    await assert.rejects(expired.done, /expired/);
    expired.stop();

    // ChatGPT asked for a second pass through its page.
    const again = sent(send);
    state = () => ({status: 'waiting', authorizeUrl: 'https://sign.in/2'});
    await again.check();
    assert.deepEqual(await again.done, {
      status: 'retry',
      sessionId: page.sessionId,
      authorizeUrl: 'https://sign.in/2',
    });

    again.stop();
    state = () => ({status: 'completing'});
  }
});

test('a host out of reach is asked again, and what never arrived can be sent again', async () => {
  const lost = sent(unreachable);

  state = () => {
    throw new TypeError('Failed to fetch');
  };

  await lost.check();
  // Back, and still waiting on the same page: what was pasted didn't get there.
  state = () => ({status: 'waiting', authorizeUrl: page.authorizeUrl});
  await lost.check();
  await assert.rejects(lost.done, new RegExp(answerLost));
  lost.stop();

  // A call that is still out may yet arrive: the same page isn't taken for a loss.
  let answer!: (result: ChatGptSignInCompleteResult) => void;
  const slow = sent(
    () => new Promise<ChatGptSignInCompleteResult>(r => (answer = r)),
  );

  await slow.check();
  answer({status: 'connected', settings});
  assert.deepEqual(await slow.done, {status: 'connected', settings});
  slow.stop();
});

/** Has the host out of reach, and counts how often it's asked where the sign-in stands. */
function unreachableHost() {
  const asked = {times: 0};

  state = () => {
    asked.times += 1;
    throw new TypeError('Failed to fetch');
  };

  return asked;
}

test('a sign-in put away while its answer is out stops asking a host that can’t be reached', async () => {
  const asked = unreachableHost();
  const putAway = new AbortController();
  const lost = sent(unreachable, putAway.signal);
  await lost.check();
  assert.equal(asked.times, 1);

  putAway.abort();
  await lost.check();
  await lost.check();
  assert.equal(asked.times, 1);
  await assert.rejects(lost.done, /canceled/);
  lost.stop();

  // Put away before it was sent: nothing goes out at all.
  let sends = 0;
  const late = sent(async () => {
    sends += 1;

    return {status: 'connected', settings};
  }, putAway.signal);

  await assert.rejects(late.done, /canceled/);
  await late.check();
  assert.deepEqual([sends, asked.times], [0, 1]);
  late.stop();
});

/** Starts a Claude sign-in on a remote host and waits for its dialog. */
async function started() {
  const done = signInSubscription('anthropic');
  done.catch(() => {});
  await settle();

  return {done, signIn: shownSignIn()!};
}

test("uses the desktop's own sign-in on this computer, and for ChatGPT", async () => {
  host.signInSubscription = async (provider: string) => {
    calls.push(`sign in ${provider}`);

    return settings;
  };

  assert.equal(await signInSubscription('openai'), settings);
  await cancelSubscriptionSignIn('openai');
  desktop = {};
  assert.equal(await signInSubscription('anthropic'), settings);
  await cancelSubscriptionSignIn('anthropic');
  assert.deepEqual(calls, [
    'sign in openai',
    'cancel openai',
    'sign in anthropic',
    'cancel anthropic',
  ]);

  assert.equal(shownSignIn(), null);
});

test('a remote host that Claude Code is signed in on connects with no dialog', async () => {
  host.startClaudeSignIn = async () => ({status: 'connected', settings});
  assert.equal(await signInSubscription('anthropic'), settings);
  assert.equal(shownSignIn(), null);
  assert.deepEqual(calls, []);
});

test('opens Claude’s sign-in page and finishes with the pasted code', async () => {
  const {done, signIn} = await started();
  assert.deepEqual(calls, ['start', 'open https://sign.in/1']);
  assert.equal(signIn.authorizeUrl, 'https://sign.in/1');

  await signIn.submit('code');
  assert.equal(await done, settings);
  assert.equal(shownSignIn(), null);
  assert.deepEqual(calls.slice(2), ['complete code']);
});

test('a refused code ends the sign-in with the host’s reason once its dialog is closed', async () => {
  const {done, signIn} = await started();
  const refused = new Error('Claude didn’t accept that code.');

  host.completeClaudeSignIn = async () => {
    throw refused;
  };

  await assert.rejects(signIn.submit('x'), refused);
  // Left open to show why.
  assert.equal(shownSignIn(), signIn);
  calls = [];
  signIn.close(refused);
  await assert.rejects(done, refused);
  assert.equal(shownSignIn(), null);
  // The host ended it already.
  assert.deepEqual(calls, []);
});

test('canceling closes the dialog and tells the host', async () => {
  const {done, signIn} = await started();
  calls = [];
  signIn.close();
  await assert.rejects(done, /canceled/);
  assert.equal(shownSignIn(), null);
  assert.deepEqual(calls, ['cancel anthropic']);

  const outside = await started();
  calls = [];
  await cancelSubscriptionSignIn('anthropic');
  await assert.rejects(outside.done, /canceled/);
  assert.equal(shownSignIn(), null);
  assert.deepEqual(calls, ['cancel anthropic']);
});

test('closing the dialog while a code is on its way stops asking the host about it', async () => {
  const {done, signIn} = await started();
  host.completeClaudeSignIn = unreachable;
  const asked = unreachableHost();
  mock.timers.enable({apis: ['setInterval']});

  try {
    const submitted = signIn.submit('code');
    submitted.catch(() => {});
    mock.timers.tick(2000);
    await settle();
    assert.equal(asked.times, 1);

    signIn.close();
    mock.timers.tick(2000);
    await settle();
    assert.equal(asked.times, 1);
    await assert.rejects(submitted, /canceled/);
    await assert.rejects(done, /canceled/);
  } finally {
    mock.timers.reset();
  }
});

test('canceling while the host is still starting the sign-in opens no dialog', async () => {
  let answer!: (start: {status: 'code'} & typeof page) => void;
  host.startClaudeSignIn = () =>
    new Promise<{status: 'code'} & typeof page>(r => (answer = r));

  const done = signInSubscription('anthropic');
  done.catch(() => {});
  await settle();

  await cancelSubscriptionSignIn('anthropic');
  answer({status: 'code', ...page});
  await assert.rejects(done, /canceled/);
  assert.equal(shownSignIn(), null);
  // Told again, since the host may have begun it after the first cancel.
  assert.deepEqual(calls, ['cancel anthropic', 'cancel anthropic']);
});

test('a new sign-in waits for the cancel before it to reach the host', async () => {
  let arrive!: () => void;
  host.cancelSubscriptionSignIn = () =>
    new Promise<void>(resolve => (arrive = resolve));

  (await started()).signIn.close();
  calls = [];

  const next = signInSubscription('anthropic');
  next.catch(() => {});
  await settle();
  assert.deepEqual(calls, []);

  arrive();
  await settle();
  assert.deepEqual(calls, ['start', 'open https://sign.in/1']);
  shownSignIn()!.close();
  arrive();
});
