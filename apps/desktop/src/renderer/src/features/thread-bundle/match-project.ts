import {
  type BundleRepo,
  PROJECT_PLACEHOLDER,
} from '@n8n-werk/protocol/host-api/thread-bundle';
import type {Project} from '@n8n-werk/protocol/host-api/types';

/**
 * The one workspace to import into without asking: the only one whose first folder, where the thread's `$project` paths
 * will point, is a checkout of the repository their `$project` was, by remote. Bots' places don't count: they live under
 * Bots, not among the user's workspaces. Null when the bundle has no remote (an older export, or one whose folder had
 * no remote on a server) or when none or several match, so the user picks.
 */
export function matchingProject(
  projects: readonly Project[],
  repos: readonly BundleRepo[],
): string | null {
  const remote = repos
    .find(r => r.folder === PROJECT_PLACEHOLDER)
    ?.remote?.toLowerCase();
  if (!remote) return null;
  // Case aside: GitHub and GitLab take `Acme/API` and `acme/api` for the same repository.
  const matches = projects.filter(
    p =>
      !p.botId &&
      p.sources.find(s => s.kind === 'folder')?.repo?.remote?.toLowerCase() ===
        remote,
  );

  return matches.length === 1 ? matches[0]!.id : null;
}
