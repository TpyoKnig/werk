/** The part of a view this rule reads: its covers, bottom to top. Kept apart from use-view so tests can load it. */
interface Covers {
  covers: readonly {kind: string; editor?: {projectId: string | null}}[];
}

/** True when the project page is in front and `next` puts anything else there (another page, Settings, Memory). */
export function leavesProject(view: Covers, next: Covers) {
  const from = view.covers.at(-1);
  if (from?.kind !== 'project') return false;
  const to = next.covers.at(-1);

  return (
    to?.kind !== 'project' || to.editor?.projectId !== from.editor?.projectId
  );
}
