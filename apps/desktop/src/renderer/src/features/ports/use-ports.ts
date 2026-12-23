import type {Place} from '@n8n-werk/protocol/host-api/inputs';
import type {ListeningPort} from '@n8n-werk/protocol/host-api/ports';
import {useCallback, useEffect, useRef, useState, useLayoutEffect} from 'react';

import {local as localApi} from '@/lib/host';

// shortcut: fixed poll interval instead of a shared scanner; fine for a sidebar tab with no other consumer.
const POLL_MS = 5000;

export interface PortsApi {
  ports: ListeningPort[];
  /** Null once the host has answered at least once; the host runs elsewhere or scanning isn't supported here. */
  error: string | null;
  refresh: () => void;
  stop: (port: ListeningPort) => Promise<boolean>;
}

/** Ports listening on this machine, for `place`'s checkout. Polls while `active`, on a local host only. */
export function usePorts(place: Place | null, active: boolean): PortsApi {
  const [state, setState] = useState<{
    place: Place | null;
    ports: ListeningPort[];
    error: string | null;
  }>({place, ports: [], error: null});

  const placeRef = useRef(place);
  useLayoutEffect(() => {
    placeRef.current = place;
  });

  const latest = useRef(0);

  const reload = useCallback(async () => {
    const p = placeRef.current;
    const api = localApi();
    if (!p || !api) return;

    const id = ++latest.current;

    try {
      const next = await api.listPorts(p);
      // A later scan (another checkout) has the say.
      if (id !== latest.current) return;
      setState({place: p, ports: next, error: null});
    } catch (err) {
      if (id === latest.current)
        setState({
          place: p,
          ports: [],
          error: err instanceof Error ? err.message : String(err),
        });
    }
  }, []);

  useEffect(() => {
    if (active) void reload();
  }, [place, active, reload]);

  useEffect(() => {
    if (!active) return undefined;
    const id = setInterval(() => {
      if (!document.hidden) void reload();
    }, POLL_MS);

    const onVisible = () => {
      if (!document.hidden) void reload();
    };

    document.addEventListener('visibilitychange', onVisible);

    return () => {
      clearInterval(id);
      document.removeEventListener('visibilitychange', onVisible);
    };
  }, [active, reload]);

  const stop = useCallback(
    async (port: ListeningPort) => {
      const p = placeRef.current;
      const api = localApi();
      if (!p || !api || port.pid === null) return false;

      const ok = await api.stopPort(p, {pid: port.pid, port: port.port});
      if (ok) void reload();

      return ok;
    },
    [reload],
  );

  const refresh = useCallback(() => {
    void reload();
  }, [reload]);

  const matches = state.place === place;

  return {
    ports: matches ? state.ports : [],
    error: matches ? state.error : null,
    refresh,
    stop,
  };
}
