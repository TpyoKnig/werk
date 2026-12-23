import type {ChecksView} from '@n8n-werk/protocol/host-api/checks';
import type {Place} from '@n8n-werk/protocol/host-api/inputs';
import {useCallback, useEffect, useRef, useState, useLayoutEffect} from 'react';

import {host} from '@/lib/host';

import {saveChecks, savedChecks} from './checks-pure';

/** Electron prefixes errors thrown in main; the message after it is the one meant for the user. */
const cleanError = (err: unknown) =>
  (err instanceof Error ? err.message : String(err)).replace(
    /^Error invoking remote method '[^']+': (Error: )?/,
    '',
  );

/** How often the tab polls its pull request and checks while it's in front. */
const POLL_MS = 15_000;

const checkoutOf = (place: Place) =>
  `${place.projectId}:${place.worktreeId ?? ''}:${place.placement ?? ''}`;

export interface ChecksApi {
  view: ChecksView | null;
  /** Why the last read failed, while there's no view to show; it's tried again on the next poll. */
  loadError: string | null;
  busy: boolean;
  error: string | null;
  reload: () => Promise<void>;
  /** Runs a change in main that answers with the refreshed view; its error is kept to show. */
  act: (fn: (place: Place) => Promise<ChecksView>) => Promise<boolean>;
}

/**
 * The checkout's pull request, checks and review threads. Read when the place changes or the tab comes to front, kept
 * fresh by polling while it stays in front, and on the window regaining focus.
 */
export function useChecks(place: Place | null, active: boolean): ChecksApi {
  const key = place ? checkoutOf(place) : null;
  const [entry, setEntry] = useState<{
    key: string | null;
    view: ChecksView | null;
  }>(() => ({key, view: savedChecks(key)}));

  const [loadErrorState, setLoadErrorState] = useState<{
    key: string | null;
    message: string | null;
  }>({key: null, message: null});

  const [busy, setBusy] = useState(false);
  const [errorState, setErrorState] = useState<{
    key: string | null;
    active: boolean;
    message: string | null;
  }>({key: null, active: false, message: null});

  // Derive synchronously so switching checkouts never flashes the previous checkout's view for a frame.
  const view = entry.key === key ? entry.view : savedChecks(key);
  const loadError = loadErrorState.key === key ? loadErrorState.message : null;
  const error =
    errorState.key === key && errorState.active === active
      ? errorState.message
      : null;

  const latest = useRef(0);
  const placeRef = useRef(place);
  useLayoutEffect(() => {
    placeRef.current = place;
  });

  const reload = useCallback(async () => {
    const p = placeRef.current;
    const id = ++latest.current;

    if (!p) {
      setEntry({key: null, view: null});

      return;
    }

    const pKey = checkoutOf(p);

    try {
      const next = await host.getChecks(p);
      saveChecks(pKey, next);
      if (id !== latest.current) return;
      setEntry({key: pKey, view: next});
      setLoadErrorState({key: pKey, message: null});
    } catch (err) {
      if (id === latest.current)
        setLoadErrorState({key: pKey, message: cleanError(err)});
    }
  }, []);

  useEffect(() => {
    if (active) void reload();
  }, [key, active, reload]);

  useEffect(() => {
    if (!active) return undefined;
    const id = setInterval(() => {
      if (!document.hidden) void reload();
    }, POLL_MS);

    return () => clearInterval(id);
  }, [active, reload]);

  useEffect(() => {
    if (!active) return undefined;
    const onFocus = () => void reload();
    window.addEventListener('focus', onFocus);

    return () => window.removeEventListener('focus', onFocus);
  }, [active, reload]);

  const act = useCallback(
    async (fn: (place: Place) => Promise<ChecksView>) => {
      const p = placeRef.current;
      if (!p) return false;
      setBusy(true);
      setErrorState({key, active, message: null});

      try {
        const next = await fn(p);
        const pKey = checkoutOf(p);
        saveChecks(pKey, next);
        // Another checkout opened meanwhile: its own view stands.
        if (placeRef.current !== p) return true;
        ++latest.current;
        setEntry({key: pKey, view: next});

        return true;
      } catch (err) {
        setErrorState({key, active, message: cleanError(err)});

        return false;
      } finally {
        setBusy(false);
      }
    },
    [key, active],
  );

  return {view, loadError, busy, error, reload, act};
}
