import {
  ROLE_RANK,
  type PrDiagram,
} from '@n8n-werk/protocol/host-api/pr-diagram';
import type {ElkExtendedEdge, ElkNode} from 'elkjs/lib/elk-api';
import ELK from 'elkjs/lib/elk.bundled.js';

import {LABEL_LINE_H, LINK_LABEL_MAX, wrapLabel} from './focus';

export interface Point {
  x: number;
  y: number;
}
export interface Box {
  x: number;
  y: number;
  w: number;
  h: number;
}

export interface DiagramLayout {
  width: number;
  height: number;
  nodes: ({id: string} & Box)[];
  boundaries: ({id: string} & Box)[];
  links: {
    /** The link's index in the diagram, as a string. */
    id: string;
    from: string;
    to: string;
    /** Start, bend points, end; absolute. */
    points: Point[];
    /** Midpoint of the longest horizontal segment (of the longest segment when none is). */
    labelAt?: Point;
    /** How the path travels (see `planLinks`). */
    route?: Route;
    /** The widest its label may be drawn: set for a path between level parts, whose label has only the gap. */
    labelMax?: number;
    /**
     * Set when other links run between the same two parts in the same direction: the id of the first of them. They're
     * drawn as one path, with the same points.
     */
    bundle?: string;
  }[];
}

const NODE_MIN = {w: 140, h: 52};
/** Wider labels are cut short with an ellipsis when drawn. */
const NODE_MAX_W = 280;
const ICON = 16 + 8;
const PAD = 24;
const LABEL_ROOM = 28;
const BOUNDARY_PAD = {x: 16, y: 16};
const MARGIN = 16;
const STACK_GAP = 28;
const BAND_GAP = 24;

const defaultMeasure = (text: string) => text.length * 7;

const elk = new ELK();

/**
 * Lays a PR diagram out left to right, one column per role rank.
 *
 * ELK's layered algorithm (with partitions, so x follows rank) decides the columns and the order inside them. ELK's
 * partitioning does not hold inside compound nodes, so boundaries are not ELK nodes. Instead, after ELK, every boundary
 * gets its own horizontal band (and the unbounded components one more band): inside a band each column's members are
 * stacked top to bottom in ELK's order. A boundary box is its band's extent across its members' columns, so boxes never
 * overlap each other and never contain a non-member. ELK's edge sections no longer fit, so links are re-routed here,
 * each the short way by where its target sits (see `planLinks`).
 */
