import type {
  PrPatchFile,
  PrPatchFiles,
} from '@n8n-werk/protocol/host-api/pr-review';
import type {FileDiff} from '@n8n-werk/protocol/host-api/types';

/** A file's diff from git, or why it couldn't load: Code review's `LoadedDiff`, without its hooks. */
type LoadedDiff = FileDiff | {error: string};

/**
 * A file's diff built from GitHub's patch, for the Monaco diff card to show before the local diff loads. The patch has
 * only its hunks, so `original` and `modified` hold just their lines: context and removed lines on the left, context
 * and added lines on the right. Each line keeps its real number in the file (`oldNumbers`, `newNumbers`, by 1-based
 * line of the text), which the card shows in place of Monaco's own. Between hunks, and above a first hunk that doesn't
 * start the file, one blank, unnumbered line on both sides stands where the final view folds the unchanged lines away,
 * so the card is about as tall as it will be once the local diff swaps in.
 *
 * The patch is untrusted text: it only ever becomes Monaco's text, never markup.
 */
export interface PatchView {
  original: string;
  modified: string;
  /** The real line number of each line of `original`; null on a separator. */
  oldNumbers: (number | null)[];
  newNumbers: (number | null)[];
  additions: number;
  deletions: number;
}

const HUNK = /^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@/;

/** The most lines a patch view is built from: a longer patch waits for the local diff, which Monaco folds. */
export const PATCH_VIEW_MAX_LINES = 20_000;

/** The hunks' lines of a unified patch as one diff to show; null when it has no hunk to show, or is too long to. */
export function patchView(patch: string): PatchView | null {
  const oldLines: string[] = [];
  const newLines: string[] = [];
  const oldNumbers: (number | null)[] = [];
  const newNumbers: (number | null)[] = [];
  let additions = 0;
  let deletions = 0;
  let hunks = 0;
  let oldAt = 0;
  let newAt = 0;
  // Whether the hunk's header was seen: lines before the first one (none, from GitHub) are left out.
  let inHunk = false;
  // A whole new or deleted file shows as one, with no separator.
  let whole: 'added' | 'deleted' | null = null;

  const rows = patch.split('\n');
  // A patch that ends in a newline has no line after it.
  if (rows.at(-1) === '') rows.pop();
  if (rows.length > PATCH_VIEW_MAX_LINES) return null;

  for (const line of rows) {
    const header = HUNK.exec(line);

    if (header) {
      const oldStart = Number(header[1]);
      const oldCount = header[2] === undefined ? 1 : Number(header[2]);
      const newStart = Number(header[3]);
      const newCount = header[4] === undefined ? 1 : Number(header[4]);

      if (hunks === 0 && oldStart === 0 && oldCount === 0) whole = 'added';
      else if (hunks === 0 && newStart === 0 && newCount === 0)
        whole = 'deleted';
      else if (hunks > 0 || oldStart > 1 || newStart > 1) {
        oldLines.push('');
        newLines.push('');
        oldNumbers.push(null);
        newNumbers.push(null);
      }

      oldAt = oldStart;
      newAt = newStart;
      hunks++;
      inHunk = true;
      continue;
    }

    if (!inHunk) continue;
    // "\ No newline at end of file" says something of the line above; it isn't a line.
    if (line.startsWith('\\')) continue;
    const sign = line[0];
    const text = line.slice(1);

    if (sign === '+') {
      newLines.push(text);
      newNumbers.push(newAt++);
      additions++;
    } else if (sign === '-') {
      oldLines.push(text);
      oldNumbers.push(oldAt++);
      deletions++;
    } else if (sign === ' ' || line === '') {
      // A context line; a blank one may have lost its leading space.
      oldLines.push(text);
      newLines.push(text);
      oldNumbers.push(oldAt++);
      newNumbers.push(newAt++);
    }
  }

  if (hunks === 0) return null;

  // A whole file reads as the file: its text ends in a newline, as the local diff's does.
  const join = (lines: string[]) => {
    if (!whole) return lines.join('\n');

    return lines.length ? `${lines.join('\n')}\n` : '';
  };

  return {
    original: whole === 'added' ? '' : join(oldLines),
    modified: whole === 'deleted' ? '' : join(newLines),
    oldNumbers,
    newNumbers,
    additions,
    deletions,
  };
}

