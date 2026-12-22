import type {MemoryProposalView} from '@n8n-werk/protocol';
import {useCallback, useEffect, useState} from 'react';

import {host} from '@/lib/host';

/**
 * One memory proposal as the host holds it now, read again whenever memory changes, so a card in a thread agrees
 * with the Memory tab acting on the same proposal. `undefined` while loading; `null` once the host no longer has it.
 */
export function useMemoryProposal(id: string): {
  view: MemoryProposalView | null | undefined;
  refresh: () => void;
} {
  const [state, setState] = useState<{
    id: string;
    view: MemoryProposalView | null;
  }>();

  const [tick, setTick] = useState(0);
  const refresh = useCallback(() => setTick(n => n + 1), []);

  useEffect(() => {
    let live = true;
    const load = () =>
      void host
        .memoryProposal(id)
        .then(view => live && setState({id, view}))
        // Keeps what it showed: a failed read says nothing about the proposal.
        .catch(() => undefined);

    load();
    const off = host.onMemoryChanged(load);
    // A thread moved out of its project changes no memory, but can make the proposal stale.
    window.addEventListener('focus', load);

    return () => {
      live = false;
      off();
      window.removeEventListener('focus', load);
    };
  }, [id, tick]);

  return {view: state?.id === id ? state.view : undefined, refresh};
}
