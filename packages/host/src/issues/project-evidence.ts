import {dirname, isAbsolute} from 'node:path';

import type {
  ProjectBrief,
  WorkspaceGroup,
} from '@n8n-werk/protocol/host-api/types';

import type {AppContext} from '../app-context';
import {findSecrets} from '../secret-scan';
import type {StoredWorktree} from '../sources';
import type {
  History,
  StoredProject,
  ThreadMeta,
} from '../stores/workspace/types';
import {checkGitFilters, projectGit} from './project-git';
import {isProjectMember} from './project-members';

const maxFiles = 40;

interface Checkout {
  path: string;
  branch?: string;
  baseBranch?: string | null;
  baseCommit?: string;
}

async function inspect(repo: Checkout, managed: boolean) {
  const cwd = repo.path;
  if (!isAbsolute(cwd)) throw new Error('Missing checkout.');
  // Never fall through to a parent checkout if a managed worktree disappeared.
  // A project folder may sit inside a larger repository, so it keeps Git's normal discovery.
  const git = projectGit(
    cwd,
    managed ? {GIT_CEILING_DIRECTORIES: dirname(cwd)} : {},
    3000,
  );

  await checkGitFilters(git);
  const status = await git(
    'status',
    '--porcelain=v1',
    '-z',
    '--no-renames',
    '--ignore-submodules=all',
    '-uall',
    '--',
    '.',
  );

  const changes = status
    .split('\0', maxFiles + 1)
    .filter(Boolean)
    .map(row => row.slice(3));

  const branch =
    (await git('branch', '--show-current')).trim() || 'Detached HEAD';

  let base = repo.baseBranch ?? repo.baseCommit;

  if (!base) {
    const refs = await git(
      'for-each-ref',
      '--format=%(refname:short)',
      'refs/heads/main',
      'refs/heads/master',
      'refs/remotes/origin/HEAD',
    );

    base = refs.trim().split('\n')[0];
  }

  if (!base || base === branch || base.startsWith('-'))
    return {branch, changes};

  try {
    const count = await git('rev-list', '--count', base + '..HEAD', '--');
    const files = await git(
      'diff',
      '--no-ext-diff',
      '--no-textconv',
      '--no-renames',
      '--name-only',
      '-z',
      base + '...HEAD',
      '--',
      '.',
    );

    changes.push(...files.split('\0', maxFiles + 1).filter(Boolean));

    return {branch, changes, ahead: Number(count)};
  } catch {
    return {branch, changes, incomplete: true};
  }
}

function latestText(history: Readonly<History>): string {
  for (let i = history.length - 1; i >= 0; i--) {
    const message = history[i];
    if (message?.role !== 'assistant') continue;
    const text =
      typeof message.content === 'string'
        ? message.content
        : message.content
            .flatMap(p => (p.type === 'text' ? [p.text] : []))
            .join(' ');

    if (text.trim()) return text.trim();
  }

  return '';
}

export function projectScope(
  ctx: AppContext,
  projectId: string,
  groupId: string,
): {
  project: StoredProject;
  group: WorkspaceGroup | undefined;
  isDefault: boolean;
  trees: StoredWorktree[];
  visible: ThreadMeta[];
} {
  const project = ctx.store.project(projectId);
  if (!project) throw new Error('Workspace not found.');
  const group = project.groups?.find(g => g.id === groupId);
  const isDefault = groupId === 'default';
  if (!group && !isDefault)
    throw new Error('Project not found in this workspace.');
  const trees = (project.worktrees ?? []).filter(
    w =>
      !ctx.cloudHidden(w) &&
      (project.groups?.find(
        g => g.id !== 'default' && g.worktreeIds.includes(w.id),
      )?.id ?? 'default') === groupId,
  );

  const ids = new Set(trees.map(w => w.id));
  const visible = ctx.store.threads
    .filter(t =>
      isProjectMember(ctx, t, {projectId, groupId, worktreeIds: ids}),
    )
    .sort((a, b) => b.updatedAt - a.updatedAt);

  return {project, group, isDefault, trees, visible};
}

