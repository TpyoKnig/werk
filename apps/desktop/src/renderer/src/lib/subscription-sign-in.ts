import type {SubscriptionProvider} from '@n8n-werk/protocol';
import type {
  AppSettings,
  ChatGptSignInCompleteResult,
} from '@n8n-werk/protocol/host-api/types';
import {useSyncExternalStore} from 'react';

// Relative, so the Node-side typecheck of the tests can follow it.
import {host, local} from './host';

/** How often the host is asked where a sign-in stands while its `complete…` call is out. */
const CHECK_MS = 2000;

/** Why a `complete…` call failed when the sign-in is still waiting on the host: the same page takes another try. */
export const SIGN_IN_ANSWER_LOST = 'Couldn’t reach the server. Try again.';

/**
 * The answer to a two-step sign-in's `complete…` call. That answer can be lost on the way (a dropped connection, a
 * proxy that gave up waiting, a restarted host), so while the call is out the host is also asked where the sign-in
 * stands, and what it says stands in for the answer. `session` is the sign-in and the page the user was sent to.
 *
 * `signal` is aborted when the sign-in is put away here (canceled, replaced, or its screen left). Nobody waits for the
 * answer then, so the host is no longer asked, which would otherwise go on for as long as it couldn't be reached.
 */
export function completeSignIn(
  session: {sessionId: string; authorizeUrl: string},
  send: () => Promise<ChatGptSignInCompleteResult>,
  signal?: AbortSignal,
): Promise<ChatGptSignInCompleteResult> {
  return new Promise((resolve, reject) => {
    let settled = false;
    let checking = false;
    // The call failed without an answer from the host: only a check can tell whether what it carried arrived.
    let lost = false;

    const settle = (end: () => void) => {
      if (settled) return;
      settled = true;
      clearInterval(timer);
      signal?.removeEventListener('abort', putAway);
      end();
    };

    const putAway = () =>
      settle(() => reject(new Error('The sign-in was canceled.')));

    const check = async () => {
      const state = await host
        .checkSubscriptionSignIn(session.sessionId)
        .catch(() => undefined);

      if (state?.status === 'connected') {
        settle(() => resolve(state));
      } else if (state?.status === 'failed') {
        settle(() => reject(new Error(state.error)));
      } else if (state?.status === 'expired') {
        settle(() =>
          reject(
            new Error(
              'This sign-in request has expired. Start a new connection.',
            ),
          ),
        );
      } else if (state?.status !== 'waiting') {
        // Still finishing, or the host can't be reached: asked again.
      } else if (state.authorizeUrl !== session.authorizeUrl) {
        // ChatGPT asked for a second pass through its page, and the answer that said so was lost.
        settle(() =>
          resolve({
            status: 'retry',
            sessionId: session.sessionId,
            authorizeUrl: state.authorizeUrl,
          }),
        );
      } else if (lost) {
        // What was pasted never arrived.
        settle(() => reject(new Error(SIGN_IN_ANSWER_LOST)));
      }
    };

    // One at a time: a check that hangs isn't piled onto.
    const timer = setInterval(() => {
      if (checking) return;
      checking = true;
      void check().finally(() => (checking = false));
    }, CHECK_MS);

    if (signal?.aborted) {
      putAway();

      return;
    }

    signal?.addEventListener('abort', putAway);

    send().then(
      answer => settle(() => resolve(answer)),
      (err: unknown) => {
        // `fetch` rejects with a TypeError when it can't connect. What was pasted may have arrived all the same.
        if (err instanceof TypeError) lost = true;
        else settle(() => reject(err));
      },
    );
  });
}

/** A Claude sign-in on a remote host, waiting for the code Claude's sign-in page shows. */
export interface ClaudeCodeSignIn {
  sessionId: string;
  authorizeUrl: string;
  /**
   * Resolves once connected. Rejects with the host's reason, which ends the sign-in unless it's
   * `SIGN_IN_ANSWER_LOST`.
   */
  submit(code: string): Promise<void>;
  /** Ends the sign-in: as canceled, or with `reason` when it had already failed. */
  close(reason?: unknown): void;
}

let current: ClaudeCodeSignIn | null = null;
const listeners = new Set<() => void>();

function show(next: ClaudeCodeSignIn | null): void {
  current = next;
  for (const listener of listeners) listener();
}

function subscribe(listener: () => void): () => void {
  listeners.add(listener);

  return () => listeners.delete(listener);
}

/** The Claude sign-in waiting for its code, for the dialog that takes it. */
export const useClaudeCodeSignIn = (): ClaudeCodeSignIn | null =>
  useSyncExternalStore(subscribe, () => current);

/** A cancel still on its way. One arriving after the sign-in that replaces it would end that one instead. */
let canceling: Promise<void> = Promise.resolve();

function cancelClaudeOnHost(): Promise<void> {
  canceling = host.cancelSubscriptionSignIn('anthropic').catch(() => {});

  return canceling;
}

/** The newest Claude sign-in asked for here, until it's canceled. */
let wanted: object | undefined;

/**
 * Signs in to a subscription where `subscriptionSignIn` says `'host'`. On this computer the host opens a browser. A
 * remote host has none to open: it takes the session Claude Code already has there, or gives Claude Code's sign-in page
 * to open here, and a dialog takes the code that page shows.
 */
export async function signInSubscription(
  provider: SubscriptionProvider,
  credentialId?: string,
): Promise<AppSettings> {
  if (provider !== 'anthropic' || local()) {
    return host.signInSubscription(provider, credentialId);
  }

  const attempt = {};
  wanted = attempt;
  await canceling;
  const started = await host.startClaudeSignIn(credentialId);

  // Canceled, or asked for again, while the host was starting it.
  if (wanted !== attempt) {
    // The host may have begun it after the cancel reached it.
    if (!wanted) void cancelClaudeOnHost();
    throw new Error('Claude sign-in was canceled.');
  }

  if (started.status === 'connected') return started.settings;
  window.open(started.authorizeUrl, '_blank', 'noopener,noreferrer');

  return new Promise<AppSettings>((resolve, reject) => {
    const closed = new AbortController();

    const signIn: ClaudeCodeSignIn = {
      sessionId: started.sessionId,
      authorizeUrl: started.authorizeUrl,
      async submit(code) {
        const done = await completeSignIn(
          started,
          async () => ({
            status: 'connected',
            settings: await host.completeClaudeSignIn(started.sessionId, code),
          }),
          closed.signal,
        );

        // Another sign-in's dialog may have taken this one's place by now.
        if (current === signIn) show(null);
        if (done.status === 'connected') resolve(done.settings);
      },
      close(reason) {
        // A code still on its way is no longer waited on.
        closed.abort();
        if (current === signIn) show(null);
        // If this doesn't arrive, the host gives up on the sign-in after a few minutes.
        if (reason === undefined) void cancelClaudeOnHost();
        reject(reason ?? new Error('Claude sign-in was canceled.'));
      },
    };

    show(signIn);
  });
}

/** Cancels the sign-in `signInSubscription` began. */
export async function cancelSubscriptionSignIn(
  provider: SubscriptionProvider,
): Promise<void> {
  if (provider !== 'anthropic' || local()) {
    return host.cancelSubscriptionSignIn(provider);
  }

  wanted = undefined;
  if (current) current.close();
  else await cancelClaudeOnHost();
}
