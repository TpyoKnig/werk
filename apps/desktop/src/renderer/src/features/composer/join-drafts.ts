/** True when segments hold non-whitespace text or any chip. */
export const hasDraftContent = (segments: readonly unknown[]): boolean =>
  segments.some(s => (typeof s === 'string' ? s.trim() !== '' : true));

/**
 * What a page's box holds once another page's unsent text moves there: ahead of anything already typed there, as a
 * stopped message is put back.
 */
export function joinDrafts<S>(
  moved: readonly (S | string)[],
  there: readonly (S | string)[],
): (S | string)[] {
  if (!hasDraftContent(moved)) return [...there];

  return hasDraftContent(there) ? [...moved, '\n', ...there] : [...moved];
}

/** The files of two drafts put together, in the same order as their text; null when a message can't take that many. */
export function joinFiles<F>(
  moved: readonly F[],
  there: readonly F[],
  max: number,
): F[] | null {
  return moved.length + there.length > max ? null : [...moved, ...there];
}
