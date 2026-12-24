import {
  FEATURE_FLAGS,
  FeatureFlagId,
  type FeatureFlags,
} from '@n8n-werk/protocol';
import {useCallback, useSyncExternalStore} from 'react';

import {host} from '../../lib/host';

export {FEATURE_FLAGS, type FeatureFlagId};

/**
 * Which features still being built are on, as the host resolves them (in `@n8n-werk/protocol`'s registry). The host
 * keeps them, so it refuses what's off rather than the window only hiding it; the dev build starts with all of them
 * on. Every window shares one copy, read once and kept current as settings change.
 */
let flags: FeatureFlags | null = null;
/** What the host last said, which a refused switch goes back to: what's shown may be another switch not yet answered. */
let confirmed: FeatureFlags | null = null;
const listeners = new Set<() => void>();
let stop: (() => void) | undefined;

function apply(next: FeatureFlags | undefined) {
  if (!next) return;
  if (flags && FeatureFlagId.options.every(id => flags![id] === next[id]))
    return;
  flags = next;
  listeners.forEach(l => l());
}

function fromHost(next: FeatureFlags | undefined) {
  if (next) confirmed = next;
  apply(next);
}

function subscribe(listener: () => void) {
  listeners.add(listener);

  // Reading starts with the first component that asks, after the host (or a preview's mock) is in place.
  if (!stop) {
    stop = host.onSettingsChanged(s => fromHost(s.featureFlags));
    void host.getSettings().then(s => fromHost(s.featureFlags));
  }

  return () => {
    listeners.delete(listener);

    if (!listeners.size) {
      stop?.();
      stop = undefined;
    }
  };
}

/** Before the host has answered, every flag reads off: something still being built never flashes into view. */
const snapshot = () => flags;

/** Rejects with the host's reason when it refuses, with the switch put back. */
function setFlag(id: FeatureFlagId, on: boolean): Promise<void> {
  // Shown at once; the host's settings event confirms it.
  if (flags) apply({...flags, [id]: on});

  return host.updateSettings({featureFlags: {[id]: on}}).then(
    s => fromHost(s.featureFlags),
    (err: unknown) => {
      if (flags) apply({...flags, [id]: confirmed?.[id] ?? false});
      throw err;
    },
  );
}

/** Which flags are on, and a way to change one. */
export function useFeatureFlags() {
  const current = useSyncExternalStore(subscribe, snapshot);
  const enabled = useCallback(
    (id: FeatureFlagId) => current?.[id] ?? false,
    [current],
  );

  return {enabled, set: setFlag};
}

export function useFeatureFlag(id: FeatureFlagId): boolean {
  return useFeatureFlags().enabled(id);
}
