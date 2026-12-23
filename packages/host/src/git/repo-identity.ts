import type {RepoIdentity} from '@n8n-werk/protocol/host-api/types';

import type {WorkspaceStore} from '../stores/workspace-store';
import {defaultBranch, git, repoRoot} from './git';

/**
 * One name for a repository however it was cloned: `git@github.com:acme/api.git`, `https://user:token@github.com/acme/api`
 * and `ssh://git@github.com/acme/api.git` all become `github.com/acme/api`. Credentials never end up in it. Local paths
 * and `file://` remotes are kept as they are, since they only mean something on this machine.
 */
export function canonicalRemote(url: string): string {
  const trimmed = url.trim();
  let host: string;
  let path: string;
  const scp = /^(?:[^@/]+@)?([^:/]+):(?!\/)(.+)$/.exec(trimmed);

  if (/^[a-z][a-z0-9+.-]*:\/\//i.test(trimmed)) {
    let parsed: URL;

    try {
      parsed = new URL(trimmed);
    } catch {
      return trimmed;
    }

    if (parsed.protocol === 'file:') return trimmed;
    host = parsed.hostname;
    path = parsed.pathname;
  } else if (scp) {
    host = scp[1]!;
    path = scp[2]!;
  } else {
    return trimmed;
  }

  path = path.replace(/^\/+|\/+$/g, '').replace(/\.git$/i, '');

  return `${host.toLowerCase()}/${path}`;
}

/**
 * `canonicalRemote` when the remote is on a server, so it names the same repository on any machine; null for local paths,
 * `file://` remotes, remote helpers (`gcrypt::https://…`, `hg::…`) and anything else that doesn't come out as `host/path`.
 * It goes into files that are shared, so only that shape passes: no `:`, `@`, backslash or space that could carry a
 * credential or a path on this machine.
 */
export function serverRemote(url: string): string | null {
  const trimmed = url.trim();
  if (/^[a-z][\w+.-]*::/i.test(trimmed)) return null;
  const remote = canonicalRemote(trimmed);

  return remote !== trimmed && /^[a-z0-9.-]+\/[^\s:@\\]+$/.test(remote)
    ? remote
    : null;
}

/** Which repository `dir` is a checkout of, or undefined when it isn't in one. */
export async function repoIdentity(
  dir: string,
): Promise<RepoIdentity | undefined> {
  if (!(await repoRoot(dir))) return undefined;
  const url = await git(dir, ['remote', 'get-url', 'origin']).catch(() => '');

  return {
    remote: url.trim() ? canonicalRemote(url) : null,
    defaultBranch: await defaultBranch(dir),
  };
}

/** Looks at every folder of the projects (all, or one) and records which repository it is. Never throws. */
export async function refreshRepoIdentities(
  store: WorkspaceStore,
  projectId?: string,
): Promise<void> {
  const projects = projectId
    ? store.projects.filter(p => p.id === projectId)
    : store.projects;

  for (const project of projects) {
    const found = new Map<string, RepoIdentity | undefined>();

    for (const source of project.sources) {
      // A folder with no place on this host keeps what the host that has it found.
      if (source.kind === 'folder' && !source.path) continue;
      found.set(
        source.id,
        source.kind === 'folder'
          ? await repoIdentity(source.path).catch(() => undefined)
          : source.repo,
      );
    }

    store.setRepoIdentities(project.id, found);
  }
}
