/**
 * The keyboard Settings → Keyboard shortcuts draws, and which of its keycaps a key press is. Which shortcuts sit on a
 * key is shortcut-catalog.ts's business.
 *
 * The keyboard keeps the US (ANSI) shape whatever the layout; its keycaps print what the user's layout types there.
 */

import {
  type KeyboardLayoutMap,
  keyLabelAt,
  layoutChar,
} from './keyboard-layout';

export interface KeyboardKey {
  readonly id: string;
  readonly label: string;
  readonly secondary?: string;
  /** Relative keycap width in standard 1u key units (each row sums to 15u). */
  readonly width?: number;
  readonly kind?: 'key' | 'modifier' | 'space' | 'arrow';
}

// Every row sums to 15u so the visual keyboard aligns flush on both edges.
const ROW_NUMBERS: readonly KeyboardKey[] = [
  {id: 'esc', label: 'Esc', width: 0.9, kind: 'modifier'},
  {id: 'backquote', label: '`', width: 0.9},
  {id: '1', label: '1'},
  {id: '2', label: '2'},
  {id: '3', label: '3'},
  {id: '4', label: '4'},
  {id: '5', label: '5'},
  {id: '6', label: '6'},
  {id: '7', label: '7'},
  {id: '8', label: '8'},
  {id: '9', label: '9'},
  {id: '0', label: '0'},
  {id: 'minus', label: '-', width: 0.9},
  {id: 'equal', label: '=', width: 0.9},
  {id: 'backspace', label: '⌫', width: 1.4, kind: 'modifier'},
];

const ROW_QWERTY: readonly KeyboardKey[] = [
  {id: 'tab', label: 'Tab', width: 1.5, kind: 'modifier'},
  {id: 'q', label: 'Q'},
  {id: 'w', label: 'W'},
  {id: 'e', label: 'E'},
  {id: 'r', label: 'R'},
  {id: 't', label: 'T'},
  {id: 'y', label: 'Y'},
  {id: 'u', label: 'U'},
  {id: 'i', label: 'I'},
  {id: 'o', label: 'O'},
  {id: 'p', label: 'P'},
  {id: 'bracket-left', label: '['},
  {id: 'bracket-right', label: ']'},
  {id: 'backslash', label: '\\', width: 1.5},
];

const ROW_HOME: readonly KeyboardKey[] = [
  {id: 'caps', label: 'Caps', width: 1.75, kind: 'modifier'},
  {id: 'a', label: 'A'},
  {id: 's', label: 'S'},
  {id: 'd', label: 'D'},
  {id: 'f', label: 'F'},
  {id: 'g', label: 'G'},
  {id: 'h', label: 'H'},
  {id: 'j', label: 'J'},
  {id: 'k', label: 'K'},
  {id: 'l', label: 'L'},
  {id: 'semicolon', label: ';'},
  {id: 'quote', label: "'"},
  {id: 'enter', label: 'Enter', secondary: '↵', width: 2.25, kind: 'modifier'},
];

const ROW_SHIFT: readonly KeyboardKey[] = [
  {
    id: 'shift-left',
    label: 'Shift',
    secondary: '⇧',
    width: 2.25,
    kind: 'modifier',
  },
  {id: 'z', label: 'Z'},
  {id: 'x', label: 'X'},
  {id: 'c', label: 'C'},
  {id: 'v', label: 'V'},
  {id: 'b', label: 'B'},
  {id: 'n', label: 'N'},
  {id: 'm', label: 'M'},
  {id: 'comma', label: ','},
  {id: 'period', label: '.'},
  {id: 'slash', label: '/'},
  {
    id: 'shift-right',
    label: 'Shift',
    secondary: '⇧',
    width: 2.75,
    kind: 'modifier',
  },
];

/** The position (`KeyboardEvent.code`) of a keycap that types a character, e.g. `'KeyQ'` for `'q'`. */
function keyIdCode(id: string): string | undefined {
  if (/^[a-z]$/.test(id)) return `Key${id.toUpperCase()}`;
  if (/^[0-9]$/.test(id)) return `Digit${id}`;

  return WRITING_CODES[id];
}

/**
 * A keycap as `layout` prints it: the character it types (`'A'` where US QWERTY has Q, on AZERTY). Digits keep their
 * digit, since Cmd+1–9 name it, with what the layout types there underneath (`'&'` on AZERTY).
 */
function relabel(key: KeyboardKey, layout: KeyboardLayoutMap): KeyboardKey {
  const code = keyIdCode(key.id);
  if (!code) return key;

  if (code.startsWith('Digit')) {
    const char = layoutChar(code, layout);

    return char && char !== key.id ? {...key, secondary: char} : key;
  }

  const label = keyLabelAt(code, layout);

  return label && label !== key.label ? {...key, label} : key;
}

/**
 * Builds the 5-row compact ANSI keyboard with platform-appropriate modifier labels, its keycaps printed as `layout`
 * types them (US QWERTY when null).
 */
