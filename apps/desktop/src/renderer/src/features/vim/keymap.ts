/**
 * Vim-style navigation's commands and the keys they come with, and how the user's keymap changes them. Kept free of
 * the DOM so they can be tested.
 */
import type {KeymapOp} from '@n8n-werk/protocol/host-api/ipc';
import {
  DEFAULT_KEYMAP,
  type ModCommand,
  type VimBinding,
  type VimCommand,
  type VimContext,
  type VimKeymap,
} from '@n8n-werk/protocol/host-api/vim-keymap';

import {
  type KeyPress,
  SHORTCUTS,
  SHORTCUT_IDS,
  type ShortcutEnv,
  matchesShortcut,
} from '../../../../shared/shortcuts';
import {readKeys} from './key-names';
import {isAppChord, isTypedKey, keepsForText, matchKeys} from './keys';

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

/** The mod and the command a `mod:<mod>/<command>` names; null for anything else. */
export function modCommandOf(
  id: string,
): {modId: string; commandId: string} | null {
  const [, modId, commandId] = /^mod:([^/]+)\/(.+)$/.exec(id) ?? [];

  return modId && commandId ? {modId, commandId} : null;
}

const isModCommand = (id: string): id is ModCommand =>
  modCommandOf(id) !== null;

/** A US keyboard's keys for characters other than letters: the code, and what it types without and with Shift. */
const CHARACTER_KEYS: readonly (readonly [string, string, string])[] = [
  ['Backquote', '`', '~'],
  ['Digit1', '1', '!'],
  ['Digit2', '2', '@'],
  ['Digit3', '3', '#'],
  ['Digit4', '4', '$'],
  ['Digit5', '5', '%'],
  ['Digit6', '6', '^'],
  ['Digit7', '7', '&'],
  ['Digit8', '8', '*'],
  ['Digit9', '9', '('],
  ['Digit0', '0', ')'],
  ['Minus', '-', '_'],
  ['Equal', '=', '+'],
  ['BracketLeft', '[', '{'],
  ['BracketRight', ']', '}'],
  ['Backslash', '\\', '|'],
  ['Semicolon', ';', ':'],
  ['Quote', "'", '"'],
  ['Comma', ',', '<'],
  ['Period', '.', '>'],
  ['Slash', '/', '?'],
];

/** The key press a chord's name stands for (`C-S-k`, `C-~`), to ask the app's shortcuts about. */
function pressOf(token: string): KeyPress {
  const [, mod, shift, name = token] =
    /^(?:([CA])-(S-)?)?(.+)$/.exec(token) ?? [];

  const letter = /^[a-z]$/.test(name);

  const typedBy = CHARACTER_KEYS.find(
    ([, plain, shifted]) => name === plain || name === shifted,
  );

  const code = letter ? `Key${name.toUpperCase()}` : (typedBy?.[0] ?? name);

  return {
    key: name === 'Space' ? ' ' : shift && letter ? name.toUpperCase() : name,
    code,
    metaKey: false,
    ctrlKey: mod === 'C',
    altKey: mod === 'A',
    shiftKey: Boolean(shift) || typedBy?.[2] === name,
  };
}

/** Why keys never arrive here, whatever they're bound to; null when they do. */
function neverArrives(
  keys: string,
  when: VimContext,
  env: ShortcutEnv,
): string | null {
  const tokens = keys.split(' ');

  for (const token of tokens) {
    const press = pressOf(token);
    if (!isAppChord(press, env)) continue;
    const id = SHORTCUT_IDS.find(it => matchesShortcut(it, press, env));

    return `"${token}" is the app's own key here${id ? ` (${SHORTCUTS[id].label})` : ''}`;
  }

  if (
    when === 'composer' &&
    keepsForText(tokens[0] ?? '', {mac: env.mac, typing: true})
  )
    return `"${tokens[0]}" edits text on a Mac, and stays the composer's`;

  if (env.mac && tokens.some(token => /^A-(S-)?[a-z\d]$/.test(token)))
    return 'Option types a character of its own on a Mac; use Ctrl';

  return null;
}

/** The places looked in where a command's keys are pressed, the most specific first, as `contextsFor` gives them. */
const PLACES: Readonly<Record<VimContext, readonly VimContext[]>> = {
  anywhere: ['transcript', 'normal', 'anywhere'],
  normal: ['transcript', 'normal', 'anywhere'],
  transcript: ['transcript', 'normal', 'anywhere'],
  card: ['card', 'transcript', 'normal', 'anywhere'],
  sidebar: ['sidebar', 'normal', 'anywhere'],
  composer: ['composer', 'anywhere'],
};

