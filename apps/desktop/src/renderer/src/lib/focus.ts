/** The composer's text box, marked by `composer-input.tsx`: what focus helpers and Vim-style navigation look for. */
export const COMPOSER_INPUT = '[data-composer-input]';

/** A pane's content in the thread area, marked with its id. */
export const PANE_CONTENT = '[data-pane-content]';

/**
 * What a pane of the thread area shows that `el` is part of: the conversation's box or a tab's, each marked with
 * `data-pane-content` and its id. With the area split more than one is in view, and the keyboard is in one of them.
 */
export const paneContentOf = (el: Element | null): HTMLElement | null =>
  el?.closest<HTMLElement>(PANE_CONTENT) ?? null;

/**
 * Puts the keyboard in the composer inside `box` (the conversation's), after what's written there, where the typing
 * goes on. False when there's none to take it: a conversation that can't be written to.
 */
export function focusComposerIn(box: Element | null | undefined): boolean {
  const composer = box?.querySelector<HTMLElement>(COMPOSER_INPUT);
  if (!composer) return false;

  composer.focus({preventScroll: true});
  const selection = window.getSelection();
  selection?.selectAllChildren(composer);
  selection?.collapseToEnd();

  return true;
}

/**
 * Whether the user is at work outside `within`: a field or text box holds the focus with text in it, or the keyboard
 * is in another pane. There it counts whatever it's on: a terminal and an editor take their keys through a field
 * that's always empty, and a tab of that pane's strip or its close button is a press of Enter away from acting.
 */
function workingElsewhere(within: Element | null): boolean {
  const at = document.activeElement;
  if (!(at instanceof HTMLElement) || within?.contains(at)) return false;

  const pane = paneContentOf(at);
  if (pane && within && !pane.contains(within)) return true;

  // A pane's strip sits in its frame (`data-pane`), which names what the pane shows (`data-front`).
  const strip = pane
    ? undefined
    : at.closest<HTMLElement>('[data-pane]')?.dataset.front;

  if (
    strip !== undefined &&
    within &&
    paneContentOf(within)?.dataset.paneContent !== strip
  )
    return true;

  if (at instanceof HTMLInputElement || at instanceof HTMLTextAreaElement)
    return at.value !== '';

  return (
    at.isContentEditable &&
    (at.textContent !== '' ||
      at.querySelector('[contenteditable="false"]') !== null)
  );
}

/**
 * Gives the keys to something that just appeared on its own (a card the agent put in the transcript), so it can be
 * answered from the keyboard, unless the user is at work somewhere else: a half-written message keeps the focus, as
 * does a terminal or a file in the pane beside the conversation, and their Enter never lands on the card. `within`
 * is the card when `el` is a field inside it.
 */
export function focusArrived(
  el: HTMLElement | null | undefined,
  within: Element | null = el ?? null,
): void {
  if (el && !workingElsewhere(within)) el.focus({preventScroll: true});
}

let steppingSidebar = false;
let steppedSidebarRow: Element | null = null;

/**
 * Runs `open` while marking `row` as the sidebar thread row stepped to with ArrowUp/ArrowDown, so a
 * new-thread composer mounting for that row doesn't steal focus until the user presses Enter or acts elsewhere.
 */
export function stepSidebarRow(row: Element, open: () => void): void {
  steppedSidebarRow = row;
  steppingSidebar = true;

  try {
    open();
  } finally {
    steppingSidebar = false;
  }
}

/** True synchronously while ArrowUp/ArrowDown sidebar navigation is opening a row. */
export function isSteppingSidebarRow(): boolean {
  return steppingSidebar;
}

/** Clears the sidebar-stepped row marker when the user leaves keyboard stepping (e.g. Enter or New thread). */
export function clearSteppedSidebarRow(): void {
  steppedSidebarRow = null;
}

/** True when focus is still on the sidebar row last stepped to with ArrowUp/ArrowDown. */
export function isSteppedSidebarRowFocused(): boolean {
  return (
    steppedSidebarRow !== null &&
    typeof document !== 'undefined' &&
    document.activeElement === steppedSidebarRow
  );
}
