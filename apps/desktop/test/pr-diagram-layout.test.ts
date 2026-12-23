import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import test from 'node:test';

import {
  ROLE_RANK,
  type PrDiagram,
} from '@n8n-werk/protocol/host-api/pr-diagram';

import {
  bundlesOf,
  labelBox,
  labelRequests,
  LINK_LABEL_MAX,
  placeLabels,
  wrapLabel,
} from '../src/renderer/src/features/pr-review/diagram/focus';
import {
  boundaryIntrusions,
  layoutDiagram,
  type DiagramLayout,
} from '../src/renderer/src/features/pr-review/diagram/layout';

type C = PrDiagram['components'][number];

const comp = (id: string, role: C['role'], boundary?: string): C => ({
  id,
  label: id,
  role,
  change: 'changed',
  sources: [],
  ...(boundary ? {boundary} : {}),
});

const link = (from: string, to: string): PrDiagram['links'][number] => ({
  from,
  to,
  label: 'calls',
});

const diagram = (p: Partial<PrDiagram>): PrDiagram => ({
  version: 2,
  components: [],
  boundaries: [],
  links: [],
  flows: [],
  ...p,
});

const at = (l: DiagramLayout, id: string) => {
  const n = l.nodes.find(x => x.id === id);
  assert.ok(n);

  return n;
};

test('columns follow role rank', async () => {
  const l = await layoutDiagram(
    diagram({
      components: [
        comp('s', 'store'),
        comp('u', 'ui'),
        comp('v', 'service'),
        comp('a', 'api'),
      ],
      links: [link('u', 'a'), link('a', 'v'), link('v', 's')],
    }),
  );

  assert.ok(at(l, 'u').x < at(l, 'a').x);
  assert.ok(at(l, 'a').x < at(l, 'v').x);
  assert.ok(at(l, 'v').x < at(l, 's').x);
});

test('rank holds even against link direction', async () => {
  const l = await layoutDiagram(
    diagram({
      components: [comp('s', 'store'), comp('u', 'ui')],
      links: [link('s', 'u')],
    }),
  );

  assert.ok(at(l, 'u').x < at(l, 's').x);
});

test('one component, no links', async () => {
  const l = await layoutDiagram(diagram({components: [comp('a', 'api')]}));
  assert.equal(l.nodes.length, 1);
  assert.equal(l.links.length, 0);
  assert.ok(at(l, 'a').w >= 140 && at(l, 'a').h >= 52);
  assert.ok(l.width > 0 && l.height > 0);
});

test('a boundary box contains its members, with label room', async () => {
  const l = await layoutDiagram(
    diagram({
      boundaries: [{id: 'b', label: 'B', kind: 'process'}],
      components: [
        comp('a', 'api', 'b'),
        comp('v', 'service', 'b'),
        comp('s', 'store'),
        comp('u', 'ui'),
      ],
      links: [link('u', 'a'), link('a', 'v'), link('v', 's')],
    }),
  );

  const b = l.boundaries.find(x => x.id === 'b');
  assert.ok(b);

  for (const id of ['a', 'v']) {
    const n = at(l, id);
    assert.ok(n.x >= b.x && n.x + n.w <= b.x + b.w);
    assert.ok(n.y >= b.y + 28 && n.y + n.h <= b.y + b.h);
  }

  assert.ok(b.x >= 0 && b.y >= 0 && b.x + b.w <= l.width);
});

test('link endpoints touch their boxes', async () => {
  const l = await layoutDiagram(
    diagram({
      components: [comp('u', 'ui'), comp('a', 'api'), comp('s', 'store')],
      links: [link('u', 'a'), link('a', 's')],
    }),
  );

  const near = (p: {x: number; y: number}, id: string) => {
    const n = at(l, id);
    const dx = Math.max(n.x - p.x, 0, p.x - (n.x + n.w));
    const dy = Math.max(n.y - p.y, 0, p.y - (n.y + n.h));

    return Math.hypot(dx, dy) <= 2;
  };

  assert.equal(l.links.length, 2);

  for (const k of l.links) {
    assert.ok(near(k.points[0]!, k.from));
    assert.ok(near(k.points[k.points.length - 1]!, k.to));
    assert.ok(k.labelAt);
  }

  assert.equal(l.links[0]!.id, '0');
});

function big(): PrDiagram {
  const roles: C['role'][] = [
    'user',
    'ui',
    'api',
    'service',
    'worker',
    'queue',
    'store',
    'external',
  ];

  const components = Array.from({length: 24}, (_, i) =>
    comp(`c${i}`, roles[i % 8]!, i % 3 === 0 ? `b${i % 2}` : undefined),
  );

  const links: PrDiagram['links'] = [];

  for (let i = 0; links.length < 48; i++) {
    const a = i % 24;
    const b = (i * 5 + 1 + Math.floor(i / 24)) % 24;
    if (a === b || links.some(e => e.from === `c${a}` && e.to === `c${b}`))
      continue;
    links.push(link(`c${a}`, `c${b}`));
  }

  return diagram({
    components,
    links,
    boundaries: [
      {id: 'b0', label: 'B0', kind: 'app'},
      {id: 'b1', label: 'B1', kind: 'service'},
    ],
  });
}

