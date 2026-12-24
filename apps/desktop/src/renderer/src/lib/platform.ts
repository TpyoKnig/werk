/** Whether the user's machine is a Mac, so its keys are Cmd and Option rather than Ctrl and Alt. */
export const IS_MAC =
  typeof navigator !== 'undefined' && navigator.platform.startsWith('Mac');

/** The user's machine as Node names it, for keys that differ by platform; any that isn't macOS or Windows is Linux's. */
export const PLATFORM: 'darwin' | 'linux' | 'win32' = IS_MAC
  ? 'darwin'
  : typeof navigator !== 'undefined' && navigator.platform.startsWith('Win')
    ? 'win32'
    : 'linux';

export interface PlatformUiCopy {
  /** Short name of the OS file manager (e.g. Finder, Explorer, file manager). */
  fileManager: string;
  /** Right padding on the custom title bar to clear native window controls. */
  barRightPadding: string;
  /** Description of the local OS sandbox toggle in Settings. */
  localSandboxDescription: string;
}

const DEFAULT_SANDBOX_DESC =
  'Limit local shell commands to the workspace and temp folders with the OS sandbox. Full access threads always run unsandboxed.';

const PLATFORM_UI: Record<string, PlatformUiCopy> = {
  darwin: {
    fileManager: 'Finder',
    barRightPadding: 'pr-2',
    localSandboxDescription: DEFAULT_SANDBOX_DESC,
  },
  win32: {
    fileManager: 'Explorer',
    barRightPadding: 'pr-[140px]',
    localSandboxDescription:
      'Runs native Windows commands with dropped privileges, job-object process containment, and low-integrity read-only mode. Full access bypasses isolation.',
  },
  linux: {
    fileManager: 'file manager',
    barRightPadding: 'pr-2',
    localSandboxDescription:
      'Requires Bubblewrap and user namespaces. Commands use workspace and approved folders, with private home and temp folders. Full access bypasses isolation.',
  },
};

/** Declarative OS UI labels and chrome sizing, so components don't branch on platform strings. */
export function platformUi(os: string = PLATFORM): PlatformUiCopy {
  return PLATFORM_UI[os] ?? PLATFORM_UI.linux!;
}
