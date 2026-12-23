const L = (additions: number, deletions: number) => ({additions, deletions});
const working = [
  {
    path: 'apps/desktop/src/renderer/src/features/changes/diff-meter.tsx',
    status: 'modified',
    lines: L(82, 57),
  },
  {
    path: 'apps/desktop/src/renderer/src/features/changes/source-control.tsx',
    status: 'modified',
    lines: L(6, 2),
  },
  {
    path: 'apps/desktop/src/renderer/src/features/changes/diff-stat.tsx',
    status: 'modified',
    lines: L(3, 0),
  },
  {path: 'docs/source-control.md', status: 'new', lines: L(214, 0)},
  {
    path: 'apps/desktop/src/renderer/src/legacy/old-panel.tsx',
    status: 'deleted',
    lines: L(0, 1240),
  },
  {path: 'README.md', status: 'modified', lines: L(1, 1)},
];

const staged = [
  {
    path: 'packages/protocol/src/host-api/types.ts',
    status: 'modified',
    partial: false,
    lines: L(12, 4),
  },
  {
    path: 'packages/core/src/git/diff.ts',
    status: 'modified',
    partial: true,
    lines: L(38, 19),
  },
];

const branchLog = {
  branch: 'feature/line-counts',
  base: 'origin/main',
  defaultBranch: 'main',
  ahead: 3,
  behind: 0,
  upstream: {ahead: 3, behind: 0},
  lines: L(398, 1323),
  files: [],
  commits: [],
};

const fixtures: Record<string, unknown> = {
  platform: 'darwin',
  getSettings: {theme: 'n8n'},
  listThemes: [],
  getBranchLog: branchLog,
  getStagedChanges: staged,
  getUnstagedChanges: working,
  getBranchPr: null,
  getWorktreeStatus: {
    git: true,
    branch: 'feature/line-counts',
    defaultBranch: 'main',
    current: {dirty: 8, ahead: 3, behind: 0},
    worktrees: {},
  },
};

(window as unknown as {n8nWerk: unknown}).n8nWerk = new Proxy(
  {},
  {
    get: (_, k: string) => {
      if (k in fixtures) {
        const v = fixtures[k];

        return typeof v === 'function' || k === 'platform'
          ? v
          : () => new Promise(r => setTimeout(() => r(v), 20));
      }

      if (k === 'then') return undefined;

      if (/^on[A-Z]/.test(k)) return () => () => {};

      return () => Promise.resolve(null);
    },
  },
);
