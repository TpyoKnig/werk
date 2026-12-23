import {isUnlinkedEvent, type TelemetrySuperProperties} from './events.ts';
import {scrubProperties, unlinkProperties} from './scrub.ts';
import type {TelemetryAdapter} from './types.ts';

export type BrowserClient = Pick<
  typeof import('posthog-js').posthog,
  | 'init'
  | 'capture'
  | 'captureException'
  | 'reset'
  | 'register'
  | 'opt_in_capturing'
  | 'opt_out_capturing'
>;

export interface PostHogBrowserAdapterOptions {
  apiKey: string;
  host: string;
  /** Persistent anonymous host ID (e.g. `host_<uuid>`) so desktop installs stay one person across updates. */
  bootstrapDistinctId?: string;
  /** Start opted out until settings confirm opt-in. */
  optOutByDefault?: boolean;
}

/**
 * Properties posthog-js needs to ingest an event. It puts the project key in `token`, and it
 * drops any event whose `token`, `distinct_id` or `$cookieless_mode` a `before_send` function
 * removed. The scrubber would remove `token` (a forbidden key) and redact the `phc_` key itself,
 * so these keep their original values.
 */
const POSTHOG_REQUIRED_PROPERTIES = [
  'token',
  'distinct_id',
  '$cookieless_mode',
] as const;

const IGNORED_BROWSER_EXCEPTION_PATTERNS = [
  /ResizeObserver loop (?:completed with undelivered notifications|limit exceeded)/i,
];

function isIgnoredBrowserExceptionMessage(message: unknown): boolean {
  return (
    typeof message === 'string' &&
    IGNORED_BROWSER_EXCEPTION_PATTERNS.some(pattern => pattern.test(message))
  );
}

function isIgnoredBrowserExceptionEvent(
  properties: Record<string, unknown> | undefined,
): boolean {
  if (!properties) return false;

  if (isIgnoredBrowserExceptionMessage(properties.$exception_message)) {
    return true;
  }

  const list = properties.$exception_list;

  if (Array.isArray(list)) {
    return list.some(
      item =>
        item &&
        typeof item === 'object' &&
        isIgnoredBrowserExceptionMessage((item as {value?: unknown}).value),
    );
  }

  return false;
}

/** Scrubs a posthog-js event's properties, keeping the ones posthog-js needs for ingestion. */
function scrubBrowserEventProperties(
  event: string,
  properties: Record<string, unknown>,
): Record<string, unknown> {
  const scrubbed = scrubProperties(properties);
  // posthog-js adds the registered install ID, its device and session IDs and the URL to every event.
  const clean = isUnlinkedEvent(event) ? unlinkProperties(scrubbed) : scrubbed;

  for (const key of POSTHOG_REQUIRED_PROPERTIES) {
    if (properties[key] !== undefined) clean[key] = properties[key];
  }

  return clean;
}

/**
 * PostHog Browser adapter implementing the provider-agnostic TelemetryAdapter contract.
 * Disables DOM autocapture and session recording so UI text / repo names are never scraped.
 */
