/** Gets the character of the window shortcut's key, e.g. `'w'` for Cmd+W. */
type WindowKeyHandler = (char: string) => void;

let activeHandler: WindowKeyHandler | null = null;

/** True while Settings → Shortcuts is open and capturing keys for the interactive map. */
export function isShortcutsCaptureActive(): boolean {
  return activeHandler !== null;
}

/** Routes a main-process window shortcut (`Cmd+W/N/T/,`) to the active Shortcuts map when open. */
export function captureWindowShortcut(char: string): boolean {
  if (!activeHandler) return false;
  activeHandler(char);

  return true;
}

/** Registers the Shortcuts tab as the active key-capture consumer until the returned cleanup runs. */
export function registerShortcutsCapture(
  onWindowKey: WindowKeyHandler,
): () => void {
  activeHandler = onWindowKey;

  return () => {
    if (activeHandler === onWindowKey) activeHandler = null;
  };
}
