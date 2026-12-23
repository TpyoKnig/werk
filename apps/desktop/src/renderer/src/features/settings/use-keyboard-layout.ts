import {useEffect, useState} from 'react';

import {type KeyboardLayoutMap, sameLayout} from './keyboard-layout';

/** The Keyboard Map API, which Chromium has and TypeScript's DOM types don't. */
interface NavigatorKeyboard {
  getLayoutMap(): Promise<KeyboardLayoutMap>;
  addEventListener?(type: 'layoutchange', listener: () => void): void;
  removeEventListener?(type: 'layoutchange', listener: () => void): void;
}

/**
 * The user's keyboard layout, read again when the window regains focus (they may have switched it elsewhere) or the
 * layout changes. Null until it's read, and where the browser can't tell: the map then shows US QWERTY.
 */
export function useKeyboardLayout(): KeyboardLayoutMap | null {
  const [layout, setLayout] = useState<KeyboardLayoutMap | null>(null);

  useEffect(() => {
    const keyboard = (navigator as {keyboard?: NavigatorKeyboard}).keyboard;
    if (!keyboard?.getLayoutMap) return;
    let live = true;

    const read = () => {
      keyboard.getLayoutMap().then(
        map => {
          if (!live) return;
          const next = new Map(map);
          setLayout(prev => (sameLayout(prev, next) ? prev : next));
        },
        () => {},
      );
    };

    read();
    window.addEventListener('focus', read);
    keyboard.addEventListener?.('layoutchange', read);

    return () => {
      live = false;
      window.removeEventListener('focus', read);
      keyboard.removeEventListener?.('layoutchange', read);
    };
  }, []);

  return layout;
}
