import type {
  ModRenderContext,
  ModUiSnapshot,
} from '@n8n-werk/protocol/host-api/mods';

import {notify} from '@/lib/notify';

import {modCommandProblem} from './mod-command-problem';
import {runModAction} from './run-mod-action';

/** Runs a mod's command by name, as a key in `keymap.json` asks for it; says why when it can't. */
export function runModCommand(
  {commands}: Pick<ModUiSnapshot, 'commands'>,
  modId: string,
  commandId: string,
  context: ModRenderContext,
  modsOn: boolean,
): void {
  const problem = modCommandProblem(commands, modId, commandId, modsOn);
  const command = commands.find(c => c.modId === modId && c.id === commandId);

  if (problem || !command) {
    notify(problem ?? 'No such command', 'error');

    return;
  }

  void runModAction(
    {modId, modName: command.modName, label: command.title},
    {kind: 'command', itemId: commandId, context},
  );
}
