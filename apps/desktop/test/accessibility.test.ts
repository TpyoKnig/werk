/// <reference lib="dom" />
import assert from 'node:assert/strict';
import {test} from 'node:test';

import {
  applyAccessibility,
  increasedContrast,
  reducedMotion,
  screenReaderEnabled,
  setAccessibility,
  subscribeAccessibility,
} from '../src/renderer/src/lib/accessibility.ts';
import {flash, scrollBehavior} from '../src/renderer/src/lib/motion.ts';
import {
  BUILT_IN_PHRASES,
  DEFAULT_PHRASES,
  MAX_PHRASE_LENGTH,
  MAX_PHRASES,
  cleanPhrases,
  getPhrases,
  getWords,
  isRotatingWords,
  resetPhrases,
  setPhrases,
  setWorkingWords,
} from '../src/renderer/src/lib/working-words.ts';

const values = new Map<string, string>();
const attributes = new Map<string, boolean>();
const styles: {
  id: string;
  textContent: string;
  before: (el: StyleEl) => void;
}[] = [];

type StyleEl = (typeof styles)[number];
const motion = Object.assign(new EventTarget(), {matches: false});
const contrast = Object.assign(new EventTarget(), {matches: false});
const view = Object.assign(new EventTarget(), {
  matchMedia: (query: string) => (query.includes('motion') ? motion : contrast),
});

const storage = {
  getItem: (key: string) => values.get(key) ?? null,
  setItem: (key: string, value: string) => values.set(key, value),
  removeItem: (key: string) => void values.delete(key),
};

const makeStyle = (): StyleEl => {
  const el: StyleEl = {
    id: '',
    textContent: '',
    before: (other: StyleEl) => {
      const idx = styles.indexOf(el);
      if (idx >= 0) styles.splice(idx, 0, other);
    },
  };

  return el;
};

Object.defineProperties(globalThis, {
  localStorage: {value: storage},
  window: {value: view},
  document: {
    value: {
      documentElement: {
        dataset: {} as Record<string, string>,
        classList: {toggle: () => {}},
        toggleAttribute: attributes.set.bind(attributes),
      },
      head: {append: (el: StyleEl) => styles.push(el)},
      createElement: () => makeStyle(),
      getElementById: (id: string) => styles.find(s => s.id === id) ?? null,
    },
  },
});

test('Loop follows device changes, then keeps an explicit preference across windows', () => {
  const key = 'rokura:accessibility';
  values.set(key, '{"screenReader":true,"reduceMotion":"false"}');
  applyAccessibility();
  applyAccessibility();
  assert.equal(styles.length, 1);
  assert.equal(styles[0]?.id, 'accessibility-contrast');
  assert.match(
    styles[0]?.textContent ?? '',
    /--color-muted:\s*var\(--color-ink\)/,
  );

  assert.match(styles[0]?.textContent ?? '', /--focus-ring-width:\s*3px/);
  assert.equal(screenReaderEnabled(), true);
  assert.equal(scrollBehavior(), 'smooth');
  let changes = 0;
  const unsubscribe = subscribeAccessibility(() => {
    changes++;
  });

  motion.matches = true;
  motion.dispatchEvent(new Event('change'));
  assert.equal(changes, 1);
  assert.equal(attributes.get('data-reduced-motion'), true);
  assert.equal(scrollBehavior(), 'instant');
  const calls: string[] = [];
  flash({
    scrollIntoView: ({behavior}: ScrollIntoViewOptions) =>
      calls.push(String(behavior)),
    animate: () => calls.push('animate'),
  } as unknown as HTMLElement);

  assert.deepEqual(calls, ['instant']);
  contrast.matches = true;
  contrast.dispatchEvent(new Event('change'));
  assert.equal(attributes.get('data-increased-contrast'), true);
  setAccessibility({reduceMotion: true, increaseContrast: true});
  assert.deepEqual(JSON.parse(values.get(key) ?? '{}'), {
    reduceMotion: true,
    increaseContrast: true,
    screenReader: true,
    announceProgress: true,
    showLineCounts: false,
  });

  motion.matches = false;
  contrast.matches = false;
  motion.dispatchEvent(new Event('change'));
  assert.equal(reducedMotion(), true);
  assert.equal(increasedContrast(), true);
  unsubscribe();
  values.set(key, 'invalid');
  view.dispatchEvent(Object.assign(new Event('storage'), {key}));
  assert.equal(screenReaderEnabled(), false);
  assert.equal(attributes.get('data-reduced-motion'), false);
  assert.equal(attributes.get('data-increased-contrast'), false);
  assert.equal(changes, 4);
});

test('Use the existing word preferences and save Off separately from motion', () => {
  const key = 'rokura:working-words';

  for (const value of ['plain', 'playful', 'custom', 'off']) {
    values.set(key, value);
    assert.equal(getWords(), value);
  }

  values.set(key, 'unknown');
  assert.equal(getWords(), 'playful');
  setWorkingWords('off');
  assert.equal(values.get(key), 'off');
  assert.equal(reducedMotion(), false);
});

