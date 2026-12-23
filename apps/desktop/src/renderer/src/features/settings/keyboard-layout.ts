/**
 * The user's keyboard layout, for the map in Settings → Keyboard shortcuts: what each key types, and which key types a
 * character. Without a layout (a browser with no Keyboard Map API) it's US QWERTY, the map's own labels.
 */

/**
 * What each key types without modifiers, by its position (`KeyboardEvent.code` → character), as
 * `navigator.keyboard.getLayoutMap()` gives it. It lists only the keys that type characters.
 */
export type KeyboardLayoutMap = ReadonlyMap<string, string>;

const US_ROWS: readonly [readonly string[], string][] = [
  [['Backquote', ...digitCodes(), 'Minus', 'Equal'], '`1234567890-='],
  [
    [...letterCodes('QWERTYUIOP'), 'BracketLeft', 'BracketRight', 'Backslash'],
    'qwertyuiop[]\\',
  ],
  [[...letterCodes('ASDFGHJKL'), 'Semicolon', 'Quote'], "asdfghjkl;'"],
  [[...letterCodes('ZXCVBNM'), 'Comma', 'Period', 'Slash'], 'zxcvbnm,./'],
];

function digitCodes(): string[] {
  return [...'1234567890'].map(d => `Digit${d}`);
}

function letterCodes(letters: string): string[] {
  return [...letters].map(l => `Key${l}`);
}

/** Builds a layout from rows of key codes and the characters they type, one per code. */
export function layoutFromRows(
  rows: readonly (readonly [readonly string[], string])[],
): KeyboardLayoutMap {
  const map = new Map<string, string>();

  for (const [codes, chars] of rows) {
    const typed = [...chars];
    codes.forEach((code, i) => {
      if (typed[i] !== undefined) map.set(code, typed[i]);
    });
  }

  return map;
}

/** US QWERTY, the layout the map falls back to. */
export const US_LAYOUT: KeyboardLayoutMap = layoutFromRows(US_ROWS);

/** Characters US QWERTY types with Shift, and the key that types them, for characters no key types without it. */
const US_SHIFTED: Readonly<Record<string, string>> = {
  '~': 'Backquote',
  '!': 'Digit1',
  '@': 'Digit2',
  '#': 'Digit3',
  $: 'Digit4',
  '%': 'Digit5',
  '^': 'Digit6',
  '&': 'Digit7',
  '*': 'Digit8',
  '(': 'Digit9',
  ')': 'Digit0',
  _: 'Minus',
  '+': 'Equal',
  '{': 'BracketLeft',
  '}': 'BracketRight',
  '|': 'Backslash',
  ':': 'Semicolon',
  '"': 'Quote',
  '<': 'Comma',
  '>': 'Period',
  '?': 'Slash',
};

/** A character as a keycap prints it: letters upper case (but ß, whose upper case is two letters). */
function printed(char: string): string {
  const upper = char.toUpperCase();

  return [...upper].length === 1 ? upper : char;
}

/** The character the key at `code` types on `layout` (US QWERTY when null), or undefined for keys that type none. */
export function layoutChar(
  code: string,
  layout: KeyboardLayoutMap | null,
): string | undefined {
  return layout?.get(code) || US_LAYOUT.get(code);
}

/** The label of the key at `code` on `layout`: `'A'` for KeyQ on AZERTY; undefined for keys that type nothing. */
export function keyLabelAt(
  code: string,
  layout: KeyboardLayoutMap | null,
): string | undefined {
  const char = layoutChar(code, layout);

  return char === undefined ? undefined : printed(char);
}

/** The key that types `char` on `layout` without Shift, letters in either case; undefined when none does. */
function codeOn(char: string, layout: KeyboardLayoutMap): string | undefined {
  const wanted = char.toLowerCase();

  for (const [code, typed] of layout) {
    if (typed.toLowerCase() === wanted) return code;
  }

  return undefined;
}

/** Whether a key on `layout` (US QWERTY when null) types `char` without Shift. */
export function layoutTypes(
  char: string,
  layout: KeyboardLayoutMap | null,
): boolean {
  return (
    [...char].length === 1 && codeOn(char, layout ?? US_LAYOUT) !== undefined
  );
}

/**
 * The key that types `char` (`KeyboardEvent.code`): the one that types it without Shift on `layout`, else where US
 * QWERTY has it (so `'1'` on AZERTY, which needs Shift, is still the 1 key). Undefined for named keys like `'Enter'`.
 */
export function codeForChar(
  char: string,
  layout: KeyboardLayoutMap | null,
): string | undefined {
  if ([...char].length !== 1) return undefined;

  return (
    (layout && codeOn(char, layout)) ??
    codeOn(char, US_LAYOUT) ??
    US_SHIFTED[char]
  );
}

/** Whether two layouts type the same characters, so a re-read that changed nothing keeps the old one. */
export function sameLayout(
  a: KeyboardLayoutMap | null,
  b: KeyboardLayoutMap | null,
): boolean {
  if (a === b) return true;
  if (!a || !b || a.size !== b.size) return false;

  for (const [code, char] of a) {
    if (b.get(code) !== char) return false;
  }

  return true;
}