test('24 components and 48 links lay out under 2s, deterministically', async () => {
  const t = performance.now();
  const l = await layoutDiagram(big());
  const ms = performance.now() - t;
  console.log(`full-size layout: ${Math.round(ms)}ms`);
  assert.equal(l.nodes.length, 24);
  assert.equal(l.links.length, 48);
  assert.ok(ms < 2000);
  assert.deepEqual(l, await layoutDiagram(big()));
});

// ---- boundaries hold only their members ----

const bd = (id: string, kind: 'app' | 'process' = 'process') => ({
  id,
  label: id,
  kind,
});

const shape1b = (): PrDiagram =>
  diagram({
    boundaries: [bd('Browser', 'app'), bd('Main')],
    components: [
      comp('sessionsUI', 'ui', 'Browser'),
      comp('embedUI', 'ui'),
      comp('restApi', 'api', 'Main'),
      comp('publicApi', 'api'),
      comp('agentSvc', 'service', 'Main'),
      comp('postgres', 'store'),
      comp('redis', 'store', 'Main'),
    ],
    links: [
      link('sessionsUI', 'restApi'),
      link('embedUI', 'publicApi'),
      link('publicApi', 'agentSvc'),
      link('restApi', 'agentSvc'),
      link('agentSvc', 'postgres'),
      link('agentSvc', 'redis'),
    ],
  });

const shape2 = (): PrDiagram =>
  diagram({
    boundaries: [bd('TaskRunner')],
    components: [
      comp('webhookNode', 'api'),
      comp('execSvc', 'service'),
      comp('jobQueue', 'queue', 'TaskRunner'),
      comp('worker', 'worker', 'TaskRunner'),
      comp('postgres', 'store'),
    ],
    links: [
      link('webhookNode', 'execSvc'),
      link('execSvc', 'jobQueue'),
      link('jobQueue', 'worker'),
      link('worker', 'postgres'),
      link('execSvc', 'postgres'),
    ],
  });

function shape3(seed: number): PrDiagram {
  let r = seed;
  const rnd = () => (r = (r * 1103515245 + 12345) % 2147483648) / 2147483648;
  const comps: C[] = [];

  const add = (n: number, role: C['role'], b?: string) => {
    for (let i = 0; i < n; i++)
      comps.push(comp(`${role}${comps.length}`, role, b));
  };

  add(1, 'user');
  add(4, 'ui', 'Browser');
  add(1, 'ui');
  add(3, 'api', 'Main');
  add(4, 'service', 'Main');
  add(2, 'service');
  add(2, 'worker', 'Runner');
  add(1, 'queue', 'Runner');
  add(1, 'queue', 'Main');
  add(3, 'store');
  add(2, 'external');

  for (let i = comps.length - 1; i > 0; i--) {
    const j = Math.floor(rnd() * (i + 1));
    [comps[i], comps[j]] = [comps[j]!, comps[i]!];
  }

  const links: PrDiagram['links'] = [];

  for (let g = 0; links.length < 40 && g < 5000; g++) {
    const a = comps[Math.floor(rnd() * comps.length)]!;
    const b = comps[Math.floor(rnd() * comps.length)]!;

    if (a === b || links.some(x => x.from === a.id && x.to === b.id)) continue;

    links.push(link(a.id, b.id));
  }

  return diagram({
    boundaries: [bd('Browser', 'app'), bd('Main'), bd('Runner')],
    components: comps,
    links,
  });
}

const hit = (
  a: {x: number; y: number; w: number; h: number},
  b: {x: number; y: number; w: number; h: number},
) => a.x < b.x + b.w && a.x + a.w > b.x && a.y < b.y + b.h && a.y + a.h > b.y;

function checkClean(name: string, d: PrDiagram, l: DiagramLayout) {
  assert.deepEqual(boundaryIntrusions(d, l), [], `${name}: intrusions`);

  for (const [i, a] of l.boundaries.entries())
    for (const b of l.boundaries.slice(i + 1))
      assert.ok(!hit(a, b), `${name}: boundaries ${a.id} and ${b.id} overlap`);

  assert.equal(l.links.length, d.links.length, `${name}: links`);

  const byId = new Map(l.nodes.map(n => [n.id, n]));

  const dist = (p: {x: number; y: number}, id: string) => {
    const n = byId.get(id)!;

    return Math.hypot(
      Math.max(n.x - p.x, 0, p.x - (n.x + n.w)),
      Math.max(n.y - p.y, 0, p.y - (n.y + n.h)),
    );
  };

  for (const k of l.links) {
    assert.ok(k.points.length >= 2, `${name}: link ${k.id} has points`);
    assert.ok(dist(k.points[0]!, k.from) <= 2, `${name}: start ${k.id}`);
    assert.ok(dist(k.points.at(-1)!, k.to) <= 2, `${name}: end ${k.id}`);

    for (const p of k.points.slice(1, -1))
      for (const b of l.boundaries)
        assert.ok(
          !(p.x >= b.x && p.x <= b.x + b.w && p.y >= b.y && p.y <= b.y + 28),
          `${name}: link ${k.id} turns in the label strip of ${b.id}`,
        );
  }
}

