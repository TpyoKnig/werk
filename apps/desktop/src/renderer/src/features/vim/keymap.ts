/**
 * Vim-style navigation's commands and the keys they come with, and how the user's keymap changes them. Kept free of
 * the DOM so they can be tested.
 */
import type {KeymapOp} from '@n8n-werk/protocol/host-api/ipc';
import {
  DEFAULT_KEYMAP,
  type VimBinding,
  type VimCommand,
  type VimContext,
  type VimKeymap,
} from '@n8n-werk/protocol/host-api/vim-keymap';

import {isTypedKey} from './keys';

/**
 * Why keys can't be given to a command, or null when they can. Commands that work while typing (`anywhere`, and the
 * composer's) would take a key that types from every field: there, a binding starts with Ctrl, or is a run of two
 * characters or more, which are typed and taken back only when the run is complete.
 */
function keysProblem(keys: string, when: VimContext): string | null {
  const tokens = keys.split(' ');
  if (!isTypedKey(tokens[0] ?? '')) return null;

  if (when === 'anywhere')
    return `"${tokens[0]}" is typed in text fields; start it with Ctrl, like "C-${tokens[0]}"`;

  if (when === 'composer' && (tokens.length < 2 || !tokens.every(isTypedKey)))
    return `"${keys}" would stop being typed in the composer; use Ctrl, or a run of characters like "j k"`;

  return null;
}

const isCommand = (id: string): id is VimCommand =>
  Object.hasOwn(DEFAULT_KEYMAP, id);

/**
 * The default keymap (`defaults`, this platform's) after the user's `keymap.json`, its changes applied in order. `map` gives a command more keys and
 * takes them from whatever else they ran in the same place, so the new meaning is the only one there (`j` in the
 * sidebar stays the sidebar's when `j` on the transcript is given away). `unmap` takes keys from one command, or from
 * every command. A change naming a command there isn't is skipped, and said in `problems` as the file has it:
 * `map "x": ...`.
 */
export function applyKeymapOps(
  ops: readonly KeymapOp[],
  defaults: VimKeymap = DEFAULT_KEYMAP,
): {
  keymap: VimKeymap;
  problems: string[];
} {
  const keymap: Record<VimCommand, VimBinding> = {...defaults};
  const problems: string[] = [];
  const ids = Object.keys(keymap) as VimCommand[];

  const drop = (id: VimCommand, keys: string) => {
    if (!keymap[id].keys.includes(keys)) return;
    keymap[id] = {
      ...keymap[id],
      keys: keymap[id].keys.filter(k => k !== keys),
    };
  };

  for (const {op, keys, command} of ops) {
    if (command === undefined) {
      for (const id of ids) drop(id, keys);
      continue;
    }

    if (!isCommand(command)) {
      problems.push(`${op} "${keys}": no such command "${command}"`);
      continue;
    }

    if (op === 'unmap') {
      drop(command, keys);
      continue;
    }

    const {when} = keymap[command];
    const problem = keysProblem(keys, when);

    if (problem) {
      problems.push(`map "${keys}": ${problem}`);
      continue;
    }

    for (const id of ids)
      if (id !== command && keymap[id].when === when) drop(id, keys);

    if (!keymap[command].keys.includes(keys))
      keymap[command] = {
        ...keymap[command],
        keys: [...keymap[command].keys, keys],
      };
  }

  return {keymap, problems};
}
