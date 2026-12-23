// Trusted input over CDP: real mouse and key events, so focus, hover and shortcuts behave as for a user.

const MODIFIERS = {Alt: 1, Control: 2, Ctrl: 2, Meta: 4, Cmd: 4, Shift: 8};

/** Named keys: [code, windowsVirtualKeyCode, text]. */
const NAMED = {
  Enter: ['Enter', 13, '\r'],
  Escape: ['Escape', 27],
  Tab: ['Tab', 9],
  Backspace: ['Backspace', 8],
  Delete: ['Delete', 46],
  Space: ['Space', 32, ' '],
  ArrowUp: ['ArrowUp', 38],
  ArrowDown: ['ArrowDown', 40],
  ArrowLeft: ['ArrowLeft', 37],
  ArrowRight: ['ArrowRight', 39],
  Home: ['Home', 36],
  End: ['End', 35],
  PageUp: ['PageUp', 33],
  PageDown: ['PageDown', 34],
};

const PUNCT = {
  ',': ['Comma', 188],
  '.': ['Period', 190],
  '/': ['Slash', 191],
  ';': ['Semicolon', 186],
  "'": ['Quote', 222],
  '[': ['BracketLeft', 219],
  ']': ['BracketRight', 221],
  '\\': ['Backslash', 220],
  '-': ['Minus', 189],
  '=': ['Equal', 187],
  '`': ['Backquote', 192],
};

/**
 * Parses "Meta+K", "Shift+Tab", "Enter", "Control+`" into the fields Input.dispatchKeyEvent takes.
 * Text is only sent for unmodified (or Shift-only) printable keys, as a real keyboard does.
 */
export function parseKey(spec) {
  const parts = spec.split('+');
  // "Meta++" means the plus key.
  if (spec.endsWith('++')) parts.splice(-2, 2, '+');
  const keyName = parts.pop();
  let modifiers = 0;

  for (const m of parts) {
    const bit = MODIFIERS[m[0].toUpperCase() + m.slice(1).toLowerCase()];
    if (!bit) throw new Error(`unknown modifier "${m}" in "${spec}"`);
    modifiers |= bit;
  }

  const shift = Boolean(modifiers & 8);
  const commandish = Boolean(modifiers & (1 | 2 | 4));

  if (NAMED[keyName]) {
    const [code, vk, text] = NAMED[keyName];

    return {
      key: keyName === 'Space' ? ' ' : keyName,
      code,
      windowsVirtualKeyCode: vk,
      modifiers,
      text: commandish ? undefined : text,
    };
  }

  if (/^F\d{1,2}$/.test(keyName))
    return {
      key: keyName,
      code: keyName,
      windowsVirtualKeyCode: 111 + Number(keyName.slice(1)),
      modifiers,
    };

  if (keyName.length !== 1) throw new Error(`unknown key "${keyName}"`);

  let code;
  let vk;

  if (/[a-z]/i.test(keyName)) {
    code = `Key${keyName.toUpperCase()}`;
    vk = keyName.toUpperCase().charCodeAt(0);
  } else if (/\d/.test(keyName)) {
    code = `Digit${keyName}`;
    vk = keyName.charCodeAt(0);
  } else if (PUNCT[keyName]) [code, vk] = PUNCT[keyName];
  else [code, vk] = ['', keyName.charCodeAt(0)];

  const key =
    shift && /[a-z]/.test(keyName)
      ? keyName.toUpperCase()
      : keyName.toLowerCase();

  return {
    key,
    code,
    windowsVirtualKeyCode: vk,
    modifiers,
    text: commandish ? undefined : key,
  };
}

/**
 * Editing chords macOS runs itself, outside the page, so a key event sent over the protocol doesn't do them: the
 * command goes with the key instead.
 */
const EDITING = {a: 'selectAll', c: 'copy'};

export async function press(cdp, spec) {
  for (const chord of spec.split(/\s+/).filter(Boolean)) {
    const k = parseKey(chord);
    const command = k.modifiers === MODIFIERS.Meta ? EDITING[k.key] : undefined;
    const base = {
      key: k.key,
      code: k.code,
      windowsVirtualKeyCode: k.windowsVirtualKeyCode,
      nativeVirtualKeyCode: k.windowsVirtualKeyCode,
      modifiers: k.modifiers,
    };

    await cdp.send('Input.dispatchKeyEvent', {
      type: k.text ? 'keyDown' : 'rawKeyDown',
      ...base,
      ...(k.text ? {text: k.text, unmodifiedText: k.text} : {}),
      ...(command ? {commands: [command]} : {}),
    });

    await cdp.send('Input.dispatchKeyEvent', {type: 'keyUp', ...base});
  }
}

