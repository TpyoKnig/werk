import {useSyncExternalStore} from 'react';

/** Whether Vim-style navigation is on: a normal mode for moving around and an insert mode for typing. Off by default. */
const STORAGE_KEY = 'rokura:vim-mode';
const listeners = new Set<() => void>();
// Holds the choice for the session when localStorage is unavailable.
let fallback = false;

function subscribe(listener: () => void): () => void {
  listeners.add(listener);

  // Another window changing it; a cleared storage fires with a null key.
  const onStorage = (event: StorageEvent) => {
    if (event.key === STORAGE_KEY || !event.key) listener();
  };

  window.addEventListener('storage', onStorage);

  return () => {
    listeners.delete(listener);
    window.removeEventListener('storage', onStorage);
  };
}

function getVimMode(): boolean {
  try {
    return localStorage.getItem(STORAGE_KEY) === '1';
  } catch {
    return fallback;
  }
}

export function setVimMode(value: boolean): void {
  fallback = value;

  try {
    localStorage.setItem(STORAGE_KEY, value ? '1' : '0');
  } catch {
    // Keep the choice for this session when storage is unavailable.
  }

  for (const listener of listeners) listener();
}

export function useVimMode(): boolean {
  return useSyncExternalStore(subscribe, getVimMode);
}
