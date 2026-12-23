import {
  type BundleRepo,
  PROJECT_PLACEHOLDER,
} from '@n8n-werk/protocol/host-api/thread-bundle';
import type {Project} from '@n8n-werk/protocol/host-api/types';

/**
 * The one workspace to import into without asking: the only one whose first folder, where the thread's `$project` paths
 * will point, is a checkout of the repository their `$project` was, by remote. Null when the bundle has no remote (an
 * older export, or one from Conveyor) or when none or several match, so the user picks.
 */
export function matchingProject(
  projects: readonly Project[],
  repos: readonly BundleRepo[],
): string | null {
  const remote = repos.find(r => r.folder === PROJECT_PLACEHOLDER)?.remote;
  if (!remote) return null;
  const matches = projects.filter(
    p => p.sources.find(s => s.kind === 'folder')?.repo?.remote === remote,
  );

  return matches.length === 1 ? matches[0]!.id : null;
}
