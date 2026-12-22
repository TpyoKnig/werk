/** Whether the user's machine is a Mac, so its keys are Cmd and Option rather than Ctrl and Alt. */
export const IS_MAC =
  typeof navigator !== 'undefined' && navigator.platform.startsWith('Mac');

/** The user's machine as Node names it, for keys that differ by platform; any that isn't macOS or Windows is Linux's. */
export const PLATFORM: 'darwin' | 'linux' | 'win32' = IS_MAC
  ? 'darwin'
  : typeof navigator !== 'undefined' && navigator.platform.startsWith('Win')
    ? 'win32'
    : 'linux';
