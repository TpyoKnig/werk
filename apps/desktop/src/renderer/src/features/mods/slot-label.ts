import type {ModSlotKind} from '@n8n-werk/protocol/host-api/mods';

import {host} from '@/lib/host';
import {ipcErrorMessage} from '@/lib/ipc-error';
import {notify} from '@/lib/notify';

/** One of a mod's panels, rail pages or pills, as the user sees it now. */
export interface ModSlotLabel {
  kind: ModSlotKind;
  modId: string;
  id: string;
  modName: string;
  title: string;
  officialTitle?: string;
  icon?: string;
  customIcon?: string;
  officialIcon?: string;
}

const KIND_NAME: Record<ModSlotKind, string> = {
  panel: 'panel',
  rail: 'page',
  pill: 'pill',
};

export async function saveSlotLabel(
  slot: ModSlotLabel,
  change: {title?: string | null; icon?: string | null; hidden?: boolean},
): Promise<void> {
  try {
    await host.modsSetSlotLabel({
      modId: slot.modId,
      kind: slot.kind,
      slotId: slot.id,
      ...change,
    });
  } catch (err) {
    notify(
      `Couldn't change the ${KIND_NAME[slot.kind]}: ${ipcErrorMessage(err)}`,
      'error',
    );
  }
}