export async function layoutDiagram(
  d: PrDiagram,
  measure: (text: string) => number = defaultMeasure,
): Promise<DiagramLayout> {
  const bIndex = new Map(d.boundaries.map((b, i) => [b.id, i]));
  const unbounded = d.boundaries.length;

  const bandOf = new Map(
    d.components.map(c => [
      c.id,
      (c.boundary !== undefined ? bIndex.get(c.boundary) : undefined) ??
        unbounded,
    ]),
  );

  const rankOf = new Map(d.components.map(c => [c.id, ROLE_RANK[c.role]]));
  const placeOf = placeBands(d, bandOf, rankOf, unbounded);

  const ordered = d.components
    .map((c, i) => ({c, i}))
    .sort(
      (a, b) =>
        placeOf.get(a.c.id)! - placeOf.get(b.c.id)! ||
        ROLE_RANK[a.c.role] - ROLE_RANK[b.c.role] ||
        a.i - b.i,
    )
    .map(x => x.c);

  const children: ElkNode[] = ordered.map(c => ({
    id: c.id,
    width: Math.min(
      NODE_MAX_W,
      Math.max(
        NODE_MIN.w,
        Math.ceil(
          Math.max(measure(c.label), c.sublabel ? measure(c.sublabel) : 0) +
            ICON +
            PAD,
        ),
      ),
    ),
    height: c.sublabel ? Math.max(NODE_MIN.h, 56) : NODE_MIN.h,
    layoutOptions: {
      'elk.partitioning.partition': String(ROLE_RANK[c.role]),
    },
  }));

  const edges: ElkExtendedEdge[] = d.links.map((l, i) => ({
    id: String(i),
    sources: [l.from],
    targets: [l.to],
  }));

  const root: ElkNode = {
    id: 'root',
    layoutOptions: {
      'elk.algorithm': 'layered',
      'elk.direction': 'RIGHT',
      'elk.partitioning.activate': 'true',
      'elk.separateConnectedComponents': 'false',
      'elk.edgeRouting': 'ORTHOGONAL',
      'elk.layered.considerModelOrder.strategy': 'NODES_AND_EDGES',
      'elk.layered.crossingMinimization.forceNodeModelOrder': 'true',
      'elk.spacing.nodeNode': '28',
      'elk.layered.spacing.nodeNodeBetweenLayers': '72',
      'elk.layered.spacing.edgeNodeBetweenLayers': '24',
      'elk.padding': `[top=${MARGIN},left=${MARGIN},bottom=${MARGIN},right=${MARGIN}]`,
    },
    children,
    edges,
  };

  const out = await elkLayout(root);
  const elkNodes = out.children ?? [];

  // Band pass: every band's columns, each stacked top to bottom in ELK's order.
  const ranks = [...new Set(elkNodes.map(n => rankOf.get(n.id) ?? 0))].sort(
    (x, y) => x - y,
  );

  const positions = [
    ...new Set(d.components.map(c => placeOf.get(c.id)!)),
  ].sort((x, y) => x - y);

  const posOf = new Map(positions.map((b, i) => [b, i]));
  const stack = new Map<string, string[]>();
  const stackKey = (pos: number, rank: number) => `${pos}:${rank}`;

  for (const n of [...elkNodes].sort((a, b) => (a.y ?? 0) - (b.y ?? 0))) {
    const key = stackKey(posOf.get(placeOf.get(n.id)!)!, rankOf.get(n.id) ?? 0);
    stack.set(key, [...(stack.get(key) ?? []), n.id]);
  }

  orderStacks(d, stack, posOf, placeOf, rankOf, ranks);

  const topo: Topology = {
    ranks,
    positions: positions.length,
    rankOf,
    posOf: new Map(
      d.components.map(c => [c.id, posOf.get(placeOf.get(c.id)!)!]),
    ),
    stack: (pos, rank) => stack.get(stackKey(pos, rank)) ?? [],
  };

  // A link label's text width as the layout measures it: the boxes' measure scaled to the labels' font, with a little
  // slack so the view, measuring the real font, never needs more than was kept.
  const linkText = (text: string) =>
    measure(text) * LINK_FONT_RATIO + LABEL_SLACK;

  const plan = planLinks(d, topo, linkText);

  // Stack each band's columns; `rel` is a node's y relative to its band's content top. Neighbours joined by a vertical
  // link sit further apart, so the arrow and its label have room.
  const rel = new Map<string, number>();
  const contentH = new Map<number, number>();
  const sizeOf = new Map(elkNodes.map(n => [n.id, n]));

  for (const [key, ids] of stack) {
    const pos = Number(key.split(':')[0]);
    let y = 0;

    for (const [k, id] of ids.entries()) {
      if (k > 0)
        y += verticalGap(plan.verticalPairs.get(pairKey(ids[k - 1]!, id)) ?? 0);
      rel.set(id, y);
      y += sizeOf.get(id)?.height ?? 0;
    }

    contentH.set(pos, Math.max(contentH.get(pos) ?? 0, y));
  }

  // Place the bands. Each gap between bands (and above the first and below the last) grows by a lane per link that
  // runs along it.
  const bandBox = new Map<number, {y: number; h: number; top: number}>();
  const gapTop = new Map<number, number>();
  const lanesIn = (g: number) => plan.lanes.get(g) ?? 0;
  let yCursor = MARGIN;

  gapTop.set(0, yCursor);
  if (lanesIn(0) > 0) yCursor += (lanesIn(0) + 1) * LANE_GAP;

  for (const [pos, band] of positions.entries()) {
    const bounded = band < d.boundaries.length;
    const head = bounded ? LABEL_ROOM + BOUNDARY_PAD.y : 0;
    const h = head + (contentH.get(pos) ?? 0) + (bounded ? BOUNDARY_PAD.y : 0);
    bandBox.set(band, {y: yCursor, h, top: yCursor + head});
    yCursor += h;
    gapTop.set(pos + 1, yCursor);
    yCursor += BAND_GAP + lanesIn(pos + 1) * LANE_GAP;
  }

  const laneY = (g: number, lane: number) =>
    g === 0
      ? gapTop.get(0)! + (lane + 1) * LANE_GAP
      : gapTop.get(g)! + BAND_GAP / 2 + lane * LANE_GAP;

  const yOf = (id: string) =>
    bandBox.get(placeOf.get(id) ?? 0)!.top + (rel.get(id) ?? 0);

  // A straight path between two parts level with each other has nowhere near its line for a label but the gap between
  // them: that gap grows toward room for it (the bundle's labels joined, as drawn), within FIT_WIDTH (see
  // `placeColumns`). A label longer than the room it gets is cut to it (`labelMax`).
  const labelRoom = new Map<number, number>();
  const level = new Set<number>();

  for (const [i, p] of plan.plans.entries()) {
    if (p?.route !== 'straight') continue;
    const l = d.links[i]!;
    const a = sizeOf.get(l.from);
    const b = sizeOf.get(l.to);
    if (!a || !b) continue;
    const ya = yOf(l.from);
    const yb = yOf(l.to);
    if (!(ya < yb + (b.height ?? 0) && yb < ya + (a.height ?? 0))) continue;
    level.add(i);

    // Room for the widest member's label on one line; a narrower gap wraps it (see `wrapLabel`).
    const w = Math.min(
      LINK_LABEL_MAX,
      Math.max(
        ...d.links
          .filter((_, j) => plan.leader[j] === i)
          .map(x => linkText(x.label)),
      ) + LINK_LABEL_PAD,
    );

    labelRoom.set(
      p.srcGap,
      Math.max(labelRoom.get(p.srcGap) ?? 0, w + 2 * LANE_GAP),
    );
  }

  const {colX, gutterL, gutterR} = placeColumns(
    elkNodes,
    rankOf,
    ranks,
    plan,
    labelRoom,
  );

  const dx = MARGIN + BOUNDARY_PAD.x + gutterL;

  const nodes: DiagramLayout['nodes'] = elkNodes.map(c => ({
    id: c.id,
    x: dx + (colX.get(rankOf.get(c.id) ?? 0) ?? 0),
    y: yOf(c.id),
    w: c.width ?? 0,
    h: c.height ?? 0,
  }));

  const nodeById = new Map(nodes.map(n => [n.id, n]));
  const boundaries: DiagramLayout['boundaries'] = [];

  for (const [i, b] of d.boundaries.entries()) {
    const members = nodes.filter(n => bandOf.get(n.id) === i);
    const band = bandBox.get(i);

    if (members.length === 0 || !band) continue;

    const x0 = Math.min(...members.map(m => m.x)) - BOUNDARY_PAD.x;
    const x1 = Math.max(...members.map(m => m.x + m.w)) + BOUNDARY_PAD.x;
    boundaries.push({id: b.id, x: x0, y: band.y, w: x1 - x0, h: band.h});
  }

  // The room a level path's label has: its gap, less a lane either side.
  const colRight = new Map<number, number>();
  const colLeft = new Map<number, number>();

  for (const n of nodes) {
    const r = rankOf.get(n.id) ?? 0;
    colRight.set(r, Math.max(colRight.get(r) ?? -Infinity, n.x + n.w));
    colLeft.set(r, Math.min(colLeft.get(r) ?? Infinity, n.x));
  }

  const labelMax = new Map<number, number>();

  for (const i of level) {
    const l = d.links[i]!;
    const room =
      colLeft.get(rankOf.get(l.to)!)! - colRight.get(rankOf.get(l.from)!)!;

    labelMax.set(i, room - 2 * LANE_GAP);
  }

  const links = routeLinks(d, plan, nodes, nodeById, rankOf, laneY, {
    left: gutterL,
    right: gutterR,
  }).map((k, i) => {
    const max = labelMax.get(plan.leader[i]!);

    return max === undefined ? k : {...k, labelMax: max};
  });

  const points = links.flatMap(l => l.points);

  return {
    // Never less than the margins, so an empty diagram still has a finite size to fit and export.
    width: Math.max(
      2 * MARGIN,
      ...nodes.map(n => n.x + n.w + gutterR + MARGIN),
      ...boundaries.map(b => b.x + b.w + MARGIN),
      ...points.map(p => p.x + MARGIN),
    ),
    height: Math.max(
      2 * MARGIN,
      yCursor,
      ...nodes.map(n => n.y + n.h + MARGIN),
      ...points.map(p => p.y + MARGIN),
    ),
    nodes,
    boundaries,
    links,
  };
}