export function buildKeyboardRows(
  isMac: boolean,
  layout: KeyboardLayoutMap | null = null,
): readonly (readonly KeyboardKey[])[] {
  const bottomRow: readonly KeyboardKey[] = isMac
    ? [
        {
          id: 'ctrl-left',
          label: '⌃',
          secondary: 'Ctrl',
          width: 1.25,
          kind: 'modifier',
        },
        {
          id: 'alt-left',
          label: '⌥',
          secondary: 'Opt',
          width: 1.25,
          kind: 'modifier',
        },
        {
          id: 'meta-left',
          label: '⌘',
          secondary: 'Cmd',
          width: 1.5,
          kind: 'modifier',
        },
        {id: 'space', label: 'Space', width: 5.75, kind: 'space'},
        {id: 'meta-right', label: '⌘', width: 1.25, kind: 'modifier'},
        {id: 'arrow-left', label: '←', width: 1, kind: 'arrow'},
        {id: 'arrow-up', label: '↑', width: 1, kind: 'arrow'},
        {id: 'arrow-down', label: '↓', width: 1, kind: 'arrow'},
        {id: 'arrow-right', label: '→', width: 1, kind: 'arrow'},
      ]
    : [
        {id: 'ctrl-left', label: 'Ctrl', width: 1.5, kind: 'modifier'},
        {id: 'meta-left', label: 'Win', width: 1.25, kind: 'modifier'},
        {id: 'alt-left', label: 'Alt', width: 1.25, kind: 'modifier'},
        {id: 'space', label: 'Space', width: 5.75, kind: 'space'},
        {id: 'alt-right', label: 'Alt', width: 1.25, kind: 'modifier'},
        {id: 'arrow-left', label: '←', width: 1, kind: 'arrow'},
        {id: 'arrow-up', label: '↑', width: 1, kind: 'arrow'},
        {id: 'arrow-down', label: '↓', width: 1, kind: 'arrow'},
        {id: 'arrow-right', label: '→', width: 1, kind: 'arrow'},
      ];

  const rows = [ROW_NUMBERS, ROW_QWERTY, ROW_HOME, ROW_SHIFT, bottomRow];

  return layout ? rows.map(row => row.map(key => relabel(key, layout))) : rows;
}

const CODE_EVENT_MAP: Readonly<Record<string, string>> = {
  Escape: 'esc',
  Backquote: 'backquote',
  Minus: 'minus',
  Equal: 'equal',
  Backspace: 'backspace',
  Tab: 'tab',
  BracketLeft: 'bracket-left',
  BracketRight: 'bracket-right',
  Backslash: 'backslash',
  CapsLock: 'caps',
  Semicolon: 'semicolon',
  Quote: 'quote',
  Enter: 'enter',
  NumpadEnter: 'enter',
  ShiftLeft: 'shift-left',
  ShiftRight: 'shift-right',
  Comma: 'comma',
  Period: 'period',
  Slash: 'slash',
  ControlLeft: 'ctrl-left',
  ControlRight: 'ctrl-left',
  AltLeft: 'alt-left',
  AltRight: 'alt-right',
  MetaLeft: 'meta-left',
  MetaRight: 'meta-right',
  Space: 'space',
  ArrowLeft: 'arrow-left',
  ArrowUp: 'arrow-up',
  ArrowDown: 'arrow-down',
  ArrowRight: 'arrow-right',
};

/** Keycaps that type a character, other than letters and digits, by id: their position. */
const WRITING_CODES: Readonly<Record<string, string>> = {
  backquote: 'Backquote',
  minus: 'Minus',
  equal: 'Equal',
  'bracket-left': 'BracketLeft',
  'bracket-right': 'BracketRight',
  backslash: 'Backslash',
  semicolon: 'Semicolon',
  quote: 'Quote',
  comma: 'Comma',
  period: 'Period',
  slash: 'Slash',
};

const KEY_EVENT_MAP: Readonly<Record<string, string>> = {
  Escape: 'esc',
  '`': 'backquote',
  '~': 'backquote',
  Backspace: 'backspace',
  Tab: 'tab',
  CapsLock: 'caps',
  Enter: 'enter',
  ' ': 'space',
  ArrowLeft: 'arrow-left',
  ArrowRight: 'arrow-right',
  ArrowUp: 'arrow-up',
  ArrowDown: 'arrow-down',
  '-': 'minus',
  _: 'minus',
  '=': 'equal',
  '+': 'equal',
  '[': 'bracket-left',
  ']': 'bracket-right',
  '\\': 'backslash',
  ';': 'semicolon',
  "'": 'quote',
  ',': 'comma',
  '.': 'period',
  '/': 'slash',
};

/** Maps a DOM KeyboardEvent to the corresponding visual keyboard key id, if present on the layout. */
export function eventToKeyId(
  event: Pick<KeyboardEvent, 'key' | 'code'>,
): string | null {
  if (event.code) {
    const byCode = CODE_EVENT_MAP[event.code];
    if (byCode) return byCode;
    if (/^Key[A-Z]$/.test(event.code)) return event.code.slice(3).toLowerCase();
    if (/^Digit[0-9]$/.test(event.code)) return event.code.slice(5);
  }

  const mapped = KEY_EVENT_MAP[event.key];
  if (mapped) return mapped;

  const lower = event.key.toLowerCase();
  if (/^[a-z0-9]$/.test(lower)) return lower;

  return null;
}

/** Splits a keycap into its optional top symbol and main label (symbol on top, word below). */
export function formatKeyDisplay(key: KeyboardKey): {
  top?: string;
  main: string;
} {
  if (!key.secondary) {
    return {main: key.label};
  }

  // Keep symbol on top and word below consistently across all modifiers (Shift, Enter, Ctrl, Opt, Cmd).
  const labelIsSymbol =
    key.label.length === 1 && !/^[A-Za-z0-9]$/.test(key.label);

  return labelIsSymbol
    ? {top: key.label, main: key.secondary}
    : {top: key.secondary, main: key.label};
}

/** Single-line keycap label matching the visible text rendered inside the key button. */
export function formatKeyBadge(key: KeyboardKey): string {
  const {top, main} = formatKeyDisplay(key);

  return top ? `${top} ${main}` : main;
}

/** Accessible name for a keycap button, always prefixed with its visible keycap text. */
export function formatKeyAriaLabel(
  key: KeyboardKey,
  boundLabels: readonly string[],
): string {
  const badge = formatKeyBadge(key);
  if (boundLabels.length === 0) return badge;

  return `${badge}: ${boundLabels.join(', ')}`;
}