test('boundaries hold only their members', async () => {
  const cases: [string, PrDiagram][] = [
    ['shape1b', shape1b()],
    ['shape2', shape2()],
  ];

  for (let s = 1; s <= 20; s++) cases.push([`shape3 seed${s}`, shape3(s)]);

  const counts: string[] = [];

  for (const [name, d] of cases) {
    const l = await layoutDiagram(d);
    counts.push(`${name}=${boundaryIntrusions(d, l).length}`);
    checkClean(name, d, l);
  }

  console.log(`intrusions: ${counts.join(' ')}`);
});

// ---- links avoid unrelated boxes; separate pieces keep their columns ----

interface Pt {
  x: number;
  y: number;
}
interface Rect {
  x: number;
  y: number;
  w: number;
  h: number;
}

const segments = (k: {points: Pt[]}) =>
  k.points.slice(1).map((q, i) => [k.points[i]!, q] as const);

const segHits = (p: Pt, q: Pt, r: Rect) =>
  Math.min(p.x, q.x) < r.x + r.w - 1 &&
  Math.max(p.x, q.x) > r.x + 1 &&
  Math.min(p.y, q.y) < r.y + r.h - 1 &&
  Math.max(p.y, q.y) > r.y + 1;

/** Collinear length two segments share. */
function sharedLength(a: readonly [Pt, Pt], b: readonly [Pt, Pt]) {
  const [p, q] = a;
  const [r, s] = b;

  if (p.y === q.y && r.y === s.y && Math.abs(p.y - r.y) < 1)
    return (
      Math.min(Math.max(p.x, q.x), Math.max(r.x, s.x)) -
      Math.max(Math.min(p.x, q.x), Math.min(r.x, s.x))
    );

  if (p.x === q.x && r.x === s.x && Math.abs(p.x - r.x) < 1)
    return (
      Math.min(Math.max(p.y, q.y), Math.max(r.y, s.y)) -
      Math.max(Math.min(p.y, q.y), Math.min(r.y, s.y))
    );

  return 0;
}

function checkRoutes(name: string, d: PrDiagram, l: DiagramLayout) {
  const boundaryOf = new Map(d.components.map(c => [c.id, c.boundary]));
  const order = new Map(d.boundaries.map((b, i) => [b.id, i]));

  // Bands stack top to bottom in boundary order, unbounded last. A link between two bands has to cross the bands
  // between them, so those labels may be crossed; any other unrelated label may not. A part outside every boundary may
  // be drawn in a boundary's rows (beside its callers): its band is the one whose rows it sits in.
  const nodeOf = new Map(l.nodes.map(n => [n.id, n]));

  const bandIndex = (id: string) => {
    const own = order.get(boundaryOf.get(id) ?? '');
    if (own !== undefined) return own;
    const n = nodeOf.get(id)!;
    const rows = l.boundaries.find(b => n.y >= b.y && n.y + n.h <= b.y + b.h);

    return (rows && order.get(rows.id)) ?? d.boundaries.length;
  };

  const between = (b: string, from: string, to: string) => {
    const i = order.get(b)!;

    return (
      i > Math.min(bandIndex(from), bandIndex(to)) &&
      i < Math.max(bandIndex(from), bandIndex(to))
    );
  };

  for (const k of l.links) {
    for (const [p, q] of segments(k)) {
      for (const n of l.nodes)
        if (n.id !== k.from && n.id !== k.to)
          assert.ok(
            !segHits(p, q, n),
            `${name}: link ${k.from}>${k.to} crosses ${n.id}`,
          );

      for (const b of l.boundaries)
        if (
          boundaryOf.get(k.from) !== b.id &&
          boundaryOf.get(k.to) !== b.id &&
          !between(b.id, k.from, k.to)
        )
          assert.ok(
            !segHits(p, q, {x: b.x, y: b.y, w: b.w, h: 28}),
            `${name}: link ${k.from}>${k.to} crosses the label of ${b.id}`,
          );
    }
  }

  for (const [i, a] of l.links.entries())
    for (const b of l.links.slice(i + 1)) {
      if ([a.from, a.to].some(x => x === b.from || x === b.to)) continue;

      for (const s of segments(a))
        for (const t of segments(b))
          assert.ok(
            sharedLength(s, t) <= 10,
            `${name}: links ${a.from}>${a.to} and ${b.from}>${b.to} overlap`,
          );
    }
}