test('Custom phrases fall back to defaults and persist', () => {
  const key = 'rokura:working-words-list';

  assert.deepEqual(getPhrases(), DEFAULT_PHRASES);
  assert.equal(DEFAULT_PHRASES.length, 5);
  setPhrases([' One ', '', 'Two']);
  assert.deepEqual(getPhrases(), ['One', 'Two']);
  values.set(key, 'not json');
  assert.deepEqual(getPhrases(), DEFAULT_PHRASES);
  setPhrases(['']);
  assert.deepEqual(getPhrases(), DEFAULT_PHRASES);
});

test('Custom phrases are stable until changed, reset to defaults', () => {
  setPhrases(['A', 'B']);
  assert.equal(getPhrases(), getPhrases());
  const first = getPhrases();
  setPhrases(['A', 'B', 'C']);
  assert.notEqual(getPhrases(), first);
  assert.deepEqual(getPhrases(), ['A', 'B', 'C']);
  assert.equal(
    JSON.parse(values.get('rokura:working-words-list') ?? '[]').length,
    3,
  );

  resetPhrases();
  assert.equal(values.has('rokura:working-words-list'), false);
  assert.deepEqual(getPhrases(), DEFAULT_PHRASES);
});

test('Custom phrases ignore non-string entries and survive blocked storage', t => {
  const key = 'rokura:working-words-list';
  values.set(key, JSON.stringify(['Keep', 3, null, '  ', ' Me ']));
  assert.deepEqual(getPhrases(), ['Keep', 'Me']);
  values.set(key, '{"not":"a list"}');
  assert.deepEqual(getPhrases(), DEFAULT_PHRASES);
  values.delete(key);
  t.mock.method(storage, 'setItem', () => {
    throw new Error('Storage blocked');
  });

  setPhrases(['Memory only']);
  assert.deepEqual(getPhrases(), ['Memory only']);
  resetPhrases();
});

test('Custom phrases deduplicate, clamp length and count, and sync across windows', () => {
  assert.deepEqual(DEFAULT_PHRASES, BUILT_IN_PHRASES.slice(0, 5));
  assert.equal(isRotatingWords('playful'), true);
  assert.equal(isRotatingWords('custom'), true);
  assert.equal(isRotatingWords('plain'), false);
  assert.equal(isRotatingWords('off'), false);

  assert.deepEqual(
    cleanPhrases(['One', 'Two', '  One  ', '', '   \t\r\n ', 'Three', 'Two']),
    ['One', 'Two', 'Three'],
  );

  const long = 'a'.repeat(MAX_PHRASE_LENGTH + 40);
  const cleanedLong = cleanPhrases([long]);
  assert.equal(cleanedLong[0]?.length, MAX_PHRASE_LENGTH);

  const many = Array.from({length: MAX_PHRASES + 25}, (_, i) => `Phrase ${i}`);
  assert.equal(cleanPhrases(many).length, MAX_PHRASES);

  // Whitespace-only input falls back to defaults.
  setPhrases(['   ', '\t', '\r\n']);
  assert.deepEqual(getPhrases(), DEFAULT_PHRASES);

  // Cross-window storage event refreshes cached phrases.
  const key = 'rokura:working-words-list';
  values.set(key, JSON.stringify(['From other window']));
  view.dispatchEvent(Object.assign(new Event('storage'), {key}));
  assert.deepEqual(getPhrases(), ['From other window']);

  resetPhrases();
  assert.deepEqual(getPhrases(), DEFAULT_PHRASES);
});

test('Increase contrast style stays after user theme styles in document head', async () => {
  values.set('rokura:theme-name', 'custom');
  values.set('rokura:theme-css', ':root { --color-muted: #888; }');
  const {applyTheme} = (await import(
    `../src/renderer/src/lib/theme.ts?a11y=${Date.now()}`
  )) as typeof import('../src/renderer/src/lib/theme.ts');

  applyTheme();
  assert.deepEqual(
    styles.map(s => s.id),
    ['user-theme', 'accessibility-contrast'],
  );
});

test('showLineCounts persists and syncs across windows via storage events', () => {
  const key = 'rokura:accessibility';
  setAccessibility({showLineCounts: true});
  assert.equal(JSON.parse(values.get(key) ?? '{}').showLineCounts, true);

  let notified = 0;
  const unsubscribe = subscribeAccessibility(() => {
    notified++;
  });

  values.set(key, JSON.stringify({showLineCounts: false}));
  view.dispatchEvent(Object.assign(new Event('storage'), {key}));
  assert.equal(notified, 1);

  setAccessibility({reduceMotion: false});
  assert.equal(JSON.parse(values.get(key) ?? '{}').showLineCounts, false);
  unsubscribe();
});

test('Preferences still work when the browser blocks storage', t => {
  const blocked = () => {
    throw new Error('Storage blocked');
  };

  t.mock.method(storage, 'getItem', blocked);
  t.mock.method(storage, 'setItem', blocked);
  setWorkingWords('plain');
  setAccessibility({reduceMotion: true});
  assert.equal(getWords(), 'plain');
  assert.equal(reducedMotion(), true);
});
