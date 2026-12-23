// The contract this package implements lives in @n8n-werk/protocol, so core depends on it rather than on this package.
export type {
  DirEntry,
  ExecOptions,
  ExecResult,
  FileStat,
  Location,
  Mount,
  Platform,
  RunOptions,
  RunResult,
  Sandbox,
} from '@n8n-werk/protocol';

export type IsolationMode = 'auto' | 'seatbelt' | 'bubblewrap' | 'none';

export interface LocalSandboxOptions {
  /** A single folder. Ignored when `mounts` is given. */
  root?: string;
  mounts?: {name: string; path: string}[];
  isolation?: IsolationMode;
  /** `true` is `"full"`, `false` is `"off"`. `"git"` limits ports on macOS and blocks networking on Linux. */
  allowNetwork?: boolean | 'off' | 'git' | 'full';
  maxOutputBytes?: number;
  /** Extra folders mounted read-only inside the Linux sandbox (e.g. learned skill directories). */
  readOnly?: readonly string[];
  /**
   * Nothing in the mounts or approved folders can be written: `writeFile` throws, and commands run only under OS
   * isolation that keeps them out of those folders (temp dirs stay writable) and that no command can leave. Without
   * such isolation commands are refused; files can still be read.
   */
  readOnlyMounts?: boolean;
  /** Saved outputs and job logs belonging to this thread, shared across its Bubblewrap sessions. */
  toolOutputFiles?: Set<string>;
  /** The app's own secret files and folders: file tools refuse them, and Seatbelt commands can't read or write them. */
  hidden?: readonly string[];
}