/**
 * The band whose rows each part is drawn in. A boundary's members are drawn in its band. A part outside every boundary
 * (a store, an outside service, the user) is drawn in the rows of the boundary it links to most, beside its callers,
 * so its links run straight (ties go to the earlier band), when more than half of its links go there. It stays outside the box: a box spans only its members'
 * columns, so a part whose column falls within that span keeps the band of its own, as does a part with no links.
 */
function placeBands(
  d: PrDiagram,
  bandOf: Map<string, number>,
  rankOf: Map<string, number>,
  unbounded: number,
): Map<string, number> {
  const span = new Map<number, {lo: number; hi: number}>();

  for (const c of d.components) {
    const b = bandOf.get(c.id)!;
    if (b === unbounded) continue;
    const r = rankOf.get(c.id)!;
    const s = span.get(b);
    span.set(b, {lo: Math.min(s?.lo ?? r, r), hi: Math.max(s?.hi ?? r, r)});
  }

  const place = new Map(bandOf);

  for (const c of d.components) {
    if (bandOf.get(c.id) !== unbounded) continue;
    const counts = new Map<number, number>();

    for (const l of d.links) {
      const other = l.from === c.id ? l.to : l.to === c.id ? l.from : undefined;
      const b = other === undefined ? undefined : bandOf.get(other);
      if (b === undefined || b === unbounded) continue;
      counts.set(b, (counts.get(b) ?? 0) + 1);
    }

    let best: number | undefined;

    for (const [b, n] of [...counts].sort((x, y) => x[0] - y[0]))
      if (best === undefined || n > counts.get(best)!) best = b;

    const r = rankOf.get(c.id)!;
    const s = best === undefined ? undefined : span.get(best);
    // Only when most of its links go there: a part linked all over stays in its own band.
    const total = d.links.filter(l => l.from === c.id || l.to === c.id).length;
    const most = best !== undefined && counts.get(best)! * 2 > total;
    if (most && s && (r < s.lo || r > s.hi)) place.set(c.id, best!);
  }

  return place;
}

/**
 * Reorders each column's parts within a band by where their neighbours sit (the barycentre heuristic), sweeping right
 * then left, so links cross less. ELK's order is the start; it doesn't know about bands, and parts drawn beside their
 * callers (see `placeBands`) join stacks ELK never saw.
 */