test('links stay off unrelated boxes and each other', async () => {
  const cases: [string, PrDiagram][] = [
    ['shape1b', shape1b()],
    ['shape2', shape2()],
  ];

  for (let s = 1; s <= 20; s++) cases.push([`shape3 seed${s}`, shape3(s)]);

  for (const [name, d] of cases) checkRoutes(name, d, await layoutDiagram(d));
});

test('separate pieces keep their columns and do not overlap', async () => {
  const d = diagram({
    components: [
      comp('u', 'ui'),
      comp('a', 'api'),
      comp('s', 'service'),
      comp('db', 'store'),
    ],
    links: [link('u', 'a'), link('s', 'db')],
  });

  const l = await layoutDiagram(d);
  assert.ok(at(l, 'u').x < at(l, 'a').x);
  assert.ok(at(l, 'a').x < at(l, 's').x);
  assert.ok(at(l, 's').x < at(l, 'db').x);

  for (const [i, a] of l.nodes.entries())
    for (const b of l.nodes.slice(i + 1))
      assert.ok(!hit(a, b), `${a.id} overlaps ${b.id}`);

  const counts: string[] = [];

  for (let s = 1; s <= 20; s++) {
    const big = shape3(s);
    const m = await layoutDiagram(big);
    const rank = new Map(big.components.map(c => [c.id, ROLE_RANK[c.role]]));

    for (const [i, a] of m.nodes.entries())
      for (const b of m.nodes.slice(i + 1)) {
        assert.ok(!hit(a, b), `seed${s}: ${a.id} overlaps ${b.id}`);

        if (rank.get(a.id)! < rank.get(b.id)!)
          assert.ok(a.x + a.w <= b.x, `seed${s}: ${a.id} not left of ${b.id}`);
        else if (rank.get(a.id)! > rank.get(b.id)!)
          assert.ok(b.x + b.w <= a.x, `seed${s}: ${b.id} not left of ${a.id}`);
      }

    counts.push('ok');
  }

  assert.equal(counts.length, 20);
});

// ---- crowded gaps widen; labels sit on horizontal runs ----

/** The x of every vertical run, per link. */
const verticalRuns = (l: DiagramLayout) =>
  l.links.flatMap(k =>
    segments(k)
      .filter(([p, q]) => p.x === q.x && p.y !== q.y)
      .map(([p, q]) => ({
        id: k.id,
        x: p.x,
        y0: Math.min(p.y, q.y),
        y1: Math.max(p.y, q.y),
      })),
  );

/** Smallest horizontal distance between two different links' vertical runs that sit in the same column gap. */
function minRunSpacing(l: DiagramLayout): number {
  const runs = verticalRuns(l);
  let min = Infinity;

  for (const [i, a] of runs.entries())
    for (const b of runs.slice(i + 1)) {
      if (a.id === b.id || a.x === b.x) continue;
      const lo = Math.min(a.x, b.x);
      const hi = Math.max(a.x, b.x);
      // The same gap: no box lies between the two runs.
      const split = l.nodes.some(n => n.x >= lo && n.x + n.w <= hi);
      if (!split) min = Math.min(min, hi - lo);
    }

  return min;
}

test('vertical runs in one gap are at least 8px apart', async () => {
  const mins: number[] = [];

  for (let s = 1; s <= 20; s++) {
    const l = await layoutDiagram(shape3(s));
    const m = minRunSpacing(l);
    mins.push(Math.round(m * 10) / 10);
    assert.ok(m >= 8 - 1e-9, `seed${s}: runs ${m.toFixed(1)}px apart`);
  }

  console.log(
    `shape3 min run spacing: ${Math.min(...mins)} (${mins.join(' ')})`,
  );
});

test('a link label sits on its longest horizontal run', async () => {
  for (let s = 1; s <= 5; s++) {
    const l = await layoutDiagram(shape3(s));

    for (const k of l.links) {
      const flat = segments(k).filter(([p, q]) => p.y === q.y && p.x !== q.x);
      if (flat.length === 0) continue;
      const longest = Math.max(...flat.map(([p, q]) => Math.abs(q.x - p.x)));
      const on = flat.find(
        ([p, q]) =>
          Math.abs(q.x - p.x) === longest &&
          k.labelAt?.y === p.y &&
          k.labelAt.x === (p.x + q.x) / 2,
      );

      assert.ok(on, `seed${s}: link ${k.id} label off its longest flat run`);
    }
  }
});

// ---- small diagrams stay compact ----

const goldCases = (): PrDiagram =>
  JSON.parse(
    readFileSync(
      new URL('./fixtures/pr-diagram-gold-cases.json', import.meta.url),
      'utf8',
    ),
  ) as PrDiagram;

