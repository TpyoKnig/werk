import type {PrDiagram} from '@n8n-werk/protocol/host-api/pr-diagram';

import type {Box, DiagramLayout, Point} from './layout';

/** Where the diagram sits in its frame: screen = diagram × k + (x, y). */
export interface View {
  x: number;
  y: number;
  k: number;
}

const FIT_MIN = 0.2;
const FIT_MAX = 2;
const ZOOM_MIN = 0.2;
const ZOOM_MAX = 4;

const clamp = (n: number, lo: number, hi: number) =>
  Math.min(hi, Math.max(lo, n));

/** Room kept clear on each side of the frame, in pixels: padding plus whatever overlays sit on that edge. */
export interface Insets {
  top: number;
  right: number;
  bottom: number;
  left: number;
}

export const FIT_PAD = 24;

/** `pad` on every side. */
export function insetsOf(pad = FIT_PAD): Insets {
  return {top: pad, right: pad, bottom: pad, left: pad};
}

/**
 * The insets that keep the diagram clear of the overlays: `pad`, or `gap` past an overlay's edge where it reaches in
 * further. `overlays` are each edge's overlay depth from the frame side (0 for none).
 */
export function overlayInsets(
  overlays: Partial<Insets>,
  pad = FIT_PAD,
  gap = 8,
): Insets {
  const side = (n = 0) => Math.max(pad, n > 0 ? n + gap : 0);

  return {
    top: side(overlays.top),
    right: side(overlays.right),
    bottom: side(overlays.bottom),
    left: side(overlays.left),
  };
}

/**
 * The view that shows the whole diagram centred in what's left of `box` after `insets` (a number pads every side
 * alike); never closer than 2×.
 */
export function fitView(
  layout: Pick<DiagramLayout, 'width' | 'height'>,
  box: {w: number; h: number},
  insets: Insets | number = FIT_PAD,
): View {
  const i = typeof insets === 'number' ? insetsOf(insets) : insets;
  const w = Math.max(1, layout.width);
  const h = Math.max(1, layout.height);
  const room = {w: box.w - i.left - i.right, h: box.h - i.top - i.bottom};
  const fit = Math.min(room.w / w, room.h / h);
  const k = clamp(
    Number.isFinite(fit) && fit > 0 ? fit : FIT_MIN,
    FIT_MIN,
    FIT_MAX,
  );

  return {
    x: i.left + (room.w - w * k) / 2,
    y: i.top + (room.h - h * k) / 2,
    k,
  };
}

/** Zooms by `factor`, keeping the diagram point under `at` (frame coordinates) where it is. */
export function zoomAt(v: View, factor: number, at: Point): View {
  const k = clamp(v.k * factor, ZOOM_MIN, ZOOM_MAX);
  const r = k / v.k;

  return {x: at.x - (at.x - v.x) * r, y: at.y - (at.y - v.y) * r, k};
}

export function panBy(v: View, dx: number, dy: number): View {
  return {x: v.x + dx, y: v.y + dy, k: v.k};
}

/** The least zoom a diagram opens at: 12px labels still read at about 7px. Fit may go lower when asked. */
export const READABLE_K = 0.6;
/** The most zoom a diagram opens at when it doesn't fit readably. */
const OPEN_MAX = 1;

/**
 * The view a diagram opens at: the fit, when that's readable (`READABLE_K` or more). Otherwise the larger of that floor
 * and the fit to the height (at most 1×), anchored at the left (where the user and UI columns are) unless it fits across, vertically
 * centred on `focusY` (diagram coordinates, the main band; the diagram's middle by default) without showing room above
 * or below the diagram. The user pans to the rest.
 */
export function openingView(
  layout: Pick<DiagramLayout, 'width' | 'height'>,
  box: {w: number; h: number},
  insets: Insets | number = FIT_PAD,
  {focusY}: {focusY?: number} = {},
): View {
  const fit = fitView(layout, box, insets);
  if (fit.k >= READABLE_K) return fit;

  const i = typeof insets === 'number' ? insetsOf(insets) : insets;
  const h = Math.max(1, layout.height);
  const room = {w: box.w - i.left - i.right, h: box.h - i.top - i.bottom};
  const k = clamp(room.h / h, READABLE_K, OPEN_MAX);
  const drawnH = h * k;

  const y =
    drawnH <= room.h
      ? i.top + (room.h - drawnH) / 2
      : clamp(
          i.top + room.h / 2 - (focusY ?? h / 2) * k,
          i.top + room.h - drawnH,
          i.top,
        );

  // Anchored at the left when it's wider than the room; centred when it fits across.
  const drawnW = Math.max(1, layout.width) * k;
  const x = drawnW <= room.w ? i.left + (room.w - drawnW) / 2 : i.left;

  return {x, y, k};
}

/**
 * The view after the frame takes a new size: the opening view (or, after Fit, the fit: `fit`), until the user has
 * panned or zoomed (`moved`); then theirs, kept. Fit and its key fit again whatever they did.
 */