function orderStacks(
  d: PrDiagram,
  stack: Map<string, string[]>,
  posOf: Map<number, number>,
  placeOf: Map<string, number>,
  rankOf: Map<string, number>,
  ranks: number[],
) {
  const neighbours = new Map<string, string[]>();

  for (const l of d.links) {
    neighbours.set(l.from, [...(neighbours.get(l.from) ?? []), l.to]);
    neighbours.set(l.to, [...(neighbours.get(l.to) ?? []), l.from]);
  }

  // Height of a part across the whole diagram: its band, then its place in its stack.
  const height = (id: string) => {
    const pos = posOf.get(placeOf.get(id)!)!;
    const list = stack.get(`${pos}:${rankOf.get(id)}`) ?? [];

    return pos * 1000 + list.indexOf(id);
  };

  for (const order of [ranks, [...ranks].reverse()])
    for (const rank of order)
      for (const [key, list] of stack) {
        if (Number(key.split(':')[1]) !== rank || list.length < 2) continue;

        const centre = new Map(
          list.map((id, i) => {
            const near = (neighbours.get(id) ?? []).filter(
              n => rankOf.get(n) !== rank,
            );

            return [
              id,
              near.length > 0
                ? near.reduce((sum, n) => sum + height(n), 0) / near.length
                : height(id) + i * 1e-3,
            ];
          }),
        );

        const before = list.map(id => [id, height(id)] as const);
        list.sort(
          (a, b) =>
            centre.get(a)! - centre.get(b)! ||
            before.find(x => x[0] === a)![1] - before.find(x => x[0] === b)![1],
        );
      }
}

/**
 * ELK's layout, or a plainer one when ELK throws (it does on a few dense graphs): first with connected pieces laid out
 * apart, then none at all, every column in model order. Only ELK's order inside a column is used, so the fallback
 * still draws a proper diagram.
 */
async function elkLayout(root: ElkNode): Promise<ElkNode> {
  try {
    return await elk.layout(root);
  } catch {
    try {
      return await elk.layout({
        ...root,
        layoutOptions: {
          ...root.layoutOptions,
          'elk.separateConnectedComponents': 'true',
        },
      });
    } catch {
      return {
        ...root,
        children: (root.children ?? []).map((c, i) => ({...c, x: 0, y: i})),
      };
    }
  }
}

const LANE_GAP = 8;
/** Link labels are 11px against the boxes' 12px, which `measure` measures. */
const LINK_FONT_RATIO = 11 / 12;
/** A link label's padding inside its halo. */
const LINK_LABEL_PAD = 10;
/** A label's padding top and bottom, as the view draws it: one line is LABEL_LINE_H + this. */
const LABEL_PAD_Y = 5;
/** Kept on top of a label's measured width, as the view measures the real font and rounds up. */
const LABEL_SLACK = 4;
/**
 * The width a diagram's label gaps may grow it to: what fits a 1000px canvas, less the 24px fit insets, at 0.75 (the
 * least zoom at which its 12px labels read well). A diagram wider than this without them isn't widened further.
 */
const FIT_WIDTH = (1000 - 48) / 0.75;
/**
 * Room between two stacked parts: STACK_GAP, or with vertical paths between them, room for an arrow and for their
 * labels (`labels`: their wrapped heights, each with a lane) beside them, one above the other.
 */
const verticalGap = (labels: number) =>
  labels === 0 ? STACK_GAP : 22 + labels;

/** The least room between two columns: an arrow, a stub and a boundary's padding on either side. */
const COL_GAP = 56;
/** The room a gap needs for `slots` vertical runs, LANE_GAP apart and from its sides. */
const gapNeed = (slots: number) => (slots + 1) * LANE_GAP;
/** Room left of the first column and right of the last for links that go around. */
const EDGE_GUTTER = 32;
const END_OF_ROWS = 1_000;

const pairKey = (a: string, b: string) => (a < b ? `${a}\n${b}` : `${b}\n${a}`);

/**
 * Where each role's column starts (relative to the first), and how wide the gutters left of the first column and right
 * of the last are. A column is as wide as its widest box, whatever ELK did: ELK puts linked parts of one role in layers
 * of their own, but the band pass stacks a role's parts in one column, so ELK's x would leave empty columns. Each gap is
 * at least COL_GAP, has room for its vertical runs, LANE_GAP apart, and for the labels `labelRoom` asks for.
 */
function placeColumns(
  elkNodes: ElkNode[],
  rankOf: Map<string, number>,
  ranks: number[],
  plan: {slots: Map<number, number>},
  labelRoom: Map<number, number> = new Map(),
) {
  const width = new Map<number, number>();

  for (const n of elkNodes) {
    const k = rankOf.get(n.id) ?? 0;
    width.set(k, Math.max(width.get(k) ?? 0, n.width ?? 0));
  }

  const need = (gap: number) => gapNeed(plan.slots.get(gap) ?? 0);
  // Gutters only when a path runs there.
  const gutterL =
    ranks.length > 0 && plan.slots.has(ranks[0]!)
      ? Math.max(EDGE_GUTTER, need(ranks[0]!))
      : 0;

  const gutterR = plan.slots.has(END_OF_ROWS)
    ? Math.max(EDGE_GUTTER, need(END_OF_ROWS))
    : 0;

  // Each gap is as wide as its runs need; gaps holding a level path's label widen toward the label, sharing what's
  // left of FIT_WIDTH evenly (a gap that needs less gives the rest to the others).
  const gaps = ranks.slice(1);
  const base = new Map(gaps.map(r => [r, Math.max(COL_GAP, need(r))]));
  const used =
    2 * (MARGIN + BOUNDARY_PAD.x) +
    gutterL +
    gutterR +
    ranks.reduce((sum, r) => sum + (width.get(r) ?? 0), 0) +
    gaps.reduce((sum, r) => sum + base.get(r)!, 0);

  let spare = Math.max(0, FIT_WIDTH - used);
  const wants = gaps
    .map(r => ({r, more: Math.max(0, (labelRoom.get(r) ?? 0) - base.get(r)!)}))
    .filter(w => w.more > 0)
    .sort((x, y) => x.more - y.more || x.r - y.r);

  const extra = new Map<number, number>();

  for (const [k, w] of wants.entries()) {
    const give = Math.min(w.more, spare / (wants.length - k));
    extra.set(w.r, give);
    spare -= give;
  }

  const colX = new Map<number, number>();
  let x = 0;

  for (const [i, r] of ranks.entries()) {
    if (i > 0) x += base.get(r)! + (extra.get(r) ?? 0);
    colX.set(r, x);
    x += width.get(r) ?? 0;
  }

  return {colX, gutterL, gutterR};
}