test('the 7-component gold-cases diagram fits a 1000px canvas at 0.75 or more', async () => {
  const d = goldCases();
  const l = await layoutDiagram(d);
  console.log(`gold-cases layout: ${l.width}×${l.height}`);

  // A 1000px canvas less the 24px fit insets either side leaves 952px; at k = 0.75 that's 1269px of diagram. (The gap
  // between the API and the services is wider than the least, so the label of the level api → gold link fits in it.)
  assert.ok(l.width <= 1269, `width ${l.width}`);
  assert.ok((1000 - 48) / l.width >= 0.75);
  // Roles that link to each other share one column: the two services sit at the same x.
  const x = (id: string) => l.nodes.find(n => n.id === id)?.x;
  assert.equal(x('gold'), x('planner'));
  checkClean('gold-cases', d, l);
  checkRoutes('gold-cases', d, l);
});

// ---- link labels: must-show ones always show, clear of boxes ----

/** About the app's 11px link-label font, plus the label's padding. */
const labelW = (t: string) => t.length * 6 + 10;

const rectHit = (a: Rect, b: Rect) =>
  a.x < b.x + b.w && a.x + a.w > b.x && a.y < b.y + b.h && a.y + a.h > b.y;

function placeFor(
  l: DiagramLayout,
  d: PrDiagram,
  ids: Set<string>,
  priority: number,
) {
  return placeLabels(
    l.links
      .filter(k => ids.has(k.id))
      .map(k => ({
        id: k.id,
        ...labelBox(labelLines(l, d, k), t => labelW(t) - 10),
        priority,
        points: k.points,
      })),
    l.nodes,
  );
}

test('gold-cases: hovering any part places every one of its labels, clear of every box', async () => {
  const d = goldCases();
  const l = await layoutDiagram(d);

  for (const c of d.components) {
    const ids = new Set(
      d.links.flatMap((k, i) =>
        k.from === c.id || k.to === c.id ? [String(i)] : [],
      ),
    );

    const placed = placeFor(l, d, ids, 2);
    assert.deepEqual(
      [...placed.keys()].sort(),
      [...ids].sort(),
      `hover ${c.id}`,
    );

    for (const [id, r] of placed) {
      for (const n of l.nodes)
        assert.ok(!rectHit(r, n), `hover ${c.id}: label ${id} covers ${n.id}`);
      for (const [other, q] of placed)
        if (other !== id)
          assert.ok(
            !rectHit(r, q),
            `hover ${c.id}: labels ${id} and ${other} overlap`,
          );
    }
  }
});

test('gold-cases: picking a flow places every one of its labels', async () => {
  const d = goldCases();
  const l = await layoutDiagram(d);

  for (const [f, flow] of d.flows.entries()) {
    const ids = new Set(
      d.links.flatMap((k, i) =>
        flow.steps.some(s => s.from === k.from && s.to === k.to)
          ? [String(i)]
          : [],
      ),
    );

    const placed = placeFor(l, d, ids, 1);
    assert.deepEqual([...placed.keys()].sort(), [...ids].sort(), `flow ${f}`);

    for (const [id, r] of placed)
      for (const n of l.nodes)
        assert.ok(!rectHit(r, n), `flow ${f}: label ${id} covers ${n.id}`);
  }
});

test('placeLabels: zoom-only labels with no free spot are dropped; must-show ones never are', () => {
  // One short horizontal link between two boxes, too short for its label.
  // Tall enough that no spot within reach of the line clears them.
  const boxes = [
    {x: 0, y: -100, w: 100, h: 240},
    {x: 120, y: -100, w: 100, h: 240},
  ];

  const points = [
    {x: 100, y: 20},
    {x: 120, y: 20},
  ];

  const req = (priority: number) => ({id: 'a', w: 80, h: 18, priority, points});

  assert.equal(placeLabels([req(0)], boxes).size, 0);
  const forced = placeLabels([req(2)], boxes);
  assert.equal(forced.size, 1);
  assert.equal(forced.get('a')?.covers, true);
});

// ---- parallel links get their own lanes ----

/** Longest stretch of line two links share. */
function maxShared(l: DiagramLayout): {len: number; pair: string} {
  let best = {len: 0, pair: ''};
  // Links of one bundle are one path; compare the paths drawn.
  const paths = l.links.filter(k => (k.bundle ?? k.id) === k.id);

  for (const [i, a] of paths.entries())
    for (const b of paths.slice(i + 1))
      for (const s of segments(a))
        for (const t of segments(b)) {
          const len = sharedLength(s, t);
          if (len > best.len) best = {len, pair: `${a.id}/${b.id}`};
        }

  return best;
}

