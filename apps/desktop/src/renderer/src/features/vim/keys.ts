/**
 * How a key press is named, and which command a run of keys stands for where the keyboard is. Kept free of the DOM so
 * it can be tested.
 */
import type {
  ModCommand,
  VimBinding,
  VimCommand,
  VimContext,
  VimKeymap,
} from '@n8n-werk/protocol/host-api/vim-keymap';

import {
  type KeyPress,
  SHORTCUT_IDS,
  type ShortcutEnv,
  matchesShortcut,
} from '../../../../shared/shortcuts';

/**
 * How quickly the keys of a run typed in a field (`j k` in the composer) must follow each other, in ms. Slower than
 * that they're just the letters. Kept short, so only the two keys pressed together as one gesture leave the composer
 * and the same letters typed at a writing pace stay text.
 */
export const TYPED_RUN_MS = 150;

/** Whether a key types something in a field: a character, or a space. */
export const isTypedKey = (token: string): boolean =>
  token.length === 1 || token === 'Space';

/** What a run of keys has typed in a field, to be taken back when the run turns out to be a command. */
const typedText = (keys: string): string =>
  keys
    .split(' ')
    .filter(isTypedKey)
    .map(token => (token === 'Space' ? ' ' : token))
    .join('');

type KeyLike = Pick<
  KeyboardEvent,
  'key' | 'ctrlKey' | 'metaKey' | 'altKey' | 'shiftKey'
>;

const MODIFIER_KEYS = new Set([
  'Shift',
  'Control',
  'Alt',
  'Meta',
  'CapsLock',
  'Dead',
  'Process',
  'Unidentified',
]);

/** The keys a binding names by a word, where the event gives something harder to read. */
const KEY_NAMES: Readonly<Record<string, string>> = {
  ' ': 'Space',
  Escape: 'Esc',
};

/** Whether a character is a letter, which Shift only makes a capital, rather than typing another character. */
export const isLetter = (character: string): boolean =>
  character.toLowerCase() !== character.toUpperCase();

/**
 * A key press's name in a binding: the character it types (`j`, `G`, `:`), `Space`, `Esc`, `Enter`, and `C-` before
 * it with Ctrl held or `A-` with Alt. In such a chord Shift is said (`C-S-k`, `C-S-Enter`) but for a character it
 * typed, which says it already: Ctrl+Shift+1 is `C-!`, and `C-/` is Ctrl with whatever types a slash. Null for what's
 * never bound here: a modifier alone, a Cmd chord, which is the app's, and Ctrl with Alt, which is AltGr on Windows
 * and types. On macOS Option types a character of its own, which names its chord (Option+h is `A-˙`).
 */
export function keyToken(e: KeyLike): string | null {
  if (e.metaKey || (e.ctrlKey && e.altKey) || MODIFIER_KEYS.has(e.key))
    return null;
  const name = KEY_NAMES[e.key] ?? e.key;
  if (!e.ctrlKey && !e.altKey) return name;
  const key = name.length === 1 ? name.toLowerCase() : name;
  const mod = e.ctrlKey ? 'C' : 'A';

  const shift = e.shiftKey && (name.length > 1 || isLetter(name));

  return shift ? `${mod}-S-${key}` : `${mod}-${key}`;
}

/**
 * Takes a key for a command: the page does nothing with it, and no other listener sees it. That includes the app's
 * other listeners on the window in the capture phase, such as find's on Ctrl+F, which `stopPropagation` alone leaves
 * to run, as they sit on the same target.
 */
export function takeKey(
  e: Pick<Event, 'preventDefault' | 'stopImmediatePropagation'>,
): void {
  e.preventDefault();
  e.stopImmediatePropagation();
}

/**
 * Whether a key released is Alt let go after Vim mode took a chord with it (Alt+h, a pane to the left). Off a Mac the
 * window's menu bar opens on Alt pressed and released alone, and as Vim mode took the chord's other key it never saw
 * it, so it would take the release for that and open, holding the keys that follow.
 */