/** The columns and bands, and who is stacked where, before anything has a position. */
interface Topology {
  ranks: number[];
  /** How many bands have parts. */
  positions: number;
  rankOf: Map<string, number>;
  /** A part's band, by its position top to bottom. */
  posOf: Map<string, number>;
  /** The parts of one column in one band, top to bottom. */
  stack: (pos: number, rank: number) => string[];
}

/** How a drawn path travels: see `planLinks`. */
export type Route = 'straight' | 'vertical' | 'side' | 'over' | 'around';

type Side = 'top' | 'bottom';

interface LinkPlan {
  route: Route;
  /** Gap (by the rank of the column to its right) the first vertical run sits in. */
  srcGap: number;
  /** Gap the last vertical run sits in. */
  dstGap: number;
  /** Slot of each vertical run within its gap. */
  srcSlot: number;
  dstSlot: number;
  /** `over` and `around`: the gap between bands it runs along (0 above the first band), and its lane there. */
  gap: number;
  lane: number;
  /** `over`: the sides of the source and the target it leaves and enters by. */
  srcSide?: Side;
  dstSide?: Side;
}

/**
 * Decides how every drawn path travels, from columns, bands and stacking alone. Links from one part to another in the
 * same direction are one path (a bundle; its first link leads). By where the target sits:
 *
 * - The next column: `straight`, out of the right side, through the gap, into the left side.
 * - The same column, the next part in its stack (across empty bands too): `vertical`, a straight run between the
 *   facing edges.
 * - The same column, with parts between: `side`, out of the right side, down or up the gap after the column, and back
 *   into the target's right side.
 * - An earlier column: `over`, out of the top or bottom (whichever faces the target's band; the bottom when level),
 *   along the band gap there, into the target's bottom or top, when nothing in either column is in the way.
 * - Otherwise (a column further right than the next, or an `over` that's blocked): `around`, out into the gap after the
 *   source's column, along the gap below the upper band, and in from the gap before the target's column.
 *
 * `lanes` counts the paths per band gap and `slots` the vertical runs per column gap.
 */