function checkEnds(name: string, l: DiagramLayout) {
  const byId = new Map(l.nodes.map(n => [n.id, n]));

  const dist = (p: {x: number; y: number}, id: string) => {
    const n = byId.get(id)!;

    return Math.hypot(
      Math.max(n.x - p.x, 0, p.x - (n.x + n.w)),
      Math.max(n.y - p.y, 0, p.y - (n.y + n.h)),
    );
  };

  for (const k of l.links) {
    assert.ok(dist(k.points[0]!, k.from) <= 2, `${name}: start ${k.id}`);
    assert.ok(dist(k.points.at(-1)!, k.to) <= 2, `${name}: end ${k.id}`);
  }
}

test('parallel links never share a line', async () => {
  const three = diagram({
    components: [comp('a', 'ui'), comp('b', 'api'), comp('s', 'store')],
    links: [
      {from: 'a', to: 'b', label: 'GET /x'},
      {from: 'a', to: 'b', label: 'POST /y'},
      {from: 'b', to: 'a', label: 'push'},
      {from: 'a', to: 's', label: 'read'},
      {from: 'a', to: 's', label: 'write'},
      {from: 'a', to: 's', label: 'delete'},
    ],
  });

  const gold = goldCases();
  // The fixture with a second link beside one it has, and one back along it.
  gold.links.push(
    {from: 'api', to: 'gold', label: 'unmarkGold(runId)'},
    {from: 'gold', to: 'api', label: 'gold.changed'},
  );

  for (const [name, d] of [
    ['three', three],
    ['gold-cases', gold],
    ['gold-cases plain', goldCases()],
  ] as const) {
    const l = await layoutDiagram(d);
    const shared = maxShared(l);
    assert.ok(
      shared.len <= 4,
      `${name}: links ${shared.pair} share ${shared.len}px`,
    );

    checkEnds(name, l);
    checkClean(name, d, l);
  }
});

test('an empty diagram lays out to a small, finite size', async () => {
  const l = await layoutDiagram(diagram({}));
  assert.ok(Number.isFinite(l.width) && l.width >= 32, `width ${l.width}`);
  assert.ok(Number.isFinite(l.height) && l.height >= 32, `height ${l.height}`);
});

// ---- arrows take the short way, and links between the same two parts in the same direction are one path ----

const gym = (): PrDiagram =>
  JSON.parse(
    readFileSync(
      new URL('./fixtures/pr-diagram-gym.json', import.meta.url),
      'utf8',
    ),
  ) as PrDiagram;

type Drawn = DiagramLayout['links'][number];

/** The paths drawn: one per bundle. */
const drawn = (l: DiagramLayout): Drawn[] =>
  l.links.filter(k => (k.bundle ?? k.id) === k.id);

/** Crossings between two different drawn paths: a horizontal and a vertical segment meeting strictly inside both. */
function crossings(l: DiagramLayout): number {
  const paths = drawn(l);
  let n = 0;

  const cross = ([p, q]: readonly [Pt, Pt], [r, s]: readonly [Pt, Pt]) => {
    const pv = p.x === q.x;
    if (pv === (r.x === s.x)) return false;
    const [v, h] = pv
      ? [
          [p, q],
          [r, s],
        ]
      : [
          [r, s],
          [p, q],
        ];

    return (
      h[0]!.y > Math.min(v[0]!.y, v[1]!.y) + 0.5 &&
      h[0]!.y < Math.max(v[0]!.y, v[1]!.y) - 0.5 &&
      v[0]!.x > Math.min(h[0]!.x, h[1]!.x) + 0.5 &&
      v[0]!.x < Math.max(h[0]!.x, h[1]!.x) - 0.5
    );
  };

  for (const [i, a] of paths.entries())
    for (const b of paths.slice(i + 1))
      for (const s of segments(a))
        for (const t of segments(b)) if (cross(s, t)) n++;

  return n;
}

/** How far a label's box is from the nearest point of its path. */
function labelDistance(r: Rect, points: Pt[]): number {
  let best = Infinity;

  for (const [p, q] of segments({points})) {
    // Segment as a thin box; distance between two boxes.
    const sx = Math.min(p.x, q.x);
    const sy = Math.min(p.y, q.y);
    const sw = Math.abs(q.x - p.x);
    const sh = Math.abs(q.y - p.y);
    const dx = Math.max(sx - (r.x + r.w), 0, r.x - (sx + sw));
    const dy = Math.max(sy - (r.y + r.h), 0, r.y - (sy + sh));
    best = Math.min(best, Math.hypot(dx, dy));
  }

  return best;
}

test('gym: the two gym→mock links are one short path between the facing edges', async () => {
  const d = gym();
  const l = await layoutDiagram(d);
  const both = l.links.filter(k => k.from === 'gym' && k.to === 'mock');
  assert.equal(both.length, 2);
  assert.equal(both[0]!.bundle, both[1]!.bundle);
  assert.deepEqual(both[0]!.points, both[1]!.points);

  const path = both[0]!.points;
  assert.ok(path.length <= 4, `${path.length - 2} bends`);
  const g = at(l, 'gym');
  const m = at(l, 'mock');
  const [upper, lower] = g.y < m.y ? [g, m] : [m, g];
  const ys = [path[0]!.y, path.at(-1)!.y].sort((a, b) => a - b);
  assert.deepEqual(
    ys,
    [upper.y + upper.h, lower.y],
    'between the facing edges',
  );
});