export async function click(cdp, x, y, {button = 'left', clickCount = 1} = {}) {
  await cdp.send('Input.dispatchMouseEvent', {type: 'mouseMoved', x, y});

  for (let i = 1; i <= clickCount; i++) {
    for (const type of ['mousePressed', 'mouseReleased'])
      await cdp.send('Input.dispatchMouseEvent', {
        type,
        x,
        y,
        button,
        buttons: type === 'mousePressed' ? (button === 'right' ? 2 : 1) : 0,
        clickCount: i,
      });
  }
}

export async function hover(cdp, x, y) {
  await cdp.send('Input.dispatchMouseEvent', {type: 'mouseMoved', x, y});
}

/**
 * Drags from one point to another through the page's own drag and drop (`draggable` elements). The press and the
 * first moves start the drag, which the browser hands over instead of running it itself: a native drag would take
 * the mouse away from the protocol. Its enter, moves and drop are then dispatched where a real drag would deliver
 * them. `held` runs while the element is held over the target, before it's dropped (a screenshot of where it would
 * land). With `cancel` it's then let go without a drop, as with Escape, so the page stays as it was.
 *
 * Where the press starts no drag and drop (a resize handle, a slider), the pointer is moved to the target with the
 * button down and released there instead (back where it started with `cancel`). Returns which it was: 'drop' or
 * 'pointer'.
 */
export async function drag(cdp, from, to, held, {cancel = false} = {}) {
  const wait = ms => new Promise(r => setTimeout(r, ms));
  let data = null;
  let finished = false;
  cdp.on('Input.dragIntercepted', p => (data = p.data));

  const mouse = (type, at, buttons) =>
    cdp.send('Input.dispatchMouseEvent', {
      type,
      x: at.x,
      y: at.y,
      button: 'left',
      buttons,
      clickCount: type === 'mouseMoved' ? 0 : 1,
    });

  await cdp.send('Input.setInterceptDrags', {enabled: true});

  try {
    await mouse('mouseMoved', from, 0);
    await mouse('mousePressed', from, 1);

    // A drag starts once the pointer has moved a few pixels with the button down.
    for (const d of [4, 12, 24]) {
      await mouse('mouseMoved', {x: from.x + d, y: from.y + d / 2}, 1);
      await wait(40);
    }

    for (let i = 0; i < 20 && !data; i++) await wait(50);

    if (!data) {
      for (const t of [0.25, 0.5, 0.75, 1]) {
        await mouse(
          'mouseMoved',
          {x: from.x + (to.x - from.x) * t, y: from.y + (to.y - from.y) * t},
          1,
        );

        await wait(40);
      }

      await held?.();
      if (cancel) await mouse('mouseMoved', from, 1);
      await mouse('mouseReleased', cancel ? from : to, 0);
      finished = true;

      return 'pointer';
    }

    // What the page shows while something is dragged (drop areas) is drawn after the drag starts.
    await wait(200);
    const over = type =>
      cdp.send('Input.dispatchDragEvent', {type, x: to.x, y: to.y, data});

    await over('dragEnter');

    for (let i = 0; i < 3; i++) {
      await over('dragOver');
      await wait(60);
    }

    await held?.();
    await over(cancel ? 'dragCancel' : 'drop');
    await mouse('mouseReleased', to, 0);
    finished = true;

    return 'drop';
  } finally {
    // Whatever failed on the way (the screenshot, a lost connection), nothing is left held: the page would stay
    // mid-drag, with its drop areas over everything.
    if (!finished) {
      if (data)
        await cdp
          .send('Input.dispatchDragEvent', {
            type: 'dragCancel',
            x: from.x,
            y: from.y,
            data,
          })
          .catch(() => {});

      await mouse('mouseReleased', from, 0).catch(() => {});
    }

    await cdp.send('Input.setInterceptDrags', {enabled: false}).catch(() => {});
  }
}

export async function insertText(cdp, text) {
  await cdp.send('Input.insertText', {text});
}
