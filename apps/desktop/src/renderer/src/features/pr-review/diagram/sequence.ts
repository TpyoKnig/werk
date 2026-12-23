import type {PrDiagram} from '@n8n-werk/protocol/host-api/pr-diagram';

import {wrapLabel} from './focus';
import type {Change} from './palette';

/** Room each lifeline takes across: lifelines are this far apart (at least), centred in their lane. */
export const LANE_W = 180;
/** A row's height when its label and note take a line each. */
export const ROW_H = 56;
/** The lifeline headers' band at the top. */
export const HEADER_H = 64;
/** Room below the last row. */
export const FOOT_H = 24;
/** Space a row keeps above its label and below its note. */
const ROW_PAD = 6;

/** A lifeline's header box: a lane less a gap, a little below the band's top to leave room for its change badge. */
export const BOX_W = LANE_W - 12;
export const BOX_Y = 12;
/** The header box's padding and its icon's room (16 + 8), as on the map's boxes. */
export const BOX_PAD = 12;
export const LABEL_X = BOX_PAD + 16 + 8;
/** The room a header's label and sublabel wrap to. */
export const HEADER_TEXT_W = BOX_W - LABEL_X - BOX_PAD;
/** Line heights in a header: the label's (12px) and the sublabel's (11px). */
export const HEADER_LABEL_LH = 15;
export const HEADER_SUB_LH = 14;
/** A header box with one line each is this tall, as the map's boxes are. */
const BOX_MIN_H = 44;
const BOX_PAD_Y = 8;
/** Room between the header boxes and the first row. */
const HEADER_GAP = 8;

export type StepKind = 'call' | 'return' | 'async';

export interface SequenceLifeline {
  id: string;
  /** The lifeline's x, the middle of its lane. */
  x: number;
}

export interface SequenceRow {
  /** The step's index in its flow. */
  i: number;
  /** Where the arrow starts and ends: for a return, the callee and the caller. */
  from: string;
  to: string;
  kind: StepKind;
  /** The step's label, else its link's; a return has only its own, else none. */
  label: string;
  note: string;
  /** The link's change, drawn as the arrow's colour. */
  change: Change;
  /** The arrow's y. */
  y: number;
  /** The row's band: from `top`, `h` tall. */
  top: number;
  h: number;
  /** The arrow's span across, left to right (whichever way it points). */
  x0: number;
  x1: number;
}

/** A call coming back that the flow left out: drawn muted, unlabelled and unnumbered, and not a step. */
export interface ImpliedReturn {
  /** The callee and the caller it returns to. */
  from: string;
  to: string;
  y: number;
  top: number;
  h: number;
  x0: number;
  x1: number;
}

export interface SequenceModel {
  lifelines: SequenceLifeline[];
  /** One per step, in order: `rows[i]` is step `i`. */
  rows: SequenceRow[];
  /** The returns the flow left out, placed between the rows where each call comes back. */
  returns: ImpliedReturn[];
  width: number;
  height: number;
}

/** The room a row's text takes above its arrow (the label) and below it (the note), given the arrow's span. */
export type RowMeasure = (row: {label: string; note: string; span: number}) => {
  above: number;
  below: number;
};

const ONE_LINE: RowMeasure = () => ({
  above: ROW_H / 2 - ROW_PAD,
  below: ROW_H / 2 - ROW_PAD,
});

/**
 * A header's label and sublabel, wrapped whole to HEADER_TEXT_W (by each one's `measure`): in at most three lines (two
 * for the sublabel) when that fits, else in as many as it takes, and a run with no break is broken anywhere. Never cut.
 */
export function headerText(
  c: {label: string; sublabel?: string},
  measureLabel: (t: string) => number,
  measureSub: (t: string) => number,
): {label: string[]; sublabel: string[]} {
  return {
    label: wrapWithin(c.label, measureLabel, 3),
    sublabel: c.sublabel ? wrapWithin(c.sublabel, measureSub, 2) : [],
  };
}

function wrapWithin(
  text: string,
  measure: (t: string) => number,
  lines: number,
): string[] {
  const w = HEADER_TEXT_W;
  let out = wrapLabel(text, w, measure, lines);
  // Fewer lines only by going wider than the box: take more lines instead.
  if (out.some(l => measure(l) > w))
    out = wrapLabel(text, w, measure, Infinity);

  return out.flatMap(l =>
    measure(l) > w ? breakAnywhere(l, w, measure) : [l],
  );
}

/** A line with no break that fits, cut into pieces that each fit. */
function breakAnywhere(
  line: string,
  w: number,
  measure: (t: string) => number,
): string[] {
  const out: string[] = [];
  let cur = '';

  for (const ch of line) {
    if (cur && measure(cur + ch) > w) {
      out.push(cur);
      cur = '';
    }

    cur += ch;
  }

  if (cur) out.push(cur);

  return out;
}

