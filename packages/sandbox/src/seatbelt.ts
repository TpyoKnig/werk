import {existsSync, readFileSync, realpathSync, statSync} from 'node:fs';
import {tmpdir} from 'node:os';
import path from 'node:path';

import type {Mount} from './types.ts';

export const SEATBELT_BIN = '/usr/bin/sandbox-exec';

export function seatbeltAvailable(): boolean {
  return process.platform === 'darwin' && existsSync(SEATBELT_BIN);
}

/**
 * Arguments for `sandbox-exec` that run `shell -c command` under a write-limited profile. With `readOnlyMounts`
 * the mounts and their git dirs are closed to writes too, leaving the temp and cache folders. `hidden` paths can't be
 * read or written at all, even inside a mount.
 */
export function seatbeltArgs(
  shell: string,
  command: string,
  mounts: readonly Mount[],
  network: NetworkMode,
  {
    readOnlyMounts = false,
    hidden = [],
  }: {readOnlyMounts?: boolean; hidden?: readonly string[]} = {},
): string[] {
  return [
    '-p',
    seatbeltProfile(mounts, network, readOnlyMounts, hidden),
    shell,
    '-c',
    command,
  ];
}

export type NetworkMode = 'off' | 'git' | 'full';

/** Seatbelt can't filter by hostname, so "git" limits outbound connections by port instead. */
const GIT_PORTS = [22, 80, 443, 9418];

function networkRules(network: NetworkMode): string[] {
  if (network === 'full') return [];
  const rules = [
    '(deny network*)',
    '(allow network* (local unix-socket))',
    '(allow network* (remote unix-socket))',
  ];

  if (network === 'git') {
    rules.push('(allow network-outbound (remote udp "*:53"))');
    for (const port of GIT_PORTS)
      rules.push(`(allow network-outbound (remote tcp "*:${port}"))`);
  }

  return rules;
}

/**
 * Git directories a mount keeps outside itself. In a worktree (or a checkout made with
 * --separate-git-dir), `.git` is a file pointing at the real git dir, and a worktree's git dir
 * names the shared repository dir in `commondir`. Commits write to both, so without them git
 * can't even take `index.lock`. A regular checkout returns nothing: its `.git/` is in the mount.
 */
export function externalGitDirs(mountPath: string): string[] {
  const dotGit = path.join(mountPath, '.git');

  try {
    if (!statSync(dotGit).isFile()) return [];
    const match = /^gitdir:\s*(.+?)\s*$/m.exec(readFileSync(dotGit, 'utf8'));
    if (!match) return [];
    const gitDir = realpathSync(path.resolve(mountPath, match[1]!));
    const dirs = [gitDir];
    const commondirFile = path.join(gitDir, 'commondir');

    if (existsSync(commondirFile)) {
      const common = readFileSync(commondirFile, 'utf8').trim();
      if (common) dirs.push(realpathSync(path.resolve(gitDir, common)));
    }

    return dirs.filter(
      d => d !== mountPath && !d.startsWith(mountPath + path.sep),
    );
  } catch {
    return [];
  }
}

export function resolveRealPath(p: string): string {
  const abs = path.resolve(p);
  let existing = abs;

  while (!existsSync(existing)) {
    const parent = path.dirname(existing);
    if (parent === existing) break;
    existing = parent;
  }

  try {
    return path.join(realpathSync(existing), path.relative(existing, abs));
  } catch {
    return abs;
  }
}

const quote = (s: string) =>
  `"${s.replace(/\\/g, '\\\\').replace(/"/g, '\\"')}"`;

/**
 * Denies reading and writing each path, what's under it, and its siblings that share its name up to a `.` or `-`: the
 * temp files an atomic save writes next to it (`auth.json.123.1.tmp`) and a database's `-wal` and `-journal` files.
 * Seatbelt matches the resolved, case-folded path, so symlinks, hard links and other spellings are refused too. Its
 * regex engine misreads `[.-]`, hence the alternation.
 */
export function hiddenRules(hidden: readonly string[]): string[] {
  if (hidden.length === 0) return [];
  const filters = hidden.flatMap(p => [
    `(subpath ${quote(p)})`,
    // A raw regex string can't hold a double quote; such a path keeps only its subpath rule.
    ...(p.includes('"')
      ? []
      : [
          `(regex #"^${p.replace(/[\\^$.|?*+()[\]{}]/g, '\\$&')}(\\.|-)[^/]*$")`,
        ]),
  ]);

  return [`(deny file-read* file-write* ${filters.join(' ')})`];
}

function seatbeltProfile(
  mounts: readonly Mount[],
  network: NetworkMode,
  readOnlyMounts: boolean,
  hidden: readonly string[],
): string {
  const checkouts = mounts.flatMap(m => [m.path, ...externalGitDirs(m.path)]);
  const writable = new Set<string>([
    ...(readOnlyMounts ? [] : checkouts),
    realpathSync(tmpdir()),
    '/private/tmp',
    '/private/var/folders',
  ]);

  const home = process.env.HOME;

  // Package managers and build tools write to these caches. Include them even when they don't exist yet on disk so a
  // tool's first run can create its cache directory instead of failing inside Seatbelt.
  if (home) {
    const dirs = [
      '.cache',
      '.npm',
      '.pnpm-store',
      '.local/share/pnpm',
      'Library/pnpm',
      'Library/Caches',
      'Library/Application Support/turborepo',
      '.yarn',
      '.bun/install/cache',
      '.cargo',
      '.rustup/tmp',
      '.gradle/caches',
      '.m2/repository',
      'go/pkg/mod',
      '.uv',
    ];

    for (const dir of dirs) writable.add(resolveRealPath(path.join(home, dir)));
  }

  const subpaths = (paths: Iterable<string>) =>
    [...paths].map(p => `(subpath ${quote(p)})`).join(' ');

  return [
    '(version 1)',
    '(allow default)',
    '(deny file-write*)',
    `(allow file-write* ${subpaths(writable)})`,
    // The last matching rule wins, so a read-only checkout inside a temp or cache folder stays closed.
    ...(readOnlyMounts && checkouts.length
      ? [`(deny file-write* ${subpaths(new Set(checkouts))})`]
      : []),
    '(allow file-write* (regex #"^/dev/"))',
    ...networkRules(network),
    // Last, so no writable mount or allowed folder above opens them again.
    ...hiddenRules(hidden),
  ].join('\n');
}
