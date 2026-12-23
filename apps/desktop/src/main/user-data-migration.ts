import {execFile} from 'node:child_process';
import {
  existsSync,
  lstatSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import {dirname, join} from 'node:path';

import {APP_STATE_MARKERS} from '@n8n-werk/protocol/constants';

export interface UserDataResolution {
  dir: string;
  /** Old folder that still exists as a real directory next to `dir` (not a symlink). */
  leftBehind?: string;
  /** Set when an existing `n8n Loop` folder was just moved to `n8n Werk`. */
  migratedFrom?: string;
}

const WORKTREE_REPAIR_MARKER = '.worktree-repair-pending';

function isRealDir(p: string): boolean {
  try {
    const stat = lstatSync(p);

    return stat.isDirectory() && !stat.isSymbolicLink();
  } catch {
    return false;
  }
}

/** Whether `dir` contains actual app data rather than only Electron/Chromium stub folders (e.g. Cache, Crashpad). */
export function hasAppState(dir: string): boolean {
  if (!isRealDir(dir)) return false;

  return APP_STATE_MARKERS.some(marker => existsSync(join(dir, marker)));
}

/** Whether a previous `n8n Loop -> n8n Werk` migration still needs git worktree back-pointers repaired. */
export function needsWorktreeRepair(dataDir: string): boolean {
  return existsSync(join(dataDir, WORKTREE_REPAIR_MARKER));
}

function linkLegacyDir(target: string, linkPath: string): void {
  try {
    symlinkSync(
      target,
      linkPath,
      process.platform === 'win32' ? 'junction' : 'dir',
    );
  } catch {
    // Best-effort symlink; worktree repair still updates git pointers directly.
  }
}

function moveStubAside(werkDir: string, appData: string): boolean {
  try {
    const entries = readdirSync(werkDir);

    if (entries.length === 0) {
      rmSync(werkDir, {recursive: true, force: true});

      return true;
    }

    const backup = join(appData, `n8n Werk.stub-${Date.now()}`);
    renameSync(werkDir, backup);

    return true;
  } catch {
    return false;
  }
}

/**
 * Resolves Electron's `userData` folder under `appData`:
 * - New users get `n8n Werk`.
 * - Existing `n8n Loop` folders move to `n8n Werk` once and leave a backward symlink `n8n Loop -> n8n Werk` so any
 *   external script, open terminal, or un-repaired git worktree keeps working. If the rename fails (e.g. locked by
 *   another process), the app falls back to `n8n Loop` without losing data.
 * - If `n8n Werk` exists only as an empty/Chromium stub directory while `n8n Loop` (or `Rokura`) has real app state,
 *   the stub is moved aside so the real data migrates instead of being stranded.
 * - Legacy `Rokura` folders (when neither `n8n Werk` nor `n8n Loop` exists) move to `n8n Werk`.
 */
export function resolveAndMigrateUserData(appData: string): UserDataResolution {
  const werkDir = join(appData, 'n8n Werk');
  const loopDir = join(appData, 'n8n Loop');
  const rokuraDir = join(appData, 'Rokura');

  let dir = werkDir;
  let migratedFrom: string | undefined;

  const werkExists = existsSync(werkDir);
  const canDisplaceStub =
    werkExists &&
    isRealDir(werkDir) &&
    !hasAppState(werkDir) &&
    (hasAppState(loopDir) || (!isRealDir(loopDir) && hasAppState(rokuraDir)));

  const werkAvailable =
    !werkExists || (canDisplaceStub && moveStubAside(werkDir, appData));

  if (!werkAvailable) {
    dir = werkDir;
  } else if (isRealDir(loopDir)) {
    try {
      renameSync(loopDir, werkDir);
      dir = werkDir;
      migratedFrom = loopDir;
      linkLegacyDir(werkDir, loopDir);

      try {
        writeFileSync(join(werkDir, WORKTREE_REPAIR_MARKER), '1');
      } catch {
        // Best-effort marker; repair can still be invoked directly.
      }
    } catch {
      dir = loopDir;
    }
  } else if (isRealDir(rokuraDir)) {
    try {
      renameSync(rokuraDir, werkDir);
      dir = werkDir;
    } catch {
      dir = rokuraDir;
    }
  }

  let leftBehind: string | undefined;

  if (dir !== loopDir && isRealDir(loopDir)) {
    leftBehind = loopDir;
  } else if (dir !== rokuraDir && isRealDir(rokuraDir)) {
    leftBehind = rokuraDir;
  }

  return {dir, leftBehind, migratedFrom};
}

/**
 * Scans `<dataDir>/worktrees/<projectId>/<worktreeId>/<repo>/.git` files and runs `git worktree repair` on each
 * repository so `<repo>/.git/worktrees/<name>/gitdir` points at the new `n8n Werk` path rather than relying solely
 * on the `n8n Loop` backward symlink.
 */
export async function repairMigratedWorktrees(
  dataDir: string,
): Promise<{repaired: number; failed: number}> {
  const worktreesRoot = join(dataDir, 'worktrees');
  if (!existsSync(worktreesRoot)) return {repaired: 0, failed: 0};

  const pairs: Array<{mainGitDir: string; worktreePath: string}> = [];

  const safeReaddir = (p: string) => {
    try {
      return readdirSync(p, {withFileTypes: true});
    } catch {
      return [];
    }
  };

  for (const projectEntry of safeReaddir(worktreesRoot)) {
    if (!projectEntry.isDirectory()) continue;
    const projectDir = join(worktreesRoot, projectEntry.name);

    for (const wtEntry of safeReaddir(projectDir)) {
      if (!wtEntry.isDirectory()) continue;
      const wtDir = join(projectDir, wtEntry.name);

      for (const repoEntry of safeReaddir(wtDir)) {
        if (!repoEntry.isDirectory()) continue;
        const worktreePath = join(wtDir, repoEntry.name);
        const dotGit = join(worktreePath, '.git');

        try {
          if (!lstatSync(dotGit).isFile()) continue;
          const content = readFileSync(dotGit, 'utf8');
          const match = /^gitdir:\s*(.+)$/m.exec(content);
          if (!match?.[1]) continue;
          const wtGitDir = match[1].trim();
          // wtGitDir is <repo>/.git/worktrees/<name> -> two levels up is <repo>/.git
          const mainGitDir = dirname(dirname(wtGitDir));

          if (existsSync(mainGitDir)) {
            pairs.push({mainGitDir, worktreePath});
          }
        } catch {
          // Skip unreadable entries
        }
      }
    }
  }

  let repaired = 0;
  let failed = 0;
  const concurrency = 4;
  let nextIdx = 0;

  const worker = async () => {
    while (nextIdx < pairs.length) {
      const pair = pairs[nextIdx++]!;

      await new Promise<void>(resolve => {
        execFile(
          'git',
          [
            '--git-dir',
            pair.mainGitDir,
            'worktree',
            'repair',
            pair.worktreePath,
          ],
          {timeout: 15_000, windowsHide: true},
          err => {
            if (err) failed++;
            else repaired++;
            resolve();
          },
        );
      });
    }
  };

  await Promise.all(
    Array.from({length: Math.min(concurrency, pairs.length)}, () => worker()),
  );

  if (failed === 0) {
    try {
      rmSync(join(dataDir, WORKTREE_REPAIR_MARKER), {force: true});
    } catch {
      // Best-effort cleanup.
    }
  }

  return {repaired, failed};
}
