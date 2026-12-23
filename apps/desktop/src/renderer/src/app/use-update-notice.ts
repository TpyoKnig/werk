import type {LocalApi, UpdateState} from '@n8n-werk/protocol/host-api/ipc';
import {useEffect} from 'react';

import {useLatest} from '@/lib/hooks';
import {dismissNotice, showNotice} from '@/lib/notify';
import {restartProgress} from '@/lib/restart-copy';

const NOTICE = 'update-ready';

/** The version whose update notice was shown, so it shows once. */
let updateOffered: string | undefined;

/**
 * A downloaded update offers a restart in a notice that stays until dismissed, once per version, so the 30-minute
 * checks don't bring a dismissed one back. A restart that waits for agents takes the notice over, to follow it or call it
 * off; dismissed, it only comes back for the last seconds before the restart.
 */
export function useUpdateNotice(
  local: LocalApi | undefined,
  onReleaseNotes: () => void,
) {
  const releaseNotes = useLatest(onReleaseNotes);

  useEffect(() => {
    if (!local) return;

    /** What the notice showed of the waiting restart; undefined when there's none. */
    let following: 'waiting' | 'soon' | undefined;
    let hidden = false;

    const follow = (restart: NonNullable<UpdateState['restart']>) => {
      const phase = restart.at === undefined ? 'waiting' : 'soon';
      if (phase !== following && (phase === 'soon' || !following))
        hidden = false;
      following = phase;
      if (hidden) return;
      const {title, detail} = restartProgress(restart);
      showNotice({
        id: NOTICE,
        sticky: true,
        tone: 'busy',
        title,
        lines: detail ? [detail] : [],
        actions: [
          {
            label: 'Cancel restart',
            onClick: () => void local.updateCancelRestart(),
          },
          {
            label: 'Restart now',
            onClick: () => void local.updateInstall('now'),
          },
        ],
        onDismiss: () => {
          hidden = true;
        },
      });
    };

    const offer = (s: UpdateState) => {
      if (s.restart) {
        // Asked for from Settings before the offer was drawn, or for a version that a newer one replaced.
        updateOffered = s.next;
        follow(s.restart);

        return;
      }

      if (following) {
        following = undefined;
        // Called off: the offer comes back in its place, unless the user had closed the notice.
        if (s.status === 'ready' && !hidden) updateOffered = undefined;
        else dismissNotice(NOTICE);
      }

      if (s.status !== 'ready' || s.next === updateOffered) return;
      updateOffered = s.next;
      showNotice({
        id: NOTICE,
        sticky: true,
        tone: 'info',
        title: `n8n Werk ${s.next} is ready`,
        lines: ['Running agents finish before it restarts.'],
        actions: [
          {
            label: 'Restart',
            primary: true,
            onClick: () => void local.updateInstall('idle'),
          },
          // The notice stays, so Restart is still there after reading them.
          {label: 'Release notes', onClick: () => releaseNotes.current()},
        ],
      });
    };

    // One that finished downloading before the app drew is offered too.
    void local.updateState().then(offer);

    return local.onUpdateChanged(offer);
  }, [local, releaseNotes]);
}