/** Whether a key press was a chord with Alt (not Alt itself) that something took. */
export const tookAltChord = (
  e: Pick<KeyboardEvent, 'altKey' | 'key' | 'defaultPrevented'>,
): boolean => e.altKey && e.key !== 'Alt' && e.defaultPrevented;

export const isAltAfterChord = (
  e: Pick<KeyboardEvent, 'key'>,
  chordTaken: boolean,
  mac: boolean,
): boolean => !mac && chordTaken && e.key === 'Alt';

/**
 * Whether a Ctrl or Alt chord is one of the app's shortcuts where it runs, e.g. Ctrl+F for find off a Mac, or Alt+W
 * to close a tab on the web. Those are the app's, never taken for a command, wherever their own listener sits.
 */
export const isAppChord = (e: KeyPress, env: ShortcutEnv): boolean =>
  (e.ctrlKey || e.altKey) &&
  SHORTCUT_IDS.some(id => matchesShortcut(id, e, env));

/**
 * The Ctrl keys macOS's text system edits with, Emacs style: Ctrl+H deletes back, Ctrl+K deletes to the end of the
 * line, Ctrl+A and Ctrl+E go to its start and end, and so on. Typing in a field on a Mac, they stay the field's, even
 * where a binding has them (`C-h` and `C-k` move between panes): leave the field with Esc first.
 */
const MAC_TEXT_KEYS = new Set([
  'C-a',
  'C-b',
  'C-d',
  'C-e',
  'C-f',
  'C-h',
  'C-k',
  'C-n',
  'C-o',
  'C-p',
  'C-t',
  'C-v',
  'C-y',
]);

/** Whether a field being typed in keeps a key for editing its text, rather than Vim mode reading it. */
export const keepsForText = (
  token: string,
  {mac, typing}: {mac: boolean; typing: boolean},
): boolean => mac && typing && MAC_TEXT_KEYS.has(token);

/** What Vim mode does with a key press before reading it as a binding. */
export type KeyGate =
  /** Reads it as one. */
  | 'read'
  /** Leaves it as if Vim mode were off: a key an input method is composing with, a modifier alone, a Cmd chord. */
  | 'leave'
  /**
   * Leaves it to what it's for, and ends what Vim mode had under way: a run of keys, as that has keys of its own, and
   * the stay in normal mode after opening a thread, as the keyboard is wherever that puts it.
   */
  | 'theirs';

export interface KeyGateEnv extends ShortcutEnv {
  /** Settings → Shortcuts is recording the keys pressed, to show what they do. */
  recording: boolean;
  /** A menu is open over the window. */
  menuOpen: boolean;
  /** Voice is on in push-to-talk mode, so holding its key (Space) talks. */
  pushToTalk?: boolean;
}

/**
 * Whether a key is Vim mode's to read. It's someone else's while Settings → Shortcuts records keys, while a menu is
 * open over the window, whose keys are its own even where it left the keyboard behind it (the app's context menu),
 * and when it's one of the app's shortcuts, whether or not its listener took it first, push-to-talk's Space included
 * while voice listens for it.
 */
export function gateKey(
  e: KeyLike &
    KeyPress &
    Pick<KeyboardEvent, 'isComposing' | 'keyCode' | 'defaultPrevented'>,
  env: KeyGateEnv,
): KeyGate {
  if (env.recording) return 'theirs';
  // A key an input method is still composing with, or the one that ends it (code 229, without isComposing).
  if (e.isComposing || e.keyCode === 229) return 'leave';
  if (e.defaultPrevented || env.menuOpen || isAppChord(e, env)) return 'theirs';
  // Push-to-talk listens for its key on the window, after Vim mode would have taken it as the start of `Space a n`.
  if (env.pushToTalk && matchesShortcut('voice-ptt', e, env)) return 'theirs';
  if (!keyToken(e)) return 'leave';

  return 'read';
}

export type KeyMatch =
  | {kind: 'run'; command: VimCommand | ModCommand}
  /** The start of a longer binding: `keys` is what's typed so far. */
  | {kind: 'pending'; keys: string}
  | {kind: 'none'};

