import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {join} from 'node:path';
import {test} from 'node:test';

const RENDERER = join(import.meta.dirname, '..', 'src', 'renderer', 'src');
const read = (path: string) => readFileSync(join(RENDERER, path), 'utf8');

/** The attribute Vim-style navigation puts on the root while it's on. */
const VIM_ON = /const VIM_ON = '([a-z-]+)'/.exec(
  read('features/vim/use-vim-navigation.ts'),
)?.[1];

test('the vim: variant is the root Vim-style navigation marks', () => {
  assert.equal(VIM_ON, 'data-vim-navigation');
  assert.match(
    read('styles/theme.css'),
    /@custom-variant vim \(&:where\(:root\[data-vim-navigation\] \*\)\);/,
  );
});

test("the sidebar's focus is drawn on its rows only in Vim-style navigation, and elsewhere as everywhere else", () => {
  const classes = read('features/sidebar/sidebar-parts.tsx').match(
    /[\w:[\]()&-]*(?:focus-visible|outline)[\w:[\]()&*=.-]*/g,
  );

  // The row actions' reveal on focus, which isn't a focus ring, is for everyone.
  const unscoped = (classes ?? []).filter(
    c =>
      !c.startsWith('vim:') &&
      c !== 'has-[:focus-visible]:not-sr-only' &&
      /[:-]/.test(c),
  );

  assert.ok((classes ?? []).some(c => c.startsWith('vim:')));
  assert.deepEqual(unscoped, []);
});

test("Increase contrast's focus ring leaves a sidebar row's button to its row only in Vim-style navigation", () => {
  const base = read('styles/base.css');
  assert.ok(!base.includes(':not([data-row-main])'));
  assert.ok(
    base.includes(
      ':focus-visible:not(:root[data-vim-navigation] [data-row-main])',
    ),
  );
});
