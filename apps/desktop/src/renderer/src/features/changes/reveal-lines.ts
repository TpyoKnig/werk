/** Lines asked to show in a diff, e.g. a finding's, with a number that changes on each ask so the same lines can be asked again. */
export interface RevealLines {
  startLine: number;
  endLine: number;
  seq: number;
}

/**
 * The lines to make visible for lines a note is on, with `context` lines around them, within the file: the diff unfolds
 * what hides each of them (from the nearer edge of the folded region), so the note under them and a little of what
 * surrounds them show.
 */
export function revealTargets(
  startLine: number,
  endLine: number,
  lineCount: number,
  context = 3,
): [number, number] {
  const last = Math.max(1, lineCount);
  const start = Math.min(startLine, endLine);
  const end = Math.max(startLine, endLine);

  return [
    Math.min(last, Math.max(1, start - context)),
    Math.min(last, Math.max(1, end + context)),
  ];
}

/** A selection's span, as Monaco's `ISelection` has it. */
export interface SelectionSpan {
  startLineNumber: number;
  startColumn: number;
  endLineNumber: number;
  endColumn: number;
}

const isEmpty = (s: SelectionSpan) =>
  s.startLineNumber === s.endLineNumber && s.startColumn === s.endColumn;

/**
 * What to put back after a reveal moved the cursors: the user's selections when any of them selects something, so a
 * reveal never takes away what they selected (to ask about it, say). A bare caret isn't put back: on a folded line it
 * would unfold that too, and nothing depends on it.
 */
export function selectionsToRestore<S extends SelectionSpan>(
  prior: readonly S[] | null,
): S[] | null {
  return prior?.some(s => !isEmpty(s)) ? [...prior] : null;
}
