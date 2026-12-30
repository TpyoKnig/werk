import type {WorkspaceIcon} from '@n8n-werk/protocol/host-api/types';
import {randomWorkspaceIcon} from '@n8n-werk/protocol/host-api/workspace-icons';
import {useCallback, useEffect, useRef, useState} from 'react';

import {host} from '@/lib/host';

interface NewWorkspaceIcon {
  /** Null, the default icon, until it's known. */
  icon: WorkspaceIcon | null;
  /** Picks one; null picks the default. */
  setIcon: (icon: WorkspaceIcon | null) => void;
  /** The icon to make the workspace with; `clone` is the folder of a repository that was only cloned now. */
  iconFor: (clone?: string | null) => Promise<WorkspaceIcon | null>;
}

/**
 * The icon of a workspace being made, so the form shows the one the sidebar will: what the user picks, else the logo of
 * the repository in `folder`, the workspace's first, else a random one. `folder` is null when there is nothing to look
 * in, and undefined when that isn't known yet: nothing was added, or it's still to be cloned.
 */
export function useNewWorkspaceIcon(
  folder: string | null | undefined,
): NewWorkspaceIcon {
  const [random] = useState(() => randomWorkspaceIcon());
  const [picked, setIcon] = useState<WorkspaceIcon | null>();
  const [found, setFound] = useState<WorkspaceIcon | null>(null);
  const asked = useRef(new Map<string, Promise<WorkspaceIcon>>());

  /** Asks the host once for each folder. */
  const find = useCallback(
    (dir: string | null) => {
      if (!dir) return Promise.resolve(random);
      const icon =
        asked.current.get(dir) ??
        host.suggestWorkspaceIcon(dir).then(
          image => (image ? {...random, image} : random),
          () => random,
        );

      asked.current.set(dir, icon);

      return icon;
    },
    [random],
  );

  useEffect(() => {
    let stale = false;

    const look = folder === undefined ? Promise.resolve(null) : find(folder);
    void look.then(icon => {
      if (!stale) setFound(icon);
    });

    return () => {
      stale = true;
    };
  }, [find, folder]);

  const iconFor = async (clone?: string | null) =>
    picked === undefined ? find(folder ?? clone ?? null) : picked;

  return {icon: picked === undefined ? found : picked, setIcon, iconFor};
}
