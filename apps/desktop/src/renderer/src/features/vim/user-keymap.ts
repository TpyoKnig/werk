import {
  defaultKeymap,
  type VimKeymap,
} from '@n8n-werk/protocol/host-api/vim-keymap';
import {useSyncExternalStore} from 'react';

import {local} from '@/lib/host';
import {IS_MAC, PLATFORM} from '@/lib/platform';

import {applyKeymapOps} from './keymap';

/** The keys in use: the default ones after the user's `keymap.json`, and what was wrong with that file. */
interface UserKeymapState {
  keymap: VimKeymap;
  /** Why the file couldn't be read, or the keys in it that named no command; empty when all is well. */
  problems: readonly string[];
  /** Where the file is, to tell the user; empty until the host has said. */
  path: string;
}

const DEFAULTS: UserKeymapState = {
  keymap: defaultKeymap(PLATFORM),
  problems: [],
  path: '',
};

let state = DEFAULTS;
/** Stops following the file's saves; set while anyone wants the keys. */
let stopFollowing: (() => void) | undefined;
const listeners = new Set<() => void>();

function changed(): void {
  for (const listener of listeners) listener();
}

/** Asks the host to read the file again; only a host on this computer has one. */
async function refresh(): Promise<void> {
  const api = local();
  if (!api) return;

  try {
    const {ops, error, path} = await api.keymap();

    const {keymap, problems} = applyKeymapOps(ops, DEFAULTS.keymap, {
      mac: IS_MAC,
      local: true,
    });

    state = {keymap, problems: error ? [error, ...problems] : problems, path};
  } catch {
    // Keep the keys in use; the next save tries again.
    return;
  }

  changed();
}

function subscribe(listener: () => void): () => void {
  listeners.add(listener);

  // The file is read when Vim-style navigation is on, and never for a user who leaves it off. Read again each time
  // it's turned on, for what was saved while it was off, and each time the window comes back from another app: a
  // file made by hand in a folder that wasn't there yet has no watch on it until it's read.
  if (!stopFollowing) {
    const reread = (): void => void refresh();
    const stopSaves = local()?.onKeymapChanged(reread);
    window.addEventListener('focus', reread);

    stopFollowing = () => {
      stopSaves?.();
      window.removeEventListener('focus', reread);
    };

    void refresh();
  }

  return () => {
    listeners.delete(listener);
    if (listeners.size > 0) return;
    stopFollowing?.();
    stopFollowing = undefined;
  };
}

const unsubscribed = () => () => {};

/** The keys in use, following the user's `keymap.json` as it's saved; the default ones while `enabled` is false. */
export const useUserKeymap = (enabled: boolean): UserKeymapState =>
  useSyncExternalStore(enabled ? subscribe : unsubscribed, () =>
    enabled ? state : DEFAULTS,
  );

/** Opens `keymap.json` in the user's editor, made first when there's none. */
export async function openKeymapFile(): Promise<void> {
  try {
    await local()?.openKeymap();
  } catch (err) {
    // A folder that can't be made (a file in its place, no rights) is said beside the button, which did nothing.
    const why = err instanceof Error ? err.message : String(err);
    state = {...state, problems: [`Couldn't open it: ${why}`]};
    changed();

    return;
  }

  await refresh();
}
