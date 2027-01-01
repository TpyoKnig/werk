import {statSync} from 'node:fs';

/**
 * Like `fileVersion`, but also differs when two saves share an mtime (Linux stamps files with a coarse clock): an
 * atomic replacement is another inode. '' if the file doesn't exist or can't be looked at.
 */
export function fileStamp(path: string): string {
  try {
    const stat = statSync(path, {bigint: true});

    return `${stat.ino}:${stat.mtimeNs}:${stat.size}`;
  } catch {
    return '';
  }
}

/** Changes whenever the file is written, by this or another running copy of the app; 0 if it doesn't exist. */
export function fileVersion(path: string): number {
  try {
    return statSync(path).mtimeMs;
  } catch {
    return 0;
  }
}
