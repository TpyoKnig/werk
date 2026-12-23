import {useEffect} from 'react';

import {fillDraft} from '@/features/composer/kept-drafts';
import {host} from '@/lib/host';
import {showNotice} from '@/lib/notify';
import {newThreadKey} from '@/lib/places';

/** A mod asked for a new thread: opens that place's new-thread page with its text in the box, for the user to send. */
export function useModThreadDraft() {
  useEffect(
    () =>
      host.onModThreadDraft(
        ({modName, projectId, worktreeId, placement, prompt}) => {
          const open = async () => {
            await host.newThread(projectId, worktreeId ?? undefined, placement);

            fillDraft(newThreadKey(projectId, worktreeId, placement), prompt);

            showNotice({
              id: 'mod-thread-draft',
              tone: 'info',
              title: `Filled in by the mod “${modName}”`,
              lines: ['Read it, then send it yourself.'],
            });
          };

          void open().catch((err: unknown) =>
            showNotice({
              id: 'mod-thread-draft',
              tone: 'error',
              title: `The mod “${modName}” couldn’t open a new thread`,
              lines: [err instanceof Error ? err.message : String(err)],
            }),
          );
        },
      ),
    [],
  );
}
