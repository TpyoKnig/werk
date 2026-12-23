/** Lines of context git shows around each change; GitHub takes comments on those lines too. */
const CONTEXT = 3;

/**
 * Past this many edits the exact diff isn't worked out, and the file has no hunks: its comments go into the review's
 * body rather than risk GitHub refusing a line it doesn't show.
 */
const MAX_EDITS = 2000;

/** The lines each side of a file's diff shows, as git cuts it into hunks: 1-based, inclusive ranges. */
export interface HunkLines {
  old: [number, number][];
  new: [number, number][];
}

/** A changed stretch: lines `o0`..`o1` of the old text became `n0`..`n1` of the new (0-based, end excluded). */
interface Region {
  o0: number;
  o1: number;
  n0: number;
  n1: number;
}

const lines = (text: string) => (text === '' ? [] : text.split('\n'));

/** The hunks git would show between two texts, with their context lines. */
export function diffHunks(original: string, modified: string): HunkLines {
  const a = lines(original);
  const b = lines(modified);
  const hunks: HunkLines = {old: [], new: []};
  // Changes whose context touches share one hunk, as git joins them.
  const groups: Region[] = [];

  const regions = changedRegions(a, b);
  if (!regions) return hunks;

  for (const r of regions) {
    const last = groups.at(-1);
    if (last && r.o0 - last.o1 <= 2 * CONTEXT) {
      last.o1 = r.o1;
      last.n1 = r.n1;
    } else groups.push({...r});
  }

  for (const g of groups) {
    const o0 = Math.max(0, g.o0 - CONTEXT);
    const o1 = Math.min(a.length, g.o1 + CONTEXT);
    const n0 = Math.max(0, g.n0 - CONTEXT);
    const n1 = Math.min(b.length, g.n1 + CONTEXT);
    if (o1 > o0) hunks.old.push([o0 + 1, o1]);
    if (n1 > n0) hunks.new.push([n0 + 1, n1]);
  }

  return hunks;
}

/** Whether lines `start`..`end` of a side all fall in one of its hunks, as GitHub needs to take a comment on them. */
export function inHunk(
  ranges: [number, number][],
  start: number,
  end: number,
): boolean {
  return ranges.some(([s, e]) => start >= s && end <= e);
}

/** Null when the texts differ by more than `MAX_EDITS` lines. */
function changedRegions(a: string[], b: string[]): Region[] | null {
  let start = 0;
  while (start < a.length && start < b.length && a[start] === b[start]) start++;
  let endA = a.length;
  let endB = b.length;

  while (endA > start && endB > start && a[endA - 1] === b[endB - 1]) {
    endA--;
    endB--;
  }

  if (start === endA && start === endB) return [];
  const matches = myersMatches(a, b, start, endA, start, endB);
  if (!matches) return null;

  const regions: Region[] = [];
  let i = start;
  let j = start;

  for (const [x, y] of [...matches, [endA, endB] as const]) {
    if (x > i || y > j) regions.push({o0: i, o1: x, n0: j, n1: y});
    i = x + 1;
    j = y + 1;
  }

  return regions;
}

/**
 * The lines the two stretches share, in order, as pairs of indexes (Myers' shortest edit script). Null when they
 * differ by more than `MAX_EDITS` lines.
 */
function myersMatches(
  a: string[],
  b: string[],
  aStart: number,
  aEnd: number,
  bStart: number,
  bEnd: number,
): [number, number][] | null {
  const n = aEnd - aStart;
  const m = bEnd - bStart;
  if (n === 0 || m === 0) return [];
  const max = n + m;
  const offset = max + 1;
  const v = new Int32Array(2 * max + 3);
  // v as it was before each round d, for k from -d-1 to d+1, to walk back the path.
  const trace: Int32Array[] = [];
  const same = (x: number, y: number) => a[aStart + x] === b[bStart + y];
  const down = (at: (k: number) => number, k: number, d: number) =>
    k === -d || (k !== d && at(k - 1) < at(k + 1));

  let found = false;

  for (let d = 0; d <= max && !found; d++) {
    if (d > MAX_EDITS) return null;
    trace.push(v.slice(offset - d - 1, offset + d + 2));

    for (let k = -d; k <= d; k += 2) {
      const at = (i: number) => v[offset + i] ?? 0;
      let x = down(at, k, d) ? at(k + 1) : at(k - 1) + 1;

      let y = x - k;

      while (x < n && y < m && same(x, y)) {
        x++;
        y++;
      }

      v[offset + k] = x;

      if (x >= n && y >= m) {
        found = true;
        break;
      }
    }
  }

  const matches: [number, number][] = [];
  let x = n;
  let y = m;

  for (let d = trace.length - 1; d >= 0; d--) {
    const snap = trace[d];
    if (!snap) break;
    const at = (k: number) => snap[k + d + 1] ?? 0;
    const k = x - y;
    const prevK = down(at, k, d) ? k + 1 : k - 1;
    const prevX = at(prevK);
    const prevY = prevX - prevK;

    while (x > prevX && y > prevY) {
      x--;
      y--;
      matches.push([aStart + x, bStart + y]);
    }

    x = prevX;
    y = prevY;
  }

  return matches.reverse();
}
