import type {Workspace, Worktree} from '@n8n-werk/protocol/host-api/types';

/**
 * Whether deleting the workspace takes this worktree: not one added from disk, nor one made inside its repository or in
 * the folder the user picked for new ones, nor one another computer made, which has no folder here. One made in a
 * folder picked earlier can't be told apart here.
 */
function goesWithWorkspace(
  w: Worktree,
  at: Workspace['worktreeLocation'],
): boolean {
  return (
    w.placement === 'local' &&
    !w.adopted &&
    w.repos.some(
      r =>
        r.path !== '' &&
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
 * What deleting a workspace does to files, true on every host: it removes the workspace's cloud machine and the local
 * worktrees n8n Werk keeps in its data folder, with work that isn't committed or pushed; never a folder the user added.
 */
export function deletedFiles(
  workspace: Pick<Workspace, 'cloud' | 'worktrees' | 'worktreeLocation'>,
): string {
  return [
    workspace.cloud &&
      'Its cloud copy of the code is deleted, including changes you haven’t pushed.',
    workspace.worktrees.some(w =>
      goesWithWorkspace(w, workspace.worktreeLocation),
    ) &&
      'Worktrees kept in n8n Werk’s own folder are deleted, including uncommitted changes.',
    'Folders you added yourself stay.',
  ]
    .filter(Boolean)
    .join(' ');
}
