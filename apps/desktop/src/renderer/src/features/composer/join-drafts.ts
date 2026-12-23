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