function planLinks(
  d: PrDiagram,
  t: Topology,
  linkText: (text: string) => number,
) {
  const slots = new Map<number, number>();
  const lanes = new Map<number, number>();
  // How much label height the vertical paths joining two stacked neighbours carry: they sit further apart for it.
  const verticalPairs = new Map<string, number>();
  const gapAfter = (r: number) => t.ranks.find(k => k > r) ?? END_OF_ROWS;

  // Bundles: the first link from one part to another leads; later ones in the same direction follow it.
  const leaderOf = new Map<string, number>();
  const leader = d.links.map((l, i) => {
    // Only links that also look alike: a different change or async-ness is drawn on its own, honestly.
    const key = `${l.from}\n${l.to}\n${l.change ?? 'context'}\n${l.async === true}`;
    if (!leaderOf.has(key)) leaderOf.set(key, i);

    return leaderOf.get(key)!;
  });

  // A path's label height: every member's label wrapped to LINK_LABEL_MAX, one under the other.
  const labelHeight = (lead: number) =>
    d.links.reduce(
      (sum, l, j) =>
        leader[j] === lead
          ? sum +
            wrapLabel(l.label, LINK_LABEL_MAX, linkText).length * LABEL_LINE_H
          : sum,
      0,
    ) + LABEL_PAD_Y;

  // The whole column top to bottom, across bands.
  const column = (rank: number) =>
    Array.from({length: t.positions}, (_, pos) => t.stack(pos, rank)).flat();

  const first = (id: string) =>
    t.stack(t.posOf.get(id)!, t.rankOf.get(id)!)[0] === id;

  const last = (id: string) =>
    t.stack(t.posOf.get(id)!, t.rankOf.get(id)!).at(-1) === id;

  /** No part of column `rank` in bands `from` to `to` (inclusive; none when from > to). */
  const emptyIn = (rank: number, from: number, to: number) => {
    for (let pos = from; pos <= to; pos++)
      if (t.stack(pos, rank).length > 0) return false;

    return true;
  };

  /** Whether a path can run from gap `g` into the target `id`: through its top when its band is at or below the gap. */
  const entry = (id: string, g: number): Side | undefined => {
    const pos = t.posOf.get(id)!;
    const rank = t.rankOf.get(id)!;

    if (pos >= g)
      return first(id) && emptyIn(rank, g, pos - 1) ? 'top' : undefined;

    return last(id) && emptyIn(rank, pos + 1, g - 1) ? 'bottom' : undefined;
  };

  const wants = new Map<
    number,
    {i: number; role: number; end: 'src' | 'dst'}[]
  >();

  const want = (gap: number, i: number, role: number, end: 'src' | 'dst') => {
    wants.set(gap, [...(wants.get(gap) ?? []), {i, role, end}]);
  };

  const lane = (g: number) => {
    const n = lanes.get(g) ?? 0;
    lanes.set(g, n + 1);

    return n;
  };

  const base = {srcGap: 0, dstGap: 0, srcSlot: 0, dstSlot: 0, gap: 0, lane: 0};

  const plans: (LinkPlan | undefined)[] = d.links.map((l, i) => {
    if (leader[i] !== i) return undefined;
    const rs = t.rankOf.get(l.from);
    const rt = t.rankOf.get(l.to);

    if (rs === undefined || rt === undefined) return undefined;

    const ps = t.posOf.get(l.from)!;
    const pt = t.posOf.get(l.to)!;

    if (rs < rt && gapAfter(rs) === rt) {
      want(rt, i, 1, 'src');

      return {...base, route: 'straight', srcGap: rt, dstGap: rt};
    }

    if (rs === rt) {
      const col = column(rs);

      if (Math.abs(col.indexOf(l.from) - col.indexOf(l.to)) === 1) {
        const key = pairKey(l.from, l.to);
        verticalPairs.set(
          key,
          (verticalPairs.get(key) ?? 0) + labelHeight(i) + LANE_GAP,
        );

        return {...base, route: 'vertical'};
      }

      want(gapAfter(rs), i, 0, 'src');

      return {
        ...base,
        route: 'side',
        srcGap: gapAfter(rs),
        dstGap: gapAfter(rs),
      };
    }

    if (rs > rt) {
      // Up into the gap above the source's band, or down into the one below it: towards the target's band first.
      const tries: {side: Side; g: number}[] = [
        {side: 'top', g: ps},
        {side: 'bottom', g: ps + 1},
      ];

      if (pt >= ps) tries.reverse();

      for (const {side, g} of tries) {
        if (side === 'top' ? !first(l.from) : !last(l.from)) continue;
        const dstSide = entry(l.to, g);
        if (!dstSide) continue;

        return {
          ...base,
          route: 'over',
          gap: g,
          lane: lane(g),
          srcSide: side,
          dstSide,
        };
      }
    }

    // Around, below the upper of the two bands.
    const g = Math.min(ps, pt) + 1;
    want(gapAfter(rs), i, 0, 'src');
    want(rt, i, 2, 'dst');

    return {
      ...base,
      route: 'around',
      srcGap: gapAfter(rs),
      dstGap: rt,
      gap: g,
      lane: lane(g),
    };
  });

  // Within a gap, runs that only leave a column (and side runs, which leave and come back) sit left, runs that only
  // arrive sit right and straight ones in between, so a path's stub never shares a row with another's.
  for (const [gap, list] of wants) {
    list.sort((x, y) => x.role - y.role || x.i - y.i);
    slots.set(gap, list.length);

    for (const [slot, w] of list.entries()) {
      const p = plans[w.i]!;

      if (w.end === 'src') {
        p.srcSlot = slot;
        if (p.route !== 'around') p.dstSlot = slot;
      } else p.dstSlot = slot;
    }
  }

  return {plans, leader, slots, lanes, verticalPairs};
}

/**
 * A small orthogonal router, following `planLinks`. Points are absolute. Turns sit at ports, in column gaps or on lanes
 * in the gaps between bands, so a path never runs through a box it doesn't start or end at. Every link of a bundle gets
 * its leader's points and `bundle`.
 */
function routeLinks(
  d: PrDiagram,
  plan: ReturnType<typeof planLinks>,
  nodes: DiagramLayout['nodes'],
  nodeById: Map<string, DiagramLayout['nodes'][number]>,
  rankOf: Map<string, number>,
  laneY: (gap: number, lane: number) => number,
  gutter: {left: number; right: number},
): DiagramLayout['links'] {
  const colLeft = new Map<number, number>();
  const colRight = new Map<number, number>();

  for (const n of nodes) {
    const k = rankOf.get(n.id) ?? 0;
    colLeft.set(k, Math.min(colLeft.get(k) ?? Infinity, n.x));
    colRight.set(k, Math.max(colRight.get(k) ?? -Infinity, n.x + n.w));
  }

  const ranks = [...colLeft.keys()].sort((x, y) => x - y);

  const slotX = (gap: number, slot: number) => {
    const next = gap === END_OF_ROWS ? undefined : gap;
    const prev = ranks.filter(r => next === undefined || r < next).pop();
    const left =
      prev !== undefined
        ? colRight.get(prev)!
        : (colLeft.get(next!) ?? 0) - gutter.left;

    const right = next !== undefined ? colLeft.get(next)! : left + gutter.right;

    return (
      left + ((right - left) * (slot + 1)) / ((plan.slots.get(gap) ?? 1) + 1)
    );
  };

  const ports = portsOf(d, plan, nodeById);
  const routed = new Map<number, Point[]>();

  for (const [i, p] of plan.plans.entries()) {
    const l = d.links[i]!;
    const a = nodeById.get(l.from);
    const b = nodeById.get(l.to);
    if (!a || !b || !p) continue;
    const src = ports.src.get(i)!;
    const dst = ports.dst.get(i)!;
    let points: Point[];

    switch (p.route) {
      case 'straight': {
        const x = slotX(p.srcGap, p.srcSlot);
        points =
          src.y === dst.y
            ? [src, dst]
            : [src, {x, y: src.y}, {x, y: dst.y}, dst];

        break;
      }

      case 'vertical':
        points = [src, dst];
        break;

      case 'side': {
        const x = slotX(p.srcGap, p.srcSlot);
        points = [src, {x, y: src.y}, {x, y: dst.y}, dst];
        break;
      }

      case 'over': {
        const y = laneY(p.gap, p.lane);
        points = [src, {x: src.x, y}, {x: dst.x, y}, dst];
        break;
      }

      case 'around': {
        const x1 = slotX(p.srcGap, p.srcSlot);
        const x2 = slotX(p.dstGap, p.dstSlot);
        const y = laneY(p.gap, p.lane);
        points = [
          src,
          {x: x1, y: src.y},
          {x: x1, y},
          {x: x2, y},
          {x: x2, y: dst.y},
          dst,
        ];

        break;
      }
    }

    routed.set(i, points);
  }

  return d.links.map((l, i) => {
    const lead = plan.leader[i]!;
    const points = routed.get(lead) ?? [];
    const route = plan.plans[lead]?.route;
    const shared = plan.leader.some((x, j) => x === lead && j !== lead);

    return {
      id: String(i),
      from: l.from,
      to: l.to,
      points,
      ...(route && {route}),
      ...(shared && {bundle: String(lead)}),
      labelAt: labelSpot(points),
    };
  });
}