/**
 * What runs in place of a command when its keys are pressed: another binding with the same keys in a more specific
 * place, or a shorter one the keys start with. Null when the command is what runs. Keys of the sidebar alone aren't
 * said: there, a key meaning something of its own is how `j` and `n` work.
 */
function takenBy(
  keymap: VimKeymap,
  command: VimCommand | ModCommand,
  keys: string,
): {command: string; keys: string} | null {
  const places = PLACES[keymap[command]!.when];
  let pending = '';

  for (const token of keys.split(' ')) {
    const typed = pending ? `${pending} ${token}` : token;
    const match = matchKeys(keymap, places, pending, token);

    if (match.kind === 'run')
      return match.command === command && typed === keys
        ? null
        : {command: match.command, keys: typed};

    pending = typed;
  }

  return null;
}

/**
 * The default keymap (`defaults`, this platform's) after the user's `keymap.json`, its changes applied in order.
 * `map` gives a command more keys and takes them from whatever else they ran in the same place, so the new meaning is
 * the only one there (`j` in the sidebar stays the sidebar's when `j` on the transcript is given away). `unmap` takes
 * keys from one command, or from every command. Keys are read as Vim writes them too (`<C-n>`, `gt`: `readKeys`).
 *
 * `problems` says what the file asked for that doesn't happen, as the file has it (`map "x": ...`): a change that
 * names no command or no key, which is skipped, and keys that would never run their command. For keys the app's own
 * shortcuts take, that needs `env`, where the app runs.
 */
export function applyKeymapOps(
  ops: readonly KeymapOp[],
  defaults: VimKeymap = DEFAULT_KEYMAP,
  env?: ShortcutEnv,
): {
  keymap: VimKeymap;
  problems: string[];
} {
  const keymap: Record<VimCommand, VimBinding> &
    Record<ModCommand, VimBinding> = {...defaults};

  const problems: string[] = [];
  const mapped: {
    written: string;
    keys: string;
    command: VimCommand | ModCommand;
  }[] = [];

  const ids = () => Object.keys(keymap) as (VimCommand | ModCommand)[];

  const drop = (id: VimCommand | ModCommand, keys: string) => {
    const binding = keymap[id];
    if (!binding?.keys.includes(keys)) return;
    keymap[id] = {...binding, keys: binding.keys.filter(k => k !== keys)};
  };

  for (const {op, keys: written, command} of ops) {
    const say = (problem: string) =>
      problems.push(`${op} "${written}": ${problem}`);

    const read = readKeys(written);

    if ('problem' in read) {
      say(read.problem);
      continue;
    }

    const {keys} = read;

    if (command === undefined) {
      for (const id of ids()) drop(id, keys);
      continue;
    }

    if (!isCommand(command) && !isModCommand(command)) {
      say(
        command.startsWith('mod:')
          ? `"${command}" names no mod's command; write it as "mod:<mod>/<command>"`
          : `no such command "${command}"`,
      );

      continue;
    }

    if (op === 'unmap') {
      drop(command, keys);
      continue;
    }

    // A mod's command runs in normal mode alone: never while typing, and never over a card's own keys.
    const binding: VimBinding = keymap[command] ?? {
      keys: [],
      when: 'normal',
      label: command.slice('mod:'.length),
    };

    const problem =
      keysProblem(keys, binding.when) ??
      (env ? neverArrives(keys, binding.when, env) : null);

    if (problem) {
      say(problem);
      continue;
    }

    for (const id of ids())
      if (id !== command && keymap[id]!.when === binding.when) drop(id, keys);

    if (!binding.keys.includes(keys))
      keymap[command] = {...binding, keys: [...binding.keys, keys]};

    mapped.push({written, keys, command});
  }

  // Looked at once every change is in, as a later one may have freed the keys or taken them away again.
  const said = new Set<string>();

  for (const {written, keys, command} of mapped) {
    if (!keymap[command]?.keys.includes(keys)) continue;
    const taken = takenBy(keymap, command, keys);
    if (!taken) continue;
    const problem = `map "${written}": "${taken.keys}" runs ${taken.command} first; unmap it there: {"keys": "${taken.keys}", "command": "${taken.command}"}`;
    if (!said.has(problem)) problems.push(problem);
    said.add(problem);
  }

  return {keymap, problems};
}
