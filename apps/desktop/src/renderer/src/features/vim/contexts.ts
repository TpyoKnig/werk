/** Which mode a focused element puts the keyboard in, and which bindings apply there. Kept free of the DOM. */
import type {VimContext} from '@n8n-werk/protocol/host-api/vim-keymap';

import {NAV} from './nav-targets';

/** Normal mode moves around; insert mode leaves every key to what's being typed in. */
export type VimMode = 'normal' | 'insert';

/** The parts of the window the keyboard moves between. */
export type NavRegion = 'sidebar' | 'transcript' | 'composer' | 'panel';

/** What `focusKind` asks of the element with the keyboard; an element, or a stand-in for one in a test. */
interface TargetLike {
  closest?: (selector: string) => unknown;
}

/** Keep every key: a terminal's and an editor's are their own (Ctrl+L clears a shell), a frame's never get here. */
const OWN_KEYS = '.xterm, .monaco-editor, iframe, webview';
/** Over the window with keys of its own: a dialog (the palette), a menu, a picker's list. */
const OVERLAY =
  '[role="dialog"], [role="alertdialog"], [role="menu"], [role="listbox"]';

const TYPING =
  'input, textarea, select, [contenteditable]:not([contenteditable="false"]), [role="textbox"]';

/**
 * What the element with the keyboard does with keys: `own` and `overlay` keep them all, `typing` takes letters as
 * text, and `free` takes none, which is normal mode.
 */
export function focusKind(
  target: TargetLike | null,
): 'own' | 'overlay' | 'typing' | 'free' {
  if (typeof target?.closest !== 'function') return 'free';
  if (target.closest(OWN_KEYS)) return 'own';
  if (target.closest(OVERLAY)) return 'overlay';
  if (target.closest(TYPING)) return 'typing';

  return 'free';
}

export const modeOf = (target: TargetLike | null): VimMode =>
  focusKind(target) === 'free' ? 'normal' : 'insert';

/**
 * The part of the window an element is in, read from its ancestors alone: asked on every key, it never lays out the
 * page. The app's sidebar, not one an artefact draws inside its own pane.
 */
export function regionOf(target: TargetLike | null): NavRegion | null {
  if (typeof target?.closest !== 'function') return null;
  if (target.closest(NAV.composer)) return 'composer';
  const side = target.closest(NAV.sidebar) as TargetLike | null;
  if (side && !side.closest?.(NAV.paneContent)) return 'sidebar';
  if (target.closest(NAV.panel)) return 'panel';
  if (target.closest(NAV.transcript)) return 'transcript';

  return null;
}

/**
 * The contexts whose bindings apply, the most specific first. Normal mode outside the sidebar and the panel scrolls
 * the transcript, and on a card waiting for an answer has that card's keys first; in a terminal, an editor or a
 * dialog nothing applies.
 */
export function contextsFor(
  target: TargetLike | null,
  region: NavRegion | null,
): VimContext[] {
  const kind = focusKind(target);
  if (kind === 'own' || kind === 'overlay') return [];
  if (kind === 'typing')
    return region === 'composer' ? ['composer', 'anywhere'] : ['anywhere'];
  if (region === 'sidebar') return ['sidebar', 'normal', 'anywhere'];
  if (region === 'panel') return ['normal', 'anywhere'];
  if (typeof target?.closest === 'function' && target.closest(NAV.card))
    return ['card', 'transcript', 'normal', 'anywhere'];

  return ['transcript', 'normal', 'anywhere'];
}
