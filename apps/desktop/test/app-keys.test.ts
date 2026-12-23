import assert from 'node:assert/strict';
import {test} from 'node:test';

import {
  windowKeyPush,
  windowMouseNav,
  windowTabKey,
} from '../src/main/window-keys.ts';

const input = (key: string, mods: Partial<Record<string, boolean>> = {}) => ({
  type: 'keyDown',
  key,
  meta: false,
  control: false,
  alt: false,
  shift: false,
  ...mods,
});

test('main sends Cmd+W, Cmd+N, Cmd+T and Cmd+, to the page on macOS, Ctrl elsewhere', () => {
  assert.equal(windowKeyPush(input('w', {meta: true}), 'darwin'), 'closeKey');
  assert.equal(windowKeyPush(input('n', {meta: true}), 'darwin'), 'newKey');
  assert.equal(windowKeyPush(input('T', {meta: true}), 'darwin'), 'newTabKey');
  assert.equal(
    windowKeyPush(input(',', {meta: true}), 'darwin'),
    'settingsKey',
  );

  assert.equal(
    windowKeyPush(input(',', {control: true}), 'linux'),
    'settingsKey',
  );

  assert.equal(windowKeyPush(input('w', {control: true}), 'win32'), 'closeKey');
});

test('main leaves other keys, extra modifiers, the wrong modifier and key-ups alone', () => {
  assert.equal(windowKeyPush(input('k', {meta: true}), 'darwin'), null);
  assert.equal(windowKeyPush(input(','), 'darwin'), null);
  assert.equal(windowKeyPush(input(',', {control: true}), 'darwin'), null);
  assert.equal(windowKeyPush(input(',', {meta: true}), 'linux'), null);
  assert.equal(
    windowKeyPush(input(',', {meta: true, control: true}), 'darwin'),
    null,
  );

  assert.equal(
    windowKeyPush(input(',', {meta: true, alt: true}), 'darwin'),
    null,
  );

  assert.equal(
    windowKeyPush(input('<', {meta: true, shift: true}), 'darwin'),
    null,
  );

  assert.equal(
    windowKeyPush({...input(',', {meta: true}), type: 'keyUp'}, 'darwin'),
    null,
  );
});

test('main maps mouse Back and Forward side buttons on press and release, and leaves other mouse events alone', () => {
  assert.equal(windowMouseNav({type: 'mouseDown', button: 'back'}), 'back');
  assert.equal(windowMouseNav({type: 'mouseUp', button: 'back'}), 'back');
  assert.equal(
    windowMouseNav({type: 'mouseDown', button: 'forward'}),
    'forward',
  );

  assert.equal(windowMouseNav({type: 'mouseUp', button: 'forward'}), 'forward');

  assert.equal(windowMouseNav({type: 'mouseUp', button: 'left'}), null);
  assert.equal(windowMouseNav({type: 'mouseUp', button: 'middle'}), null);
  assert.equal(windowMouseNav({type: 'mouseUp', button: 'right'}), null);
  assert.equal(windowMouseNav({type: 'mouseMove', button: 'back'}), null);
  assert.equal(windowMouseNav({type: 'mouseWheel', button: 'back'}), null);
  assert.equal(windowMouseNav({type: 'mouseUp'}), null);
});

test('main maps Slack/Discord workspace (Cmd+1…9) and tab (Ctrl+Tab, Cmd+Shift+[ / ]) shortcuts across platforms', () => {
  assert.deepEqual(windowTabKey(input('Tab', {control: true}), 'darwin'), {
    kind: 'cycle',
    step: 1,
  });

  assert.deepEqual(
    windowTabKey(input('Tab', {control: true, shift: true}), 'darwin'),
    {kind: 'cycle', step: -1},
  );

  assert.deepEqual(
    windowTabKey(
      {...input('{', {meta: true, shift: true}), code: 'BracketLeft'},
      'darwin',
    ),
    {kind: 'cycle', step: -1},
  );

  assert.deepEqual(
    windowTabKey(
      {...input('}', {meta: true, shift: true}), code: 'BracketRight'},
      'darwin',
    ),
    {kind: 'cycle', step: 1},
  );

  assert.deepEqual(
    windowTabKey(
      {...input('[', {control: true, shift: true}), code: 'BracketLeft'},
      'linux',
    ),
    {kind: 'cycle', step: -1},
  );

  assert.deepEqual(
    windowTabKey({...input('1', {meta: true}), code: 'Digit1'}, 'darwin'),
    {kind: 'workspace', index: 1},
  );

  assert.deepEqual(
    windowTabKey({...input('9', {meta: true}), code: 'Digit9'}, 'darwin'),
    {kind: 'workspace', index: 9},
  );

  assert.deepEqual(
    windowTabKey({...input('3', {control: true}), code: 'Digit3'}, 'win32'),
    {kind: 'workspace', index: 3},
  );

  // Unshifted Cmd+[ / ] stays free for Back/Forward; wrong modifiers and keyUp miss.
  assert.equal(
    windowTabKey({...input('[', {meta: true}), code: 'BracketLeft'}, 'darwin'),
    null,
  );

  assert.equal(
    windowTabKey({...input(']', {meta: true}), code: 'BracketRight'}, 'darwin'),
    null,
  );

  assert.equal(
    windowTabKey(
      {...input('1', {meta: true, shift: true}), code: 'Digit1'},
      'darwin',
    ),
    null,
  );

  assert.equal(
    windowTabKey({...input('Tab', {control: true}), type: 'keyUp'}, 'darwin'),
    null,
  );
});

test('main maps Cmd+Option+Left / Right to Back and Forward on macOS, Ctrl+Alt elsewhere', () => {
  const back = {kind: 'history', direction: 'back'};
  const forward = {kind: 'history', direction: 'forward'};
  const mac = {meta: true, alt: true};
  const win = {control: true, alt: true};

  assert.deepEqual(windowTabKey(input('ArrowLeft', mac), 'darwin'), back);
  assert.deepEqual(windowTabKey(input('ArrowRight', mac), 'darwin'), forward);

  for (const platform of ['linux', 'win32']) {
    assert.deepEqual(windowTabKey(input('ArrowLeft', win), platform), back);
    assert.deepEqual(windowTabKey(input('ArrowRight', win), platform), forward);
    assert.equal(windowTabKey(input('ArrowLeft', mac), platform), null);
  }

  // The text caret's own keys (by word, to the line's end, selecting) stay the caret's.
  for (const mods of [
    {},
    {alt: true},
    {meta: true},
    {...mac, shift: true},
    {...mac, control: true},
    win,
  ])
    assert.equal(windowTabKey(input('ArrowLeft', mods), 'darwin'), null);

  assert.equal(
    windowTabKey({...input('ArrowLeft', mac), type: 'keyUp'}, 'darwin'),
    null,
  );
});