export function viewOnResize(
  v: View | null,
  moved: boolean,
  layout: Pick<DiagramLayout, 'width' | 'height'>,
  box: {w: number; h: number},
  insets: Insets | number = FIT_PAD,
  {fit = false, focusY}: {fit?: boolean; focusY?: number} = {},
): View {
  if (v && moved) return v;

  return fit
    ? fitView(layout, box, insets)
    : openingView(layout, box, insets, {focusY});
}

/** `insets`, widened on each side where `extra` reaches further. */
export function withInsets(insets: Insets, extra?: Partial<Insets>): Insets {
  return {
    top: Math.max(insets.top, extra?.top ?? 0),
    right: Math.max(insets.right, extra?.right ?? 0),
    bottom: Math.max(insets.bottom, extra?.bottom ?? 0),
    left: Math.max(insets.left, extra?.left ?? 0),
  };
}

/** A reveal asked for while there was no view to move (not opened yet, or its frame hidden): done once there is. */
export interface PendingReveal {
  target: Box;
  /** Room kept clear beyond the overlays, such as a panel's. */
  extra?: Partial<Insets>;
}

/**
 * The view after the frame takes a size (see `viewOnResize`), with `pending` then brought into sight (see
 * `revealBox`). `revealed` says whether that moved it.
 */
export function settleView(
  v: View | null,
  moved: boolean,
  layout: Pick<DiagramLayout, 'width' | 'height'>,
  box: {w: number; h: number},
  insets: Insets,
  opts: {fit?: boolean; focusY?: number},
  pending: PendingReveal | null,
): {view: View; revealed: boolean} {
  const view = viewOnResize(v, moved, layout, box, insets, opts);
  if (!pending) return {view, revealed: false};
  const next = revealBox(
    view,
    pending.target,
    box,
    withInsets(insets, pending.extra),
  );

  return {view: next, revealed: next !== view};
}

/**
 * The view with `b` (diagram coordinates) in sight in `box`, clear of `insets`: unchanged when it's all in, else
 * centred on it in the room left.
 */
export function revealBox(
  v: View,
  b: Box,
  box: {w: number; h: number},
  insets: Insets | number = 0,
): View {
  const i = typeof insets === 'number' ? insetsOf(insets) : insets;
  const left = b.x * v.k + v.x;
  const top = b.y * v.k + v.y;
  const inside =
    left >= i.left &&
    top >= i.top &&
    left + b.w * v.k <= box.w - i.right &&
    top + b.h * v.k <= box.h - i.bottom;

  return inside
    ? v
    : {
        ...v,
        x: i.left + (box.w - i.left - i.right) / 2 - (b.x + b.w / 2) * v.k,
        y: i.top + (box.h - i.top - i.bottom) / 2 - (b.y + b.h / 2) * v.k,
      };
}

/** `text` cut to fit `max` (by `measure`) with a trailing ellipsis; as it is when it fits. */
export function ellipsize(
  text: string,
  max: number,
  measure: (text: string) => number,
): string {
  if (measure(text) <= max) return text;
  let lo = 0;
  let hi = text.length;

  // The longest prefix that still fits with the ellipsis.
  while (lo < hi) {
    const mid = Math.ceil((lo + hi) / 2);
    if (measure(`${text.slice(0, mid).trimEnd()}…`) <= max) lo = mid;
    else hi = mid - 1;
  }

  return `${text.slice(0, lo).trimEnd()}…`;
}

/**
 * The y (diagram coordinates) of the main band: the middle of the components in the boundary with the most of them
 * (the unbounded ones count as one more group). Undefined for an empty diagram.
 */
export function mainBandY(
  d: Pick<PrDiagram, 'components'>,
  layout: Pick<DiagramLayout, 'nodes'>,
): number | undefined {
  const groups = new Map<string, number[]>();
  const boundaryOf = new Map(d.components.map(c => [c.id, c.boundary ?? '']));

  for (const n of layout.nodes) {
    const g = boundaryOf.get(n.id) ?? '';
    const list = groups.get(g) ?? [];
    list.push(n.y + n.h / 2);
    groups.set(g, list);
  }

  let best: number[] | undefined;

  for (const list of groups.values())
    if (!best || list.length > best.length) best = list;

  if (!best) return undefined;

  return (Math.min(...best) + Math.max(...best)) / 2;
}

/** The box around the boxes in `nodes` whose ids are in `ids`; undefined when none is. */
export function unionBox(
  nodes: readonly ({id: string} & Box)[],
  ids: ReadonlySet<string>,
): Box | undefined {
  let x0 = Infinity;
  let y0 = Infinity;
  let x1 = -Infinity;
  let y1 = -Infinity;

  for (const n of nodes) {
    if (!ids.has(n.id)) continue;
    x0 = Math.min(x0, n.x);
    y0 = Math.min(y0, n.y);
    x1 = Math.max(x1, n.x + n.w);
    y1 = Math.max(y1, n.y + n.h);
  }

  return x0 === Infinity ? undefined : {x: x0, y: y0, w: x1 - x0, h: y1 - y0};
}