/**
 * What `token` means after the keys in `pending` (empty when it starts a run). A binding it completes runs, the one
 * from the most specific context when several share the keys; else it waits when a longer binding starts this way.
 */
export function matchKeys(
  keymap: VimKeymap,
  contexts: readonly VimContext[],
  pending: string,
  token: string,
): KeyMatch {
  const typed = pending ? `${pending} ${token}` : token;
  const bindings = Object.entries(keymap) as [
    VimCommand | ModCommand,
    VimBinding,
  ][];

  for (const context of contexts) {
    const found = bindings.find(
      ([, {when, keys}]) => when === context && keys.includes(typed),
    );

    if (found) return {kind: 'run', command: found[0]};
  }

  const longer = bindings.some(
    ([, {when, keys}]) =>
      contexts.includes(when) && keys.some(k => k.startsWith(`${typed} `)),
  );

  return longer ? {kind: 'pending', keys: typed} : {kind: 'none'};
}

/** A run of keys under way. */
export interface KeyRun {
  /** The keys of a longer binding typed so far, e.g. `Space a`; empty when none is under way. */
  readonly keys: string;
  /** How many of them were let through into the field being typed in, to be taken back if the run completes. */
  readonly typed: number;
  /** When the last of them was pressed, in ms. */
  readonly at: number;
}

export const NO_RUN: KeyRun = {keys: '', typed: 0, at: 0};

export type KeyStep =
  /**
   * Take the key and run the command, after taking back what `untype` says the run typed. `completes` is whether it
   * ends a run of two or more keys, rather than a single key read on its own (after a run it ended was dropped too).
   */
  | {
      kind: 'run';
      command: VimCommand | ModCommand;
      untype: string;
      completes: boolean;
    }
  /** The start of a longer binding; `take` is false for a key that's typed in a field meanwhile. */
  | {kind: 'pending'; run: KeyRun; take: boolean}
  /** No command; `take` drops the key with the run it ended. */
  | {kind: 'none'; take: boolean};

/**
 * What a key press does after the run in `from`, at `now`. In normal mode a run waits for its next key, and one
 * that leads nowhere is dropped with its last key, as in Vim. In a field (`typing`) nothing typed is ever lost: a
 * run's characters are typed as they come and taken back only when it completes, a key that ends it is typed as usual
 * and may start a run of its own, and a run left for longer than `TYPED_RUN_MS` is just text. Where nothing is bound
 * (a dialog, a terminal) every key is left alone, whatever was under way.
 */
export function readKey(
  keymap: VimKeymap,
  contexts: readonly VimContext[],
  from: KeyRun,
  token: string,
  now: number,
  typing: boolean,
  mac = false,
): KeyStep {
  if (contexts.length === 0) return {kind: 'none', take: false};

  if (from.keys && typing && from.typed > 0 && now - from.at > TYPED_RUN_MS)
    return readKey(keymap, contexts, NO_RUN, token, now, typing, mac);

  // Only as a run's first key: `C-w` then `C-h` is still the run's.
  if (!from.keys && keepsForText(token, {mac, typing}))
    return {kind: 'none', take: false};

  const match = matchKeys(keymap, contexts, from.keys, token);

  if (match.kind === 'pending') {
    // Only a run that's all typing keys so far is typed as it comes; one started with a taken key (`C-q a b`) takes
    // the rest too, as in normal mode, so nothing typed is left behind in the field.
    const allTyped =
      from.typed === (from.keys ? from.keys.split(' ').length : 0);

    const typed = typing && allTyped && isTypedKey(token);

    return {
      kind: 'pending',
      run: {keys: match.keys, typed: from.typed + (typed ? 1 : 0), at: now},
      take: !typed,
    };
  }

  if (match.kind === 'run')
    return {
      kind: 'run',
      command: match.command,
      untype: from.typed > 0 ? typedText(from.keys) : '',
      completes: from.keys !== '',
    };

  if (from.keys && typing)
    return readKey(keymap, contexts, NO_RUN, token, now, typing, mac);

  return {kind: 'none', take: Boolean(from.keys)};
}