/** Room between two links' ports on one side of a box. */
const PORT_GAP = 10;
/** Room kept between a port and the box's top or bottom edge. */
const PORT_EDGE = 8;
/** Room between ports along a box's top or bottom, and from its corners. */
const PORT_GAP_X = 16;

/**
 * Where each drawn path leaves its source and enters its target. Every path touching a side of a box gets a port of
 * its own, so paths never share a stub:
 *
 * - Left and right sides (`straight`, `side`, `around`): PORT_GAP apart around mid-height (closer when many, never
 *   nearer an edge than PORT_EDGE), ordered by the other end's height so they don't cross as they go.
 * - Top and bottom: a `vertical` path sits at the middle of what the two boxes share (paths both ways between one pair
 *   either side of it), the same x at both ends. An `over` path leaves from the left part of its source and enters the
 *   right part of its target, PORT_GAP_X apart, so it heads the way it goes.
 */
function portsOf(
  d: PrDiagram,
  plan: ReturnType<typeof planLinks>,
  nodeById: Map<string, DiagramLayout['nodes'][number]>,
): {src: Map<number, Point>; dst: Map<number, Point>} {
  const src = new Map<number, Point>();
  const dst = new Map<number, Point>();

  const mid = (id: string) => {
    const n = nodeById.get(id);

    return n ? n.y + n.h / 2 : 0;
  };

  const centreX = (id: string) => {
    const n = nodeById.get(id);

    return n ? n.x + n.w / 2 : 0;
  };

  // Left and right sides: who touches which, and the other end's height.
  const sides = new Map<
    string,
    {i: number; end: 'src' | 'dst'; other: string}[]
  >();

  const add = (
    key: string,
    e: {i: number; end: 'src' | 'dst'; other: string},
  ) => sides.set(key, [...(sides.get(key) ?? []), e]);

  // Top and bottom, for `over` paths.
  const caps = new Map<
    string,
    {i: number; end: 'src' | 'dst'; other: string}[]
  >();

  const cap = (
    key: string,
    e: {i: number; end: 'src' | 'dst'; other: string},
  ) => caps.set(key, [...(caps.get(key) ?? []), e]);

  const verticals = new Map<string, number[]>();

  for (const [i, p] of plan.plans.entries()) {
    if (!p) continue;
    const l = d.links[i]!;

    switch (p.route) {
      case 'straight':
      case 'around':
        add(`${l.from}\nright`, {i, end: 'src', other: l.to});
        add(`${l.to}\nleft`, {i, end: 'dst', other: l.from});
        break;
      case 'side':
        add(`${l.from}\nright`, {i, end: 'src', other: l.to});
        add(`${l.to}\nright`, {i, end: 'dst', other: l.from});
        break;
      case 'over':
        cap(`${l.from}\n${p.srcSide}`, {i, end: 'src', other: l.to});
        cap(`${l.to}\n${p.dstSide}`, {i, end: 'dst', other: l.from});
        break;

      case 'vertical': {
        const key = pairKey(l.from, l.to);
        verticals.set(key, [...(verticals.get(key) ?? []), i]);
        break;
      }
    }
  }

  for (const [key, list] of sides) {
    const [id, side] = key.split('\n') as [string, 'left' | 'right'];
    const n = nodeById.get(id);
    if (!n) continue;
    list.sort((x, y) => mid(x.other) - mid(y.other) || x.i - y.i);
    const room = n.h - 2 * PORT_EDGE;
    const gap =
      list.length > 1 ? Math.min(PORT_GAP, room / (list.length - 1)) : 0;

    const top = n.y + n.h / 2 - (gap * (list.length - 1)) / 2;
    const x = side === 'right' ? n.x + n.w : n.x;

    for (const [k, e] of list.entries())
      (e.end === 'src' ? src : dst).set(e.i, {x, y: top + gap * k});
  }

  // A straight path between level parts runs dead level: both ends move to one height inside both boxes, when no other
  // port on that side sits within half a port gap of it. Boxes of 52px and 56px otherwise leave a 2px jog.
  const portsOn = (key: string, but: number) =>
    (sides.get(key) ?? [])
      .filter(e => e.i !== but)
      .map(e => (e.end === 'src' ? src : dst).get(e.i)!.y);

  for (const [i, p] of plan.plans.entries()) {
    if (p?.route !== 'straight') continue;
    const l = d.links[i]!;
    const a = nodeById.get(l.from);
    const b = nodeById.get(l.to);
    const s0 = src.get(i);
    const t0 = dst.get(i);
    if (!a || !b || !s0 || !t0 || s0.y === t0.y) continue;
    const lo = Math.max(a.y, b.y) + PORT_EDGE;
    const hi = Math.min(a.y + a.h, b.y + b.h) - PORT_EDGE;
    const freeAt = (key: string, y: number) =>
      portsOn(key, i).every(o => Math.abs(o - y) >= PORT_GAP / 2);

    if (s0.y >= lo && s0.y <= hi && freeAt(`${l.to}\nleft`, s0.y))
      dst.set(i, {...t0, y: s0.y});
    else if (t0.y >= lo && t0.y <= hi && freeAt(`${l.from}\nright`, t0.y))
      src.set(i, {...s0, y: t0.y});
  }

  for (const list of verticals.values()) {
    const l0 = d.links[list[0]!]!;
    const a = nodeById.get(l0.from);
    const b = nodeById.get(l0.to);
    if (!a || !b) continue;
    const x0 = Math.max(a.x, b.x);
    const x1 = Math.min(a.x + a.w, b.x + b.w);
    const [upper, lower] = a.y < b.y ? [a, b] : [b, a];
    list.sort((x, y) => x - y);

    for (const [k, i] of list.entries()) {
      const x = (x0 + x1) / 2 + (k - (list.length - 1) / 2) * PORT_GAP_X;
      const l = d.links[i]!;
      const from = nodeById.get(l.from)!;
      const bottomOfUpper = {x, y: upper.y + upper.h};
      const topOfLower = {x, y: lower.y};
      src.set(i, from === upper ? bottomOfUpper : topOfLower);
      dst.set(i, from === upper ? topOfLower : bottomOfUpper);
    }
  }

  for (const [key, list] of caps) {
    const [id, side] = key.split('\n') as [string, Side];
    const n = nodeById.get(id);
    if (!n) continue;
    const y = side === 'top' ? n.y : n.y + n.h;
    // Leaving: from the left part, the farthest target outermost. Entering: into the right part, likewise.
    const leaving = list
      .filter(e => e.end === 'src')
      .sort((x, z) => centreX(x.other) - centreX(z.other) || x.i - z.i);

    const entering = list
      .filter(e => e.end === 'dst')
      .sort((x, z) => centreX(z.other) - centreX(x.other) || x.i - z.i);

    const half = n.w / 2 - PORT_GAP_X;
    const step = (count: number) =>
      count > 1 ? Math.min(PORT_GAP_X, half / (count - 1)) : 0;

    // Bottom ports sit half a step in from top ones, so paths into one gap from the parts above and below it, in the
    // same column, never run along the same x.
    const inset = PORT_GAP_X + (side === 'bottom' ? PORT_GAP_X / 2 : 0);

    for (const [k, e] of leaving.entries())
      src.set(e.i, {x: n.x + inset + step(leaving.length) * k, y});

    for (const [k, e] of entering.entries())
      dst.set(e.i, {x: n.x + n.w - inset - step(entering.length) * k, y});
  }

  return {src, dst};
}

