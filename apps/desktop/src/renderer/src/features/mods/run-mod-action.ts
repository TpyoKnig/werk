import type {ModUiActionInput} from '@n8n-werk/protocol/host-api/mods';

import {host} from '@/lib/host';
import {ipcErrorMessage} from '@/lib/ipc-error';
import {dismissNotice, notify, showNotice} from '@/lib/notify';

import {modErrorText} from './mod-display';

/** How long an action runs before we say so; most finish sooner. */
const BUSY_AFTER_MS = 800;

const running = new Set<string>();

/**
 * Runs a mod's menu item or command. The menu has closed by then, so a slow one shows a notice while it runs, and
 * picking it again meanwhile does nothing.
 */
export async function runModAction(
  item: {modId: string; modName: string; label: string},
  input: Omit<ModUiActionInput, 'modId'>,
): Promise<void> {
  const {threadId, workspaceId, projectId} = input.context ?? {};
  const key = JSON.stringify([
    item.modId,
    input.kind,
    input.itemId,
    threadId,
    workspaceId ?? projectId,
    input.kind === 'worktree-menu' ? input.context?.workspacePath : undefined,
  ]);

  if (running.has(key)) return;
  running.add(key);
  let notice: string | number | undefined;
  const timer = setTimeout(() => {
    notice = showNotice({
      tone: 'busy',
      title: item.label,
      lines: [`${item.modName} is working on it`],
      sticky: true,
    });
  }, BUSY_AFTER_MS);

  try {
    await host.modsUiAction({modId: item.modId, ...input});
  } catch (err) {
    notify(
      modErrorText(item.modName, item.label, ipcErrorMessage(err)),
      'error',
    );
  } finally {
    clearTimeout(timer);
    if (notice !== undefined) dismissNotice(notice);
    running.delete(key);
  }
}
