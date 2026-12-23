import type {RunningWork} from '@n8n-werk/protocol/host-api/ipc';

import {local as localApi} from '@/lib/host';
import {anyWork} from '@/lib/restart-copy';

/** What the open dialog warns about (null: the host couldn't say); undefined while it's closed. */
let asked: RunningWork | null | undefined;
const listeners = new Set<() => void>();

function set(next: RunningWork | null | undefined): void {
  asked = next;
  for (const listener of listeners) listener();
}

export const restartDialogWork = () => asked;
export const closeRestartDialog = () => set(undefined);

export function subscribeRestartDialog(listener: () => void): () => void {
  listeners.add(listener);

  return () => {
    listeners.delete(listener);
  };
}

/** Restarts into the downloaded update; asks first when that would cut something short. */
export async function restartToUpdate(): Promise<void> {
  const local = localApi();
  if (!local) return;
  const work = await local.updateRunningWork().catch(() => null);
  if (work && !anyWork(work)) await local.updateInstall('now');
  else set(work);
}
