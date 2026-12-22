import type {ModsView, ModStatus} from '@n8n-werk/protocol/host-api/mods';
import {useEffect} from 'react';

import {useLatest} from '@/lib/hooks';
import {host} from '@/lib/host';
import {dismissNotice, showNotice} from '@/lib/notify';

/** Says so when a working mod is turned off because it kept failing, since its panels and badges just vanish. */
export function useModNotices(
  enabled: boolean,
  onReview: (modId: string) => void,
): void {
  const review = useLatest(onReview);

  useEffect(() => {
    if (!enabled) return;
    let live = true;
    let seen: Map<string, ModStatus> | null = null;

    const check = (view: ModsView) => {
      if (!live) return;

      for (const mod of view.mods) {
        const id = `mod-stopped:${mod.id}`;
        const before = seen?.get(mod.id);

        if (before === 'active' && mod.status === 'error') {
          showNotice({
            id,
            sticky: true,
            tone: 'warning',
            title: `${mod.name} was turned off`,
            lines: ['It kept failing. The rest of the app is not affected.'],
            actions: [
              {
                label: 'Review',
                primary: true,
                onClick: () => {
                  dismissNotice(id);
                  review.current(mod.id);
                },
              },
            ],
          });
        } else if (before === 'error' && mod.status !== 'error') {
          dismissNotice(id);
        }
      }

      seen = new Map(view.mods.map(mod => [mod.id, mod.status]));
    };

    const sync = () =>
      void host
        .modsList()
        .then(check)
        .catch(() => {
          // Host may not be ready yet; the next change will sync.
        });

    sync();
    const off = host.onModsChanged(sync);

    return () => {
      live = false;
      off();
    };
  }, [enabled, review]);
}
