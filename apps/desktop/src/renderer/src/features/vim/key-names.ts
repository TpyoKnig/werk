/**
 * Reads keys as people write them in `keymap.json`, Vim's way (`<C-n>`, `<leader>ff`, `gg`) included, into the names
 * a key press has here (`keyToken`): `C-n`, `Space f f`, `g g`. Kept free of the DOM so it can be tested.
 */

import {isLetter} from './keys';

/** Keys a press names that have no other spelling here; the rest of them are in `NAMED`. */
const OTHER_KEYS = [
  'Pause',
  'ScrollLock',
  'NumLock',
  'PrintScreen',
  'ContextMenu',
  'Help',
  'Clear',
  'Cancel',
  'Select',
  'Execute',
  'Again',
  'Undo',
  'Redo',
  'Cut',
  'Copy',
  'Paste',
  'Find',
  'Open',
  'New',
  'Close',
  'Save',
  'Print',
  'AudioVolumeUp',
  'AudioVolumeDown',
  'AudioVolumeMute',
  'MediaPlayPause',
  'MediaStop',
  'MediaTrackNext',
  'MediaTrackPrevious',
  'BrowserBack',
  'BrowserForward',
  'BrowserRefresh',
  'BrowserStop',
  'BrowserSearch',
  'BrowserFavorites',
  'BrowserHome',
];

/** Keys with a name, by how they're written in lower case: Vim's names, and the ones a key press gives. */
const NAMED: Readonly<Record<string, string>> = {
  space: 'Space',
  leader: 'Space',
  esc: 'Esc',
  escape: 'Esc',
  enter: 'Enter',
  return: 'Enter',
  cr: 'Enter',
  tab: 'Tab',
  bs: 'Backspace',
  backspace: 'Backspace',
  del: 'Delete',
  delete: 'Delete',
  ins: 'Insert',
  insert: 'Insert',
  home: 'Home',
  end: 'End',
  pageup: 'PageUp',
  pagedown: 'PageDown',
  up: 'ArrowUp',
  down: 'ArrowDown',
  left: 'ArrowLeft',
  right: 'ArrowRight',
  arrowup: 'ArrowUp',
  arrowdown: 'ArrowDown',
  arrowleft: 'ArrowLeft',
  arrowright: 'ArrowRight',
  lt: '<',
  bar: '|',
  bslash: '\\',
  ...Object.fromEntries(OTHER_KEYS.map(key => [key.toLowerCase(), key])),
};

/** The modifiers a chord is written with, by their names in lower case; `m` is Alt, as in Vim. */
const MODIFIERS: Readonly<Record<string, 'C' | 'A' | 'S' | 'Cmd'>> = {
  c: 'C',
  ctrl: 'C',
  control: 'C',
  a: 'A',
  alt: 'A',
  m: 'A',
  opt: 'A',
  option: 'A',
  s: 'S',
  shift: 'S',
  d: 'Cmd',
  cmd: 'Cmd',
  command: 'Cmd',
  meta: 'Cmd',
  super: 'Cmd',
};

/** Letters run together are a run of keys (`gt`) up to this many; longer ones are more likely a misspelt name. */
const MAX_RUN_TOGETHER = 3;

export type ReadKeys = {keys: string} | {problem: string};

/** What a US keyboard types with no Shift, letters aside: written with one, it's the wrong character's name. */
const UNSHIFTED = /^[\d`\-=[\]\\;',./]$/;

const isCharacter = (text: string): boolean => [...text].length === 1;

function named(name: string): string | null {
  const lower = name.toLowerCase();
  if (Object.hasOwn(NAMED, lower)) return NAMED[lower]!;

  return /^f([1-9]|1\d|2[0-4])$/.test(lower) ? lower.toUpperCase() : null;
}

/** One key, with the modifiers written before it; null when it isn't written as one. */
function readChord(text: string): ReadKeys | null {
  const mods = new Set<string>();
  let rest = text;

  for (;;) {
    const [whole, name = ''] = /^([a-z]+)[-+](?=.)/i.exec(rest) ?? [];
    const mod = MODIFIERS[name.toLowerCase()];
    if (!whole || !mod) break;
    mods.add(mod);
    rest = rest.slice(whole.length);
  }

  const key = isCharacter(rest) ? rest : named(rest);
  if (!key) return null;

  if (mods.has('Cmd')) return {problem: "Cmd keys are the app's own; use Ctrl"};
  if (mods.has('C') && mods.has('A'))
    return {
      problem:
        'Ctrl with Alt types characters on some keyboards; use one of them',
    };

  let mod = '';
  if (mods.has('C')) mod = 'C-';
  else if (mods.has('A')) mod = 'A-';

  if (mod) {
    // A character says itself whether Shift typed it (`keyToken`), so Shift is only told apart on letters and names.
    if (mods.has('S') && UNSHIFTED.test(key))
      return {
        problem: `write the character Shift types with "${key}" itself and no "S-", like "${mod}!"`,
      };

    const shift = mods.has('S') && (!isCharacter(key) || isLetter(key));

    return {
      keys: `${mod}${shift ? 'S-' : ''}${isCharacter(key) ? key.toLowerCase() : key}`,
    };
  }

  if (!mods.has('S')) return {keys: key};
  if (/^[a-z]$/i.test(key)) return {keys: key.toUpperCase()};

  return {
    problem: isCharacter(key)
      ? `write the character Shift types with "${key}" itself, like "!"`
      : `Shift isn't told apart with ${key}`,
  };
}

/** Keys written with no space between them: `<leader>ff`, `gg`, `C-w`. */
function readChunk(chunk: string): ReadKeys {
  const whole = readChord(chunk);
  if (whole) return whole;

  const bracketed = /<[^<>\s]+>/.test(chunk);

  if (!bracketed && [...chunk].length > MAX_RUN_TOGETHER)
    return {
      problem: `"${chunk}" is no key; write a run of keys with spaces, like "g t"`,
    };

  const keys: string[] = [];

  for (const part of chunk.match(/<[^<>\s]+>|./gu) ?? []) {
    if (isCharacter(part)) {
      keys.push(part);
      continue;
    }

    const read = readChord(part.slice(1, -1));
    if (!read) return {problem: `"${part}" is no key`};
    if ('problem' in read) return read;
    keys.push(read.keys);
  }

  return {keys: keys.join(' ')};
}

/** The keys `written` stands for, each named as its press is and with one space between; or what's wrong with them. */
export function readKeys(written: string): ReadKeys {
  const keys: string[] = [];

  for (const chunk of written.trim().split(/\s+/)) {
    const read = readChunk(chunk);
    if ('problem' in read) return read;
    keys.push(read.keys);
  }

  return {keys: keys.join(' ')};
}