export async function projectEvidence(
  ctx: AppContext,
  projectId: string,
  groupId: string,
): Promise<Omit<ProjectBrief, 'tickets' | 'projects' | 'summary'>> {
  const {project, group, isDefault, trees, visible} = projectScope(
    ctx,
    projectId,
    groupId,
  );

  const warnings = new Set<string>();
  const secrets = [
    ...ctx.settings.secretValues(),
    ...(ctx.mcp.secretValues?.() ?? []),
  ];

  const excerpt = (text: string, limit: number) =>
    findSecrets(text, secrets).length ? '[redacted]' : text.slice(0, limit);

  async function memoryEvidence() {
    const memories: string[] = [];
    if (project?.memoryOff) return memories;
    // No team grants are available here. The JSON store needs the same check as Postgres.
    const visibilities = ['private', 'org'];

    try {
      const entries = await ctx.memory.find({
        scopes: [{kind: 'project', projectId}],
        visibilities,
        limit: 12,
      });

      for (const entry of entries) {
        if (visibilities.includes(entry.visibility ?? 'private'))
          memories.push(excerpt(entry.text, 300));
      }
    } catch {
      warnings.add('Workspace memories could not be read.');
    }

    return memories;
  }

  const threads: ProjectBrief['threads'] = [];
  if (visible.length > 30)
    warnings.add('Only the 30 most recent threads are shown.');

  for (const t of visible.slice(0, 30)) {
    let latest = '';

    try {
      latest = excerpt(
        latestText(await ctx.threads.peekHistory(t.id)).split('```', 1)[0] ??
          '',
        320,
      ).trim();
    } catch {
      warnings.add('Some thread histories could not be read.');
    }

    threads.push({
      id: t.id,
      title: excerpt(t.title, 160),
      status: ctx.threads.status(t.id),
      ...(t.issue?.id && {issueId: t.issue.id}),
      ...(t.worktreeId && {worktreeId: t.worktreeId}),
      ...(latest && {latest}),
    });
  }

  const places = trees.map(w => ({
    id: w.id,
    name: w.name ?? w.repos[0]?.branch ?? 'Worktree',
    repos: w.repos as Checkout[],
    cloud: w.placement === 'cloud',
    managed: true,
  }));

  if (isDefault)
    places.unshift({
      id: 'main',
      name: 'Main checkout',
      cloud: !!ctx.env.cloudOnly,
      managed: false,
      repos: project.sources.flatMap(s =>
        s.kind === 'folder' ? [{path: s.path}] : [],
      ),
    });

  async function checkoutEvidence() {
    const worktrees: ProjectBrief['worktrees'] = [];
    if (places.length > 16)
      warnings.add('Only the first 16 checkouts are shown.');

    for (const place of places.slice(0, 16)) {
      const changes = new Set<string>();
      const branches = new Set<string>();
      let ahead: number | undefined;
      if (place.repos.length > 4)
        warnings.add(
          'Only the first four repositories per checkout were inspected.',
        );

      for (const repo of place.repos.slice(0, 4)) {
        if (place.cloud || ctx.env.cloudOnly) {
          if (repo.branch) branches.add(repo.branch);
          warnings.add('Cloud checkouts were not inspected.');
          continue;
        }

        try {
          const result = await inspect(repo, place.managed);
          branches.add(result.branch);
          if (result.incomplete)
            warnings.add(
              'Some committed changes could not be compared to their base.',
            );
          if (result.ahead !== undefined) ahead = (ahead ?? 0) + result.ahead;
          for (const file of result.changes) changes.add(file);
        } catch {
          if (repo.branch) branches.add(repo.branch);
          warnings.add('Some local folders could not be inspected with Git.');
        }
      }

      if (changes.size > maxFiles)
        warnings.add(
          'Changed file lists are limited to 40 paths per checkout.',
        );
      worktrees.push({
        id: place.id,
        name: excerpt(place.name, 160),
        branch: excerpt([...branches].join(', '), 200),
        changes: [...changes]
          .slice(0, maxFiles)
          .map(path => excerpt(path, 240)),
        ...(ahead !== undefined && {ahead}),
      });
    }

    return worktrees;
  }

  return {
    name: isDefault ? 'No project' : excerpt(group?.name ?? '', 160),
    goal: excerpt(group?.description ?? '', 2000),
    notes: excerpt(group?.notes ?? '', 4000),
    memories: await memoryEvidence(),
    worktrees: await checkoutEvidence(),
    threads,
    warnings: [...warnings],
  };
}