/** How tall a header box is for its wrapped text; never shorter than the map's boxes. */
export function headerBoxH(t: {label: string[]; sublabel: string[]}): number {
  return Math.max(
    BOX_MIN_H,
    2 * BOX_PAD_Y +
      t.label.length * HEADER_LABEL_LH +
      t.sublabel.length * HEADER_SUB_LH,
  );
}

/** The header band for boxes `boxH` tall. */
export const headerBand = (boxH: number): number =>
  Math.max(HEADER_H, BOX_Y + boxH + HEADER_GAP);

/** An implied return's row: shorter than a step's, since it has no text. */
export const RETURN_H = 32;

const EMPTY: SequenceModel = {
  lifelines: [],
  rows: [],
  returns: [],
  width: 0,
  height: 0,
};

/**
 * Flow `flow` of `d` as a sequence diagram: one lifeline per component on it, in order of first appearance (a step's
 * `from` before its `to`), a lane apart; one row per step going down below the header, each as tall as its text needs
 * (`measure`, one line each by default) and never shorter than ROW_H, below a header band `headerH` tall (at least
 * HEADER_H; see `headerBand`). Nothing for no flow or an empty one.
 */
export function sequenceModel(
  d: PrDiagram,
  flow: number | null,
  measure: RowMeasure = ONE_LINE,
  headerH: number = HEADER_H,
): SequenceModel {
  const steps = flow === null ? undefined : d.flows[flow]?.steps;
  if (!steps?.length) return EMPTY;

  const xs = new Map<string, number>();

  for (const s of steps)
    for (const id of [s.from, s.to])
      if (!xs.has(id)) xs.set(id, LANE_W / 2 + xs.size * LANE_W);

  const rows: SequenceRow[] = [];
  const returns: ImpliedReturn[] = [];
  let top = Math.max(HEADER_H, headerH);
  // The calls made and not yet come back, innermost last.
  const open: {caller: string; callee: string}[] = [];

  /** Closes the innermost open call, drawing its way back. */
  const comeBack = () => {
    const c = open.pop();
    if (!c) return;
    const xf = xs.get(c.callee)!;
    const xt = xs.get(c.caller)!;

    returns.push({
      from: c.callee,
      to: c.caller,
      y: top + RETURN_H / 2,
      top,
      h: RETURN_H,
      x0: Math.min(xf, xt),
      x1: Math.max(xf, xt),
    });

    top += RETURN_H;
  };

  /** Before `id` acts, the calls it made have all come back to it: those above its own are closed. */
  const backTo = (id: string) => {
    const at = open.findLastIndex(c => c.callee === id);
    // Not in a call (the flow's first caller, or woken by an async step): everything from the first call it made
    // upwards comes back, those calls and whatever they made in turn; calls others still have open stay open.
    const keep = at >= 0 ? at + 1 : open.findIndex(c => c.caller === id);
    if (keep < 0) return;
    while (open.length > keep) comeBack();
  };

  steps.forEach((s, i) => {
    // A return answers the call the other way.
    const [a, b] = s.kind === 'return' ? [s.to, s.from] : [s.from, s.to];

    const between = d.links.filter(l => l.from === a && l.to === b);
    // An async link wins when there's one: a step with no kind over it doesn't wait (older diagrams were stored
    // without the kind the sanitizer now gives it).
    const asyncLink = between.find(l => l.async);
    // Stored as call, return or async; anything else draws as a call.
    let kind: StepKind =
      s.kind === 'return' || s.kind === 'async' ? s.kind : 'call';

    if (s.kind === undefined && asyncLink) kind = 'async';
    const link = (kind === 'async' && asyncLink) || between[0];

    if (kind === 'return') {
      // It closes the call it answers, after whatever that call made in turn has come back.
      const at = open.findLastIndex(
        c => c.caller === s.to && c.callee === s.from,
      );

      if (at >= 0) {
        while (open.length > at + 1) comeBack();
        open.pop();
      } else backTo(s.from);
    } else backTo(s.from);

    // A return shows what comes back, never the request's label: unlabelled when the step names nothing.
    const label = s.label || (kind === 'return' ? '' : link?.label) || '';
    const xf = xs.get(s.from)!;
    const xt = xs.get(s.to)!;
    const x0 = Math.min(xf, xt);
    const x1 = Math.max(xf, xt);
    const {above, below} = measure({label, note: s.note, span: x1 - x0});
    const h = Math.max(ROW_H, above + below + 2 * ROW_PAD);
    // The text's block centred in the row, the arrow between label and note.
    const y = top + (h - above - below) / 2 + above;

    rows.push({
      i,
      from: s.from,
      to: s.to,
      kind,
      label,
      note: s.note,
      change: link?.change ?? 'context',
      y,
      top,
      h,
      x0,
      x1,
    });

    top += h;
    if (kind === 'call') open.push({caller: s.from, callee: s.to});
  });

  // What's still open comes back at the end, innermost first.
  while (open.length) comeBack();

  return {
    lifelines: [...xs].map(([id, x]) => ({id, x})),
    rows,
    returns,
    width: xs.size * LANE_W,
    height: top + FOOT_H,
  };
}