/** Components that sit inside a boundary's box without belonging to it. Zero means the boxes are clean. */
export function boundaryIntrusions(
  d: PrDiagram,
  l: DiagramLayout,
): {boundary: string; component: string}[] {
  const out: {boundary: string; component: string}[] = [];

  const byId = new Map(d.components.map(c => [c.id, c]));

  for (const b of l.boundaries) {
    for (const n of l.nodes) {
      if (byId.get(n.id)?.boundary === b.id) continue;

      const overlaps =
        n.x < b.x + b.w &&
        n.x + n.w > b.x &&
        n.y < b.y + b.h &&
        n.y + n.h > b.y;

      if (overlaps) out.push({boundary: b.id, component: n.id});
    }
  }

  return out;
}

/** Midpoint of the longest horizontal segment, where a label reads best; of the longest segment when none is flat. */
function labelSpot(points: Point[]): Point | undefined {
  let best: Point | undefined;
  let bestScore = -1;

  for (let i = 1; i < points.length; i++) {
    const a = points[i - 1]!;
    const b = points[i]!;
    const len = Math.hypot(b.x - a.x, b.y - a.y);
    const flat = a.y === b.y && a.x !== b.x;
    // Any flat segment beats every upright one.
    const score = flat ? len + 1e9 : len;

    if (score > bestScore) {
      bestScore = score;
      best = {x: (a.x + b.x) / 2, y: (a.y + b.y) / 2};
    }
  }

  return best;
}