test('gym: no around-lane, no crossings, short paths, labels by their lines', async () => {
  const d = gym();
  const l = await layoutDiagram(d);

  assert.deepEqual(
    l.links.filter(k => k.route === 'around').map(k => k.id),
    [],
  );

  assert.equal(crossings(l), 0);

  const byId = new Map(l.nodes.map(n => [n.id, n]));

  const centre = (id: string) => {
    const n = byId.get(id)!;

    return {x: n.x + n.w / 2, y: n.y + n.h / 2};
  };

  let length = 0;
  let straight = 0;

  for (const k of drawn(l)) {
    for (const [p, q] of segments(k))
      length += Math.abs(q.x - p.x) + Math.abs(q.y - p.y);
    const a = centre(k.from);
    const b = centre(k.to);
    straight += Math.hypot(a.x - b.x, a.y - b.y);
  }

  assert.ok(
    length <= 1.5 * straight,
    `${Math.round(length)} vs ${Math.round(straight)}`,
  );

  checkLabelsNear('gym', d, l);
});

/**
 * Every drawn path's label, as the view draws it (joined for a bundle, cut to `labelMax`), placed as if all must show:
 * each within 16px of its path, off every box and off every other path's line.
 */
function checkLabelsNear(name: string, d: PrDiagram, l: DiagramLayout) {
  const paths = drawn(l);
  const placed = placeLabels(
    paths.map(k => ({
      id: k.id,
      ...labelBox(labelLines(l, d, k), t => labelW(t) - 10),
      priority: 1,
      points: k.points,
    })),
    l.nodes,
    paths,
  );

  for (const k of paths) {
    const r = placed.get(k.id);
    assert.ok(r, `${name}: label ${k.id} placed`);
    const off = labelDistance(r, k.points);
    assert.ok(off <= 16, `${name}: label ${k.id} is ${off}px off`);

    for (const n of l.nodes)
      assert.ok(!rectHit(r, n), `${name}: label ${k.id} covers ${n.id}`);

    for (const other of paths) {
      if (other.id === k.id) continue;

      for (const [p, q] of segments(other)) {
        const seg = {
          x: Math.min(p.x, q.x),
          y: Math.min(p.y, q.y),
          w: Math.abs(q.x - p.x),
          h: Math.abs(q.y - p.y),
        };

        const hit =
          r.x < seg.x + seg.w + 0.5 &&
          r.x + r.w > seg.x - 0.5 &&
          r.y < seg.y + seg.h + 0.5 &&
          r.y + r.h > seg.y - 0.5;

        assert.ok(!hit, `${name}: label ${k.id} lies on path ${other.id}`);
      }
    }
  }
}

test('gold-cases: stores sit beside their callers, links barely cross, labels sit by their own lines', async () => {
  const d = goldCases();
  const l = await layoutDiagram(d);

  assert.ok(crossings(l) <= 2, `${crossings(l)} crossings`);
  assert.deepEqual(
    l.links.filter(k => k.route === 'around').map(k => k.id),
    [],
  );

  // Postgres and the LLM are drawn level with the services that call them.
  const y = (id: string) => at(l, id).y;
  assert.ok(
    Math.abs(y('pg') - y('gold')) < 60,
    'Postgres beside Gold case service',
  );

  checkLabelsNear('gold-cases', d, l);
});

test('link crossings on shape 3 stay at or under where they were (7105 over seeds 1 to 20)', async () => {
  let total = 0;
  for (let s = 1; s <= 20; s++)
    total += crossings(await layoutDiagram(shape3(s)));
  console.log(`shape3 crossings: ${total}`);
  assert.ok(total <= 7105, `${total}`);
});

test('a diagram ELK chokes on still lays out (seed 11)', async () => {
  let seed = 11;
  const rnd = () =>
    (seed = (seed * 1103515245 + 12345) % 2147483648) / 2147483648;

  const roles: C['role'][] = [
    'user',
    'ui',
    'api',
    'service',
    'worker',
    'store',
    'queue',
    'external',
  ];

  const boundaries = Array.from({length: 6}, (_, i) => bd(`b${i}`));
  const components = Array.from({length: 24}, (_, i) => {
    const role = roles[Math.floor(rnd() * 8)]!;
    const b = rnd() < 0.7 ? `b${Math.floor(rnd() * 6)}` : undefined;

    return {...comp(`c${i}`, role, b), label: `Comp ${i}`};
  });

  const links: PrDiagram['links'] = [];

  while (links.length < 48) {
    const a = Math.floor(rnd() * 24);
    const b = Math.floor(rnd() * 24);
    if (a === b) continue;
    links.push({from: `c${a}`, to: `c${b}`, label: `L${links.length}`});
  }

  const d = diagram({components, boundaries, links});
  const l = await layoutDiagram(d);
  assert.equal(l.nodes.length, 24);
  assert.equal(l.links.length, 48);
  assert.deepEqual(boundaryIntrusions(d, l), []);
});

