/**
 * Where Vim-style navigation says its mode. A line of the page that has room for it (the one under the composer,
 * beside the thread's cost) leaves a slot here, and the indicator draws itself in the slot that's on screen; with
 * none, on a page that has no such line, it falls back to the window's corner.
 */
import {useSyncExternalStore} from 'react';

const slots = new Set<HTMLElement>();
const listeners = new Set<() => void>();
let current: HTMLElement | null = null;

/** A slot is empty until it's drawn in, so it's the line around it that says whether it can be seen. */
function onScreen(slot: HTMLElement): boolean {
  const line = slot.parentElement;
  if (!line || slot.closest('[inert]')) return false;
  const box = line.getBoundingClientRect();

  return box.width > 0 && box.height > 0;
}

/**
 * Looks again for the slot that's on screen. A tab that covers the conversation hides its line with no event to
 * say so, so the listener asks after each key, click and move of the keyboard.
 */
export function refreshModeSlot(): void {
  const next = [...slots].find(onScreen) ?? null;
  if (next === current) return;
  current = next;
  for (const listener of listeners) listener();
}

/** Offers a place to say the mode in; the return takes it back. */
export function addModeSlot(slot: HTMLElement): () => void {
  slots.add(slot);
  refreshModeSlot();

  return () => {
    slots.delete(slot);
    refreshModeSlot();
  };
}

function subscribe(listener: () => void) {
  listeners.add(listener);

  return () => {
    listeners.delete(listener);
  };
}

/** The slot to draw the mode in, or null when no line on screen has one. */
export const useModeSlot = (): HTMLElement | null =>
  useSyncExternalStore(subscribe, () => current);