export function createPostHogBrowserAdapter(
  options: PostHogBrowserAdapterOptions,
  load: () => Promise<BrowserClient> = async () =>
    (await import('posthog-js')).posthog,
): TelemetryAdapter {
  let client: BrowserClient | undefined;
  let pending: Promise<void> | undefined;
  let enabled = !options.optOutByDefault;
  let optedIn = false;
  let bootstrapDistinctId = options.bootstrapDistinctId;
  let activeDistinctId = options.bootstrapDistinctId;
  let pendingSuperProperties: TelemetrySuperProperties = {};

  const init = (posthog: BrowserClient) => {
    const initialDistinctId = activeDistinctId ?? bootstrapDistinctId;

    posthog.init(options.apiKey, {
      api_host: options.host,
      defaults: '2025-05-24',
      person_profiles: 'never',
      autocapture: false,
      capture_pageview: false,
      capture_pageleave: false,
      capture_exceptions: true,
      disable_session_recording: true,
      disable_surveys: true,
      disable_external_dependency_loading: true,
      persistence: 'localStorage',
      opt_out_capturing_by_default: options.optOutByDefault ?? false,
      ...(initialDistinctId && {
        bootstrap: {
          distinctID: initialDistinctId,
          isIdentifiedID: false,
        },
      }),
      before_send: event => {
        if (!enabled || !event) return null;

        if (
          event.event === '$exception' &&
          isIgnoredBrowserExceptionEvent(event.properties)
        ) {
          return null;
        }

        const cleanProps = event.properties
          ? scrubBrowserEventProperties(event.event, event.properties)
          : {};

        const ingestionToken =
          typeof cleanProps.token === 'string'
            ? cleanProps.token
            : options.apiKey;

        const eventDistinctId =
          typeof cleanProps.distinct_id === 'string' && cleanProps.distinct_id
            ? cleanProps.distinct_id
            : activeDistinctId;

        event.properties = {
          ...cleanProps,
          token: ingestionToken,
          ...(eventDistinctId ? {distinct_id: eventDistinctId} : {}),
          $geoip_disable: true,
          $process_person_profile: false,
        };

        // Never send person properties ($set / $set_once) alongside events.
        delete (event as unknown as Record<string, unknown>).$set;
        delete (event as unknown as Record<string, unknown>).$set_once;

        return event;
      },
    });

    const initialProps: Record<string, unknown> = {
      ...pendingSuperProperties,
      ...(activeDistinctId ? {distinct_id: activeDistinctId} : {}),
    };

    if (Object.keys(initialProps).length > 0) {
      posthog.register(initialProps);
    }
  };

  const start = () => {
    if (client) {
      if (optedIn) client.opt_in_capturing();

      return;
    }

    if (pending) return;
    const request = load()
      .then(posthog => {
        if (pending !== request || !enabled) return;
        init(posthog);
        client = posthog;
        if (optedIn) client.opt_in_capturing();
      })
      .catch(() => {
        if (pending === request) pending = undefined;
      });

    pending = request;
  };

  const run = (action: (posthog: BrowserClient) => void) => {
    if (!enabled) return;

    if (client) {
      action(client);

      return;
    }

    if (!pending) start();
    const request = pending;
    void request
      ?.then(() => {
        if (enabled && request === pending && client) action(client);
      })
      .catch(() => {});
  };

  if (enabled) start();

  return {
    name: 'posthog-browser',

    capture(
      event: string,
      properties: Record<string, unknown>,
      distinctId?: string,
    ): void {
      const payload = distinctId
        ? {...properties, distinct_id: distinctId}
        : properties;

      run(posthog => posthog.capture(event, payload));
    },

    captureException(
      error: Error,
      properties: Record<string, unknown>,
      distinctId?: string,
    ): void {
      if (isIgnoredBrowserExceptionMessage(error.message)) return;
      const payload = distinctId
        ? {...properties, distinct_id: distinctId}
        : properties;

      run(posthog => posthog.captureException(error, payload));
    },

    identify(userId: string): void {
      if (!userId) return;
      // Link events to the same pseudonymous distinct_id without calling
      // posthog.identify() or creating a PostHog person profile.
      activeDistinctId = userId;
      client?.register({distinct_id: userId});
    },

    reset(): void {
      activeDistinctId = bootstrapDistinctId;

      if (bootstrapDistinctId) {
        client?.register({distinct_id: bootstrapDistinctId});
      } else if (client) {
        client.reset();
      } else {
        run(posthog => posthog.reset());
      }
    },

    setSuperProperties(properties: TelemetrySuperProperties): void {
      pendingSuperProperties = {...pendingSuperProperties, ...properties};
      client?.register(pendingSuperProperties as Record<string, unknown>);
    },

    setDefaultDistinctId(distinctId: string): void {
      if (!distinctId) return;
      bootstrapDistinctId = distinctId;

      if (!activeDistinctId) {
        activeDistinctId = distinctId;
        client?.register({distinct_id: distinctId});
      }
    },

    setEnabled(next: boolean): void {
      enabled = next;
      optedIn = next;

      if (next) {
        start();
      } else {
        pending = undefined;
        client?.opt_out_capturing();
      }
    },

    async flush(): Promise<void> {
      await pending;
    },

    async shutdown(): Promise<void> {
      // Nothing to tear down in browser.
    },
  };
}
