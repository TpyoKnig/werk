import type {RunningWork} from '@n8n-werk/protocol/host-api/ipc';
import {useEffect, useState, useSyncExternalStore} from 'react';

import {Badge} from '@/components/ui/badge';
import {Button} from '@/components/ui/button';
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from '@/components/ui/dialog';
import {local as localApi} from '@/lib/host';
import {restartWarning} from '@/lib/restart-copy';

import {
  closeRestartDialog,
  restartDialogWork,
  subscribeRestartDialog,
} from './update-restart';

/** How many threads are named; the rest are counted. */
const NAMED = 4;
/** How often the open dialog looks again, so it doesn't warn about agents that finished meanwhile. */
const REFRESH_MS = 2000;

/** Asks what to do about running agents when the user restarts to update. */
export function UpdateRestartDialog(): React.JSX.Element | null {
  const asked = useSyncExternalStore(subscribeRestartDialog, restartDialogWork);

  return asked === undefined ? null : <RestartDialog asked={asked} />;
}

function RestartDialog({asked}: {asked: RunningWork | null}) {
  const [work, setWork] = useState(asked);
  const local = localApi();

  useEffect(() => {
    if (!local) return;
    let closed = false;

    const timer = setInterval(() => {
      void local.updateRunningWork().then(
        w => {
          if (!closed) setWork(w);
        },
        () => {},
      );
    }, REFRESH_MS);

    return () => {
      closed = true;
      clearInterval(timer);
    };
  }, [local]);

  const {title, lines, canWait} = restartWarning(work);
  const agents = work?.agents ?? [];

  const restart = (when: 'now' | 'idle') => {
    closeRestartDialog();
    void local?.updateInstall(when);
  };

  return (
    <Dialog open onOpenChange={open => !open && closeRestartDialog()}>
      <DialogContent className="sm:max-w-lg">
        <DialogHeader>
          <DialogTitle className="pr-6">{title}</DialogTitle>
          <DialogDescription>{lines.join(' ')}</DialogDescription>
        </DialogHeader>

        {agents.length > 0 && (
          <ul
            aria-label="Working agents"
            className="flex flex-col gap-1.5 rounded-lg border border-hairline bg-floor px-3 py-2.5 type-small text-ink"
          >
            {agents.slice(0, NAMED).map(a => (
              <li key={a.threadId} className="flex min-w-0 items-center gap-2">
                <span className="min-w-0 flex-1 truncate">{a.title}</span>
                {a.waiting && <Badge variant="secondary">Needs you</Badge>}
              </li>
            ))}
            {agents.length > NAMED && (
              <li className="text-muted-ink">
                and {agents.length - NAMED} more
              </li>
            )}
          </ul>
        )}

        <DialogFooter>
          <Button variant="outline" onClick={closeRestartDialog}>
            Cancel
          </Button>
          <Button
            variant={canWait ? 'outline' : 'default'}
            onClick={() => restart('now')}
          >
            Restart now
          </Button>
          {canWait && (
            <Button autoFocus onClick={() => restart('idle')}>
              Restart when agents finish
            </Button>
          )}
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
