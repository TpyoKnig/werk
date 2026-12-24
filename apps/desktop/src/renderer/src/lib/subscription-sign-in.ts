import type {SubscriptionProvider} from '@n8n-werk/protocol';
import type {N8nWerkApi} from '@n8n-werk/protocol/host-api/ipc';
import type {AppSettings} from '@n8n-werk/protocol/host-api/types';
import {useSyncExternalStore} from 'react';

// Relative, so the Node-side typecheck of the tests can follow it.
import {host, local} from './host';

/** Signing in to Claude and ChatGPT subscriptions, the same to callers wherever the host runs. */
type SubscriptionApi = Pick<
  N8nWerkApi,
  'subscriptionCliStatus' | 'signInSubscription' | 'cancelSubscriptionSignIn'
>;

/** A sign-in on a remote host, waiting for the user to open `url` and paste back what it gives them. */
export interface RemoteSignIn {
  provider: SubscriptionProvider;
  url: string;
  /** What was pasted last wasn't accepted, and `url` is a new page to go through. */
  again?: boolean;
  /** Rejects with the host's reason, leaving the sign-in open. */
  submit(response: string): Promise<void>;
  /** Catches up with the host. Resolves to why the sign-in failed, if it did; rejects when the host can't be reached. */
  check(): Promise<string | undefined>;
  cancel(): void;
}

let current: RemoteSignIn | null = null;
const listeners = new Set<() => void>();

function show(next: RemoteSignIn | null): void {
  current = next;
  for (const listener of listeners) listener();
}

function subscribe(listener: () => void): () => void {
  listeners.add(listener);

  return () => listeners.delete(listener);
}

export const useRemoteSignIn = (): RemoteSignIn | null =>
  useSyncExternalStore(subscribe, () => current);

/** Cancels still on their way. One arriving after the sign-in that replaces it would end that one instead. */
const canceling = new Map<SubscriptionProvider, Promise<void>>();

function cancelOnHost(provider: SubscriptionProvider): Promise<void> {
  const sent = host.cancelSubscriptionSignIn(provider);
  canceling.set(
    provider,
    sent.catch(() => {}),
  );

  return sent;
}

/** The newest sign-in asked for with each provider, until it's canceled. */
const wanted = new Map<SubscriptionProvider, object>();

const remote: SubscriptionApi = {
  subscriptionCliStatus: async () => null,
  async signInSubscription(provider, credentialId) {
    const attempt = {};
    wanted.set(provider, attempt);
    // Opened within the click, since browsers block a page opened once the host has answered.
    const page = window.open('about:blank', '_blank');
    await canceling.get(provider);
    const step = await host
      .startSubscriptionSignIn(provider, credentialId)
      .catch((err: unknown) => {
        page?.close();
        throw err;
      });

    if ('settings' in step) {
      page?.close();

      return step.settings;
    }

    // Canceled, or asked for again, while the host was starting it.
    if (wanted.get(provider) !== attempt) {
      page?.close();
      // The host may have begun it after the cancel reached it.
      if (!wanted.has(provider)) cancelOnHost(provider).catch(() => {});
      throw new Error('Sign-in was canceled.');
    }

    if (page) {
      page.opener = null;
      page.location.replace(step.url);
    }

    return new Promise<AppSettings>((resolve, reject) => {
      // This sign-in's dialog. Another's may have taken its place by the time the host answers it.
      let shown: RemoteSignIn | undefined;

      const close = (): void => {
        if (current === shown) show(null);
      };

      const open = (url: string, again?: boolean): void => {
        if (shown && current !== shown) return;
        shown = {
          provider,
          url,
          again,
          async submit(response) {
            const next = await host.completeSubscriptionSignIn(
              provider,
              response,
            );

            // ChatGPT can ask for a second pass through its page.
            if ('url' in next) return open(next.url, true);
            close();
            resolve(next.settings);
          },
          async check() {
            const now = await host.checkSubscriptionSignIn(provider);
            if ('error' in now) return now.error;

            if ('url' in now) {
              if (now.url !== url) open(now.url, true);

              return;
            }

            close();
            resolve(now.settings);
          },
          cancel() {
            close();
            // If this doesn't arrive, the host gives up on the sign-in after a few minutes.
            cancelOnHost(provider).catch(() => {});
            reject(new Error('Sign-in was canceled.'));
          },
        };
        show(shown);
      };

      open(step.url);
    });
  },
  async cancelSubscriptionSignIn(provider) {
    wanted.delete(provider);
    if (current?.provider === provider) current.cancel();
    else await cancelOnHost(provider);
  },
};

/** Subscription sign-in on this host; undefined where it isn't offered, so what's built on it hides. */
export function subscriptions(): SubscriptionApi | undefined {
  const desktop = local();

  if (desktop) {
    return {
      subscriptionCliStatus: desktop.subscriptionCliStatus,
      signInSubscription: desktop.signInSubscription,
      cancelSubscriptionSignIn: host.cancelSubscriptionSignIn,
    };
  }

  return host.capabilities?.subscriptionSignIn ? remote : undefined;
}

/** Whose Claude Code a Claude subscription runs through, for use mid-sentence. */
export const claudeCodeName = (): string =>
  local() ? 'your local Claude Code CLI' : 'Claude Code on your server';

/** What a subscription connection says when it has no sign-in to run with and can get one here. */
export const disconnectedHint = (): string =>
  local()
    ? 'Not connected on this device. Reconnect to use this subscription here.'
    : 'Not connected on your server. Reconnect to use this subscription.';
