import type {Project, Worktree} from '@n8n-werk/protocol/host-api/types';

/**
 * Whether deleting the project takes this worktree: not one added from disk, nor one made inside its repository or in
 * the folder the user picked for new ones. One made in a folder picked earlier can't be told apart here.
 */
function goesWithProject(
  w: Worktree,
  at: Project['worktreeLocation'],
): boolean {
  return (
    w.placement === 'local' &&
    !w.adopted &&
    w.repos.some(r =>
      [
        `${r.repoRoot}/.worktrees`,
        ...(at?.kind === 'folder' ? [at.path] : []),
        // Windows paths come with either slash.
      ].every(
        dir =>
          !r.path
            .replaceAll('\\', '/')
            .startsWith(`${dir.replaceAll('\\', '/')}/`),
      ),
    )
  );
}

/**
 * What deleting a project does to files, true on every host: it removes the project's cloud machine and the local
 * worktrees n8n Werk keeps in its data folder, with work that isn't committed or pushed; never a folder the user added.
 */
export function deletedFiles(
  project: Pick<Project, 'cloud' | 'worktrees' | 'worktreeLocation'>,
): string {
  return [
    project.cloud &&
      'Its cloud copy of the code is deleted, including changes you haven’t pushed.',
    project.worktrees.some(w => goesWithProject(w, project.worktreeLocation)) &&
      'Worktrees kept in n8n Werk’s own folder are deleted, including uncommitted changes.',
    'Folders you added yourself stay.',
  ]
    .filter(Boolean)
    .join(' ');
}
