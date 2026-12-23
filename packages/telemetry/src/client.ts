import {
  isUnlinkedEvent,
  type TelemetryErrorContext,
  type TelemetryEventMap,
  type TelemetryEventName,
  type TelemetrySuperProperties,
} from './events.ts';
import {scrubError, scrubProperties, unlinkProperties} from './scrub.ts';
import {
  NoopTelemetryAdapter,
  type TelemetryAdapter,
  type TelemetryCaptureOptions,
  type TelemetryClient,
} from './types.ts';

const UUID = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i;

export interface TelemetryClientOptions {
  adapter: TelemetryAdapter;
  enabled?: boolean;
  superProperties?: TelemetrySuperProperties;
  defaultDistinctId?: string;
}

export function createTelemetryClient(
  options: TelemetryClientOptions,
): TelemetryClient {
  const {adapter} = options;
  const isNoop = adapter instanceof NoopTelemetryAdapter;
  let enabled = isNoop ? false : (options.enabled ?? true);
  let superProperties: TelemetrySuperProperties = {
    ...options.superProperties,
  };

  let anonymousDistinctId = options.defaultDistinctId;
  let identifiedDistinctId: string | undefined;

  const resolveDistinctId = (override?: string): string | undefined =>
    override ?? identifiedDistinctId ?? anonymousDistinctId;

  try {
    adapter.setSuperProperties(superProperties);
    adapter.setEnabled(enabled);
  } catch {
    // Ignore init errors.
  }

  return {
    track<E extends TelemetryEventName>(
      event: E,
      properties: TelemetryEventMap[E],
      captureOptions?: TelemetryCaptureOptions,
    ): void {
      if (!enabled) return;

      try {
        const merged = scrubProperties({
          ...superProperties,
          ...(properties as Record<string, unknown>),
        });

        if (isUnlinkedEvent(event)) {
          // Without an ID of its own it would go out under the install's or account's.
          const flowId = captureOptions?.distinctId;
          if (!flowId || !UUID.test(flowId)) return;
          adapter.capture(event, unlinkProperties(merged), flowId);

          return;
        }

        adapter.capture(
          event,
          merged,
          resolveDistinctId(captureOptions?.distinctId),
        );
      } catch {
        // Telemetry must never crash the app.
      }
    },

    captureError(
      error: unknown,
      context: TelemetryErrorContext,
      captureOptions?: TelemetryCaptureOptions,
    ): void {
      if (!enabled) return;

      try {
        const safeError = scrubError(error);
        const merged = scrubProperties({
          ...superProperties,
          ...(context as unknown as Record<string, unknown>),
        });

        adapter.captureException(
          safeError,
          merged,
          resolveDistinctId(captureOptions?.distinctId),
        );
      } catch {
        // Telemetry must never crash the app.
      }
    },

    identify(userId: string): void {
      if (!enabled || !userId) return;
      identifiedDistinctId = userId;

      try {
        adapter.identify(userId);
      } catch {
        // Ignore adapter errors.
      }
    },

    reset(): void {
      identifiedDistinctId = undefined;

      try {
        adapter.reset();
      } catch {
        // Ignore adapter errors.
      }
    },

    setSuperProperties(properties: TelemetrySuperProperties): void {
      superProperties = {...superProperties, ...properties};

      try {
        adapter.setSuperProperties(superProperties);
      } catch {
        // Ignore adapter errors.
      }
    },

    setEnabled(next: boolean): void {
      if (isNoop) return;
      enabled = next;

      try {
        adapter.setEnabled(next);
      } catch {
        // Ignore adapter errors.
      }
    },

    isEnabled(): boolean {
      return enabled;
    },

    setDefaultDistinctId(distinctId: string): void {
      anonymousDistinctId = distinctId;

      try {
        adapter.setDefaultDistinctId?.(distinctId);
      } catch {
        // Ignore adapter errors.
      }
    },

    async flush(): Promise<void> {
      try {
        await adapter.flush();
      } catch {
        // Ignore adapter errors.
      }
    },

    async shutdown(): Promise<void> {
      try {
        await adapter.shutdown();
      } catch {
        // Ignore adapter errors.
      }
    },
  };
}

export interface ScopedTelemetryClientOptions {
  distinctId: string;
  enabled?: boolean;
  superProperties?: TelemetrySuperProperties;
}

/**
 * Per-tenant/per-account telemetry view over a shared process-wide client.
 * Isolates `setEnabled`, `setDefaultDistinctId`, `setSuperProperties`,
 * `reset`, and `shutdown` so one tenant opting out or shutting down never
 * affects others.
 */
export function createScopedTelemetryClient(
  base: TelemetryClient,
  options: ScopedTelemetryClientOptions,
): TelemetryClient {
  let scopedEnabled = options.enabled ?? true;
  let scopedDistinctId = options.distinctId;
  let scopedSuperProperties: TelemetrySuperProperties = {
    ...options.superProperties,
  };

  return {
    track(event, properties, captureOptions) {
      if (!scopedEnabled || !base.isEnabled()) return;
      base.track(
        event,
        {...scopedSuperProperties, ...properties} as typeof properties,
        {
          distinctId: captureOptions?.distinctId ?? scopedDistinctId,
        },
      );
    },

    captureError(error, context, captureOptions) {
      if (!scopedEnabled || !base.isEnabled()) return;
      base.captureError(
        error,
        {...scopedSuperProperties, ...context},
        {
          distinctId: captureOptions?.distinctId ?? scopedDistinctId,
        },
      );
    },

    identify(userId) {
      if (!userId) return;
      scopedDistinctId = userId;
    },

    reset() {
      scopedDistinctId = options.distinctId;
    },

    setSuperProperties(properties) {
      scopedSuperProperties = {...scopedSuperProperties, ...properties};
    },

    setEnabled(next) {
      scopedEnabled = next;
    },

    isEnabled() {
      return scopedEnabled && base.isEnabled();
    },

    setDefaultDistinctId(distinctId) {
      scopedDistinctId = distinctId;
    },

    async flush() {
      await base.flush();
    },

    async shutdown() {
      // Never shut down the shared process-wide base client from a tenant scope.
    },
  };
}

/** Shared immutable no-op client used as default in tests and unconfigured runtimes. */
export const noopTelemetry: TelemetryClient = {
  track() {},
  captureError() {},
  identify() {},
  reset() {},
  setSuperProperties() {},
  setEnabled() {},
  isEnabled: () => false,
  setDefaultDistinctId() {},
  async flush() {},
  async shutdown() {},
};