/**
 * GitHub's files, when their patches are of the head the review shows: the session's once there is one (a push since
 * GitHub's read would make them another commit's), or else the one GitHub's details name. Null when they aren't, or
 * GitHub couldn't say what head it read them at.
 */
export function patchesFor(
  read: PrPatchFiles | null | undefined,
  head: string | null | undefined,
): PrPatchFile[] | null {
  if (!read?.headSha) return null;
  if (head && head !== read.headSha) return null;

  return read.files;
}

/** Each file's patch view by its path, for the files GitHub gave a patch to show (and not too long to). */
export function patchViews(
  files: readonly PrPatchFile[] | null | undefined,
): Map<string, PatchView> {
  const out = new Map<string, PatchView>();

  for (const f of files ?? []) {
    const view = f.patch ? patchView(f.patch) : null;
    if (view) out.set(f.filename, view);
  }

  return out;
}

/** What a PR's file card shows: the local diff, GitHub's patch until it's there, or a note in a box of fixed height. */
export type CardView =
  | {kind: 'local'; diff: LoadedDiff}
  | {kind: 'patch'; view: PatchView}
  | {kind: 'waiting'; text: string};

/**
 * Which diff a card shows. The local diff, once it loads, always: it's what comments, findings and Submit are made on,
 * and it takes the card's place where it stands. Until then GitHub's patch, read-only; or, for a file GitHub gave no
 * patch for (binary, or too big), a note that it waits for the fetch while the PR is still being fetched.
 */
export function cardView(
  local: LoadedDiff | undefined,
  patch: PatchView | undefined,
  opts: {
    /** The session is there, so the local diff is on its way. */
    fetched: boolean;
    /** GitHub's patches are in, so a file without one has none. */
    patchesLoaded: boolean;
  },
): CardView {
  if (local) return {kind: 'local', diff: local};
  if (patch) return {kind: 'patch', view: patch};
  if (!opts.fetched && opts.patchesLoaded)
    return {kind: 'waiting', text: 'Diff available once the PR is fetched'};

  return {kind: 'waiting', text: 'Loading diff…'};
}

/** The numbers a patch view's lines show, as `DiffViewer` takes them: each line's in the file, none on a separator. */
export function patchLabels(view: PatchView): {
  original: (line: number) => string;
  modified: (line: number) => string;
  minChars: number;
} {
  const label = (numbers: (number | null)[]) => (line: number) =>
    numbers[line - 1]?.toString() ?? '';

  // A loop, not Math.max(...): spreading a long patch's numbers as arguments overflows the stack.
  let widest = 0;
  for (const n of view.oldNumbers) if (n !== null && n > widest) widest = n;
  for (const n of view.newNumbers) if (n !== null && n > widest) widest = n;

  return {
    original: label(view.oldNumbers),
    modified: label(view.newNumbers),
    minChars: String(widest).length,
  };
}

/**
 * What the card is given for a view: the diff it draws (GitHub's patch as one, counted as GitHub counts the file),
 * the local diff's failure to show with Retry, the patch when it's the one shown, and what it says while it waits.
 */
export function cardParts(
  view: CardView,
  change: {additions: number; deletions: number},
): {
  diff: LoadedDiff | undefined;
  failed: {error: string} | null;
  patch: PatchView | null;
  waiting: string;
} {
  if (view.kind === 'patch')
    return {
      diff: {
        original: view.view.original,
        modified: view.view.modified,
        additions: change.additions || view.view.additions,
        deletions: change.deletions || view.view.deletions,
      },
      failed: null,
      patch: view.view,
      waiting: 'Loading diff…',
    };

  if (view.kind === 'waiting')
    return {diff: undefined, failed: null, patch: null, waiting: view.text};

  // A diff that failed shows why in the placeholder, with Retry, as one that took too long does.
  const failed = 'error' in view.diff ? view.diff : null;

  return {
    diff: failed ? undefined : view.diff,
    failed,
    patch: null,
    waiting: 'Loading diff…',
  };
}