/** A path's label as the view draws it: every member's label wrapped to the path's room, one under the other. */
function labelLines(
  l: DiagramLayout,
  d: PrDiagram,
  k: DiagramLayout['links'][number],
) {
  const room = Math.min(LINK_LABEL_MAX, k.labelMax ?? Infinity);

  return l.links
    .filter(x => (x.bundle ?? x.id) === (k.bundle ?? k.id))
    .flatMap(x =>
      wrapLabel(d.links[Number(x.id)]!.label, room, t => labelW(t) - 10),
    );
}

test('labels are never cut: every member wraps whole into at most 3 lines, and every must-show label is placed', async () => {
  const shapes: [string, PrDiagram][] = [
    ['gym', gym()],
    ['gold-cases', goldCases()],
    ['shape1b', shape1b()],
    ['shape2', shape2()],
    ...Array.from(
      {length: 5},
      (_, i) => [`shape3 seed${i + 1}`, shape3(i + 1)] as [string, PrDiagram],
    ),
  ];

  for (const [name, d] of shapes) {
    const l = await layoutDiagram(d);

    for (const k of drawn(l)) {
      const room = Math.min(LINK_LABEL_MAX, k.labelMax ?? Infinity);

      for (const x of l.links.filter(y => (y.bundle ?? y.id) === k.id)) {
        const text = d.links[Number(x.id)]!.label;
        const lines = wrapLabel(text, room, t => labelW(t) - 10);
        assert.ok(
          lines.length <= 3,
          `${name}: ${text} takes ${lines.length} lines`,
        );

        assert.equal(
          lines.join('').replace(/\s/g, ''),
          text.replace(/\s/g, ''),
          `${name}: ${text} cut`,
        );
      }
    }

    // Hover, flow and export all place every label they show.
    const placed = placeLabels(
      drawn(l).map(k => ({
        id: k.id,
        ...labelBox(labelLines(l, d, k), t => labelW(t) - 10),
        priority: 1,
        points: k.points,
      })),
      l.nodes,
      drawn(l),
    );

    assert.equal(placed.size, drawn(l).length, `${name}: a label was dropped`);
  }
});

test('gold-cases: level links run dead level, with no small jog', async () => {
  const l = await layoutDiagram(goldCases());

  for (const k of drawn(l))
    for (const [p, q] of segments(k))
      if (p.x === q.x && p.y !== q.y)
        assert.ok(
          Math.abs(q.y - p.y) >= 6,
          `link ${k.id} jogs ${Math.abs(q.y - p.y)}px`,
        );
});

test('links of a different change or async-ness are not bundled', async () => {
  const d = diagram({
    components: [comp('a', 'ui'), comp('b', 'api')],
    links: [
      {from: 'a', to: 'b', label: 'one', change: 'added'},
      {from: 'a', to: 'b', label: 'two', change: 'added'},
      {from: 'a', to: 'b', label: 'three', change: 'removed'},
      {from: 'a', to: 'b', label: 'four', change: 'added', async: true},
    ],
  });

  const l = await layoutDiagram(d);
  assert.equal(l.links[0]!.bundle, '0');
  assert.equal(l.links[1]!.bundle, '0');
  assert.equal(l.links[2]!.bundle, undefined);
  assert.equal(l.links[3]!.bundle, undefined);
  assert.ok(maxShared(l).len <= 4);
});

test('hovering a label through the label itself leaves every label where it was', async () => {
  const cases: [string, PrDiagram][] = [
    ['gold-cases', goldCases()],
    ...Array.from(
      {length: 5},
      (_, i) => [`shape3 seed${i + 1}`, shape3(i + 1)] as [string, PrDiagram],
    ),
  ];

  for (const [name, d] of cases) {
    const l = await layoutDiagram(d);
    const paths = bundlesOf(l.links, d.links);
    const text = (t: string) => labelW(t) - 10;
    // Zoomed in, so every label shows: the state a label is hovered from.
    const base = {
      exporting: false,
      k: 1,
      hoveredEdge: null,
      lit: null,
      flow: null,
    };

    const place = (hoveredLabel: string | null) =>
      placeLabels(
        labelRequests(paths, {...base, hoveredLabel}, text),
        l.nodes,
        paths,
      );

    const still = place(null);

    for (const [id] of still)
      assert.deepEqual(
        place(id),
        still,
        `${name}: hovering label ${id} moved labels`,
      );
  }
});
