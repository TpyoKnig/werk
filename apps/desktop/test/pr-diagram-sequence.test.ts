import assert from 'node:assert/strict';
import test from 'node:test';

import type {PrDiagram} from '@n8n-werk/protocol/host-api/pr-diagram';

import {
  HEADER_H,
  HEADER_TEXT_W,
  headerBoxH,
  headerText,
  LANE_W,
  RETURN_H,
  ROW_H,
  sequenceModel,
} from '../src/renderer/src/features/pr-review/diagram/sequence';
import {
  firstFlowShown,
  flowLit,
  type FlowState,
  NO_FLOW,
  playFlow,
  restoredPlace,
  stepAt,
  tickFlow,
} from '../src/renderer/src/features/pr-review/diagram/steps';
import {
  insetsOf,
  settleView,
  viewOnResize,
  withInsets,
} from '../src/renderer/src/features/pr-review/diagram/view-math';
import compare from './fixtures/pr-diagram-compare.json';
import gold from './fixtures/pr-diagram-gold-cases.json';
import gym from './fixtures/pr-diagram-gym.json';

type Step = PrDiagram['flows'][number]['steps'][number];

const comp = (id: string): PrDiagram['components'][number] => ({
  id,
  label: id.toUpperCase(),
  role: 'service',
  change: 'changed',
  sources: [],
});

function diagram(
  ids: string[],
  links: PrDiagram['links'],
  steps: Step[],
): PrDiagram {
  return {
    version: 2,
    components: ids.map(comp),
    boundaries: [],
    links,
    flows: [{name: 'F', steps}],
  };
}

const xOf = (m: ReturnType<typeof sequenceModel>, id: string) =>
  m.lifelines.find(l => l.id === id)?.x ?? NaN;

test('lifelines follow first appearance, from before to, at least a lane apart', () => {
  const d = diagram(
    ['a', 'b', 'c', 'd'],
    [
      {from: 'c', to: 'a', label: 'ca'},
      {from: 'a', to: 'b', label: 'ab'},
      {from: 'b', to: 'd', label: 'bd'},
    ],
    [
      {from: 'c', to: 'a', note: '1'},
      {from: 'a', to: 'b', note: '2'},
      {from: 'b', to: 'd', note: '3'},
    ],
  );

  const m = sequenceModel(d, 0);

  assert.deepEqual(
    m.lifelines.map(l => l.id),
    ['c', 'a', 'b', 'd'],
  );

  for (let i = 1; i < m.lifelines.length; i++)
    assert.ok(m.lifelines[i]!.x - m.lifelines[i - 1]!.x >= LANE_W);

  assert.ok(m.lifelines[0]!.x > 0);
  assert.ok(m.width >= m.lifelines.at(-1)!.x + LANE_W / 2);
});

test('a row carries its kind, label and note; the label falls back to the link’s', () => {
  const d = diagram(
    ['ui', 'api'],
    [{from: 'ui', to: 'api', label: 'POST /runs'}],
    [
      {from: 'ui', to: 'api', note: 'posts'},
      {from: 'ui', to: 'api', note: 'again', label: 'POST /runs · retry'},
    ],
  );

  const m = sequenceModel(d, 0);

  assert.deepEqual(
    m.rows.map(r => [r.i, r.from, r.to, r.kind, r.label, r.note]),
    [
      [0, 'ui', 'api', 'call', 'POST /runs', 'posts'],
      [1, 'ui', 'api', 'call', 'POST /runs · retry', 'again'],
    ],
  );
});

test('a return row points back to the caller, coloured by the call it answers', () => {
  const d = diagram(
    ['ui', 'api'],
    [{from: 'ui', to: 'api', label: 'GET /cases', change: 'added'}],
    [
      {from: 'ui', to: 'api', note: 'asks'},
      {from: 'api', to: 'ui', note: 'answers', kind: 'return'},
      {from: 'api', to: 'ui', note: 'again', kind: 'return', label: '200'},
    ],
  );

  const m = sequenceModel(d, 0);
  const back = m.rows[1]!;

  assert.equal(back.kind, 'return');
  assert.equal(back.from, 'api');
  assert.equal(back.to, 'ui');
  assert.ok(xOf(m, back.to) < xOf(m, back.from), 'drawn right to left');
  // Its own label only: the request's isn't what comes back.
  assert.equal(back.label, '');
  assert.equal(back.change, 'added');
  assert.equal(m.rows[2]!.label, '200');
  // Still only the two lifelines.
  assert.equal(m.lifelines.length, 2);
});

test('an async step is kept as async', () => {
  const d = diagram(
    ['svc', 'queue'],
    [{from: 'svc', to: 'queue', label: 'enqueue', async: true}],
    [{from: 'svc', to: 'queue', note: 'queues it', kind: 'async'}],
  );

  const [row] = sequenceModel(d, 0).rows;

  assert.equal(row?.kind, 'async');
  assert.equal(row?.label, 'enqueue');
});

test('rows go down one row height at a time below the header', () => {
  const d = diagram(
    ['a', 'b'],
    [{from: 'a', to: 'b', label: 'ab'}],
    [
      {from: 'a', to: 'b', note: '1'},
      {from: 'a', to: 'b', note: '2'},
      {from: 'a', to: 'b', note: '3'},
    ],
  );

  const m = sequenceModel(d, 0);

  // Each call to b comes back before a calls again: an implied return row between.
  const pitch = ROW_H + RETURN_H;

  assert.deepEqual(
    m.rows.map(r => r.top),
    [HEADER_H, HEADER_H + pitch, HEADER_H + 2 * pitch],
  );

  for (const r of m.rows) {
    assert.equal(r.h, ROW_H);
    assert.ok(r.y > r.top && r.y < r.top + r.h);
  }

  assert.ok(m.height >= HEADER_H + 3 * ROW_H);
});

test('12 steps across 8 lifelines fit in 1440 px across', () => {
  const ids = ['a', 'b', 'c', 'd', 'e', 'f', 'g', 'h'];
  const links = ids
    .slice(1)
    .map((id, i) => ({from: ids[i]!, to: id, label: `${ids[i]}${id}`}));

  const steps: Step[] = Array.from({length: 12}, (_, i) => {
    const l = links[i % links.length]!;

    return {from: l.from, to: l.to, note: `step ${i}`};
  });

  const m = sequenceModel(diagram(ids, links, steps), 0);

  assert.equal(m.lifelines.length, 8);
  assert.equal(m.rows.length, 12);
  assert.ok(m.width <= 1440, `width ${m.width}`);
  const bottom = Math.max(...[...m.rows, ...m.returns].map(r => r.top + r.h));

  assert.equal(m.height, bottom + 24);
});

test('a row grows to fit its wrapped label and note, never shorter than a row', () => {
  const d = diagram(
    ['a', 'b'],
    [{from: 'a', to: 'b', label: 'ab'}],
    [
      {from: 'a', to: 'b', note: 'short'},
      {from: 'a', to: 'b', note: 'long'},
      {from: 'a', to: 'b', note: 'after'},
    ],
  );

  const m = sequenceModel(d, 0, row =>
    row.note === 'long' ? {above: 40, below: 80} : {above: 14, below: 14},
  );

  const [first, long, after] = m.rows;

  assert.equal(first!.h, ROW_H);
  assert.ok(long!.h >= 40 + 80);
  assert.ok(long!.y - long!.top >= 40);
  assert.ok(long!.top + long!.h - long!.y >= 80);
  // The implied return of the long call sits between.
  assert.equal(after!.top, long!.top + long!.h + RETURN_H);
});

test('no flow, a missing flow or an empty one has no rows', () => {
  const d = diagram(['a', 'b'], [{from: 'a', to: 'b', label: 'ab'}], []);

  for (const flow of [null, 0, 3]) {
    const m = sequenceModel(d, flow);
    assert.deepEqual(m.rows, []);
    assert.deepEqual(m.lifelines, []);
  }
});

test('the span a row covers runs between its two lifelines', () => {
  const d = diagram(
    ['a', 'b', 'c'],
    [
      {from: 'a', to: 'b', label: 'ab'},
      {from: 'c', to: 'a', label: 'ca'},
    ],
    [
      {from: 'a', to: 'b', note: '1'},
      {from: 'c', to: 'a', note: '2'},
    ],
  );

  const m = sequenceModel(d, 0);

  // a, b, then c: c→a spans two lanes.
  assert.equal(m.rows[1]!.x1 - m.rows[1]!.x0, 2 * LANE_W);
  assert.equal(m.rows[1]!.x0, xOf(m, 'a'));
});

test('the sequence shows the picked flow, else picks the first', () => {
  assert.deepEqual(firstFlowShown(NO_FLOW, 2), {
    flow: 0,
    step: -1,
    playing: false,
  });

  const picked: FlowState = {flow: 1, step: 2, playing: true};
  assert.equal(firstFlowShown(picked, 2), picked);
  assert.equal(firstFlowShown(NO_FLOW, 0), NO_FLOW);
});

test('Play starts at the first step, or again after the last, and plays on when there is more', () => {
  const s: FlowState = {flow: 0, step: -1, playing: false};

  assert.deepEqual(playFlow(s, 3), {flow: 0, step: 0, playing: true});
  assert.deepEqual(playFlow({...s, step: 2}, 3), {
    flow: 0,
    step: 0,
    playing: true,
  });

  assert.deepEqual(playFlow({...s, step: 0}, 3), {
    flow: 0,
    step: 1,
    playing: true,
  });

  assert.deepEqual(playFlow(s, 1), {flow: 0, step: 0, playing: false});
  assert.equal(playFlow(s, 0), s);
});

test('each tick of Play moves on a step and stops on the last', () => {
  const s: FlowState = {flow: 0, step: 0, playing: true};

  assert.deepEqual(tickFlow(s, 3), {flow: 0, step: 1, playing: true});
  assert.deepEqual(tickFlow({...s, step: 1}, 3), {
    flow: 0,
    step: 2,
    playing: false,
  });
});

test('a reveal asked for before the view opened is applied as it opens', () => {
  const size = {width: 1440, height: 1200};
  const box = {w: 1000, h: 600};
  const insets = insetsOf(24);
  // Row 10 of a long flow, far below where a sequence opens (anchored at the top).
  const row = {x: 900, y: 1000, w: 200, h: 56};

  const plain = viewOnResize(null, false, size, box, insets, {focusY: 0});
  const settled = settleView(
    null,
    false,
    size,
    box,
    insets,
    {focusY: 0},
    {target: row},
  );

  assert.equal(settled.revealed, true);
  assert.notDeepEqual(settled.view, plain);
  const top = row.y * settled.view.k + settled.view.y;
  const left = row.x * settled.view.k + settled.view.x;
  assert.ok(
    top >= 24 && top + row.h * settled.view.k <= box.h - 24,
    `top ${top}`,
  );

  assert.ok(
    left >= 24 && left + row.w * settled.view.k <= box.w - 24,
    `left ${left}`,
  );

  // Nothing pending: as it would open anyway.
  assert.deepEqual(
    settleView(null, false, size, box, insets, {focusY: 0}, null),
    {
      view: plain,
      revealed: false,
    },
  );

  // A target already in sight leaves the view alone.
  const inSight = settleView(
    null,
    false,
    size,
    box,
    insets,
    {focusY: 0},
    {
      target: {x: 0, y: 0, w: 10, h: 10},
    },
  );

  assert.deepEqual(inSight, {view: plain, revealed: false});
});

test('a pending reveal keeps clear of extra insets too, the larger side winning', () => {
  assert.deepEqual(withInsets(insetsOf(24), {right: 312, left: 10}), {
    top: 24,
    right: 312,
    bottom: 24,
    left: 24,
  });
});

/** About the app's 12px font: 7px a character. */
const roughly = (t: string) => t.length * 7;

test('header text wraps whole on every fixture, never cut, inside the box', () => {
  const stress =
    'A component with a deliberately long label that goes on and on';

  const comps = [
    ...gold.components,
    ...gym.components,
    {
      label: stress.slice(0, 60),
      sublabel: 'a sublabel that is about forty chars',
    },
  ] as {label: string; sublabel?: string}[];

  for (const c of comps) {
    const t = headerText(c, roughly, roughly);
    const all = [...t.label, ...t.sublabel].join(' ');

    assert.ok(!all.includes('…'), all);
    assert.equal(
      t.label.join(' ').replace(/\s+/g, ''),
      c.label.replace(/\s+/g, ''),
    );

    assert.equal(
      t.sublabel.join(' ').replace(/\s+/g, ''),
      (c.sublabel ?? '').replace(/\s+/g, ''),
    );

    for (const line of [...t.label, ...t.sublabel])
      assert.ok(roughly(line) <= HEADER_TEXT_W, `${line} is too wide`);
  }
});

test('the header band grows to the tallest header, and rows start below it', () => {
  const short = headerBoxH({label: ['A'], sublabel: []});
  const tall = headerBoxH({label: ['A', 'B', 'C'], sublabel: ['D', 'E']});

  assert.ok(tall > short);

  const d = diagram(
    ['a', 'b'],
    [{from: 'a', to: 'b', label: 'ab'}],
    [{from: 'a', to: 'b', note: '1'}],
  );

  assert.equal(sequenceModel(d, 0).rows[0]!.top, HEADER_H);
  assert.equal(sequenceModel(d, 0, undefined, 140).rows[0]!.top, 140);
  // Never shorter than the usual header.
  assert.equal(sequenceModel(d, 0, undefined, 10).rows[0]!.top, HEADER_H);
});

test('coming back to the same diagram restores its view, flow and step, stopped', () => {
  const place = {key: 'k1', mode: 'sequence' as const, flow: 1, step: 3};

  assert.deepEqual(restoredPlace(place, 'k1', 2), {
    mode: 'sequence',
    flowState: {flow: 1, step: 3, playing: false},
  });

  // Another diagram, or a flow that's gone: from the start, on the map.
  const fresh = {mode: 'map', flowState: NO_FLOW};
  assert.deepEqual(restoredPlace(place, 'k2', 2), fresh);
  assert.deepEqual(restoredPlace(place, 'k1', 1), fresh);
  assert.deepEqual(restoredPlace(undefined, 'k1', 2), fresh);
});

/** Every row in drawing order: a step's `i`, or `r` for an implied return. */
const drawn = (m: ReturnType<typeof sequenceModel>) =>
  [
    ...m.rows.map(r => ({top: r.top, at: `${r.i + 1} ${r.from}→${r.to}`})),
    ...m.returns.map(r => ({top: r.top, at: `r ${r.from}→${r.to}`})),
  ]
    .sort((a, b) => a.top - b.top)
    .map(r => r.at);

test('calls come back: implied returns as each caller moves on, and the rest at the end', () => {
  const d = compare as PrDiagram;
  const flow = d.flows.findIndex(
    f => f.name === 'Compare models from list page',
  );

  assert.deepEqual(drawn(sequenceModel(d, flow)), [
    '1 user→complist',
    '2 complist→modal',
    '3 modal→goldstore',
    'r goldstore→modal',
    '4 modal→planner',
    'r planner→modal',
    'r modal→complist',
    'r complist→user',
  ]);
});

test('implied returns are short rows of their own, and Play only walks the steps', () => {
  const d = compare as PrDiagram;
  const flow = d.flows.findIndex(
    f => f.name === 'Compare models from list page',
  );

  const m = sequenceModel(d, flow);

  assert.equal(m.rows.length, d.flows[flow]!.steps.length);
  m.rows.forEach((r, i) => assert.equal(r.i, i));

  for (const r of m.returns) {
    assert.equal(r.h, RETURN_H);
    assert.ok(RETURN_H < ROW_H);
    assert.ok(r.y > r.top && r.y < r.top + r.h);
  }
});

test('an explicit return closes its call, so none is implied for it', () => {
  const d = diagram(
    ['ui', 'api', 'db'],
    [
      {from: 'ui', to: 'api', label: 'GET'},
      {from: 'api', to: 'db', label: 'SELECT'},
    ],
    [
      {from: 'ui', to: 'api', note: '1'},
      {from: 'api', to: 'db', note: '2'},
      {from: 'db', to: 'api', note: '3', kind: 'return', label: 'rows'},
      {from: 'api', to: 'ui', note: '4', kind: 'return', label: '200'},
    ],
  );

  assert.deepEqual(drawn(sequenceModel(d, 0)), [
    '1 ui→api',
    '2 api→db',
    '3 db→api',
    '4 api→ui',
  ]);
});

test('an async step brings nothing back', () => {
  const d = diagram(
    ['svc', 'queue', 'db'],
    [
      {from: 'svc', to: 'queue', label: 'enqueue', async: true},
      {from: 'svc', to: 'db', label: 'insert'},
    ],
    [
      {from: 'svc', to: 'queue', note: '1', kind: 'async'},
      {from: 'svc', to: 'db', note: '2'},
    ],
  );

  assert.deepEqual(drawn(sequenceModel(d, 0)), [
    '1 svc→queue',
    '2 svc→db',
    'r db→svc',
  ]);
});

test('a return that skips levels unwinds the calls above it first', () => {
  const d = diagram(
    ['ui', 'api', 'svc', 'db'],
    [
      {from: 'ui', to: 'api', label: 'POST'},
      {from: 'api', to: 'svc', label: 'run'},
      {from: 'svc', to: 'db', label: 'insert'},
    ],
    [
      {from: 'ui', to: 'api', note: '1'},
      {from: 'api', to: 'svc', note: '2'},
      {from: 'svc', to: 'db', note: '3'},
      {from: 'api', to: 'ui', note: '4', kind: 'return', label: '201'},
    ],
  );

  assert.deepEqual(drawn(sequenceModel(d, 0)), [
    '1 ui→api',
    '2 api→svc',
    '3 svc→db',
    'r db→svc',
    'r svc→api',
    '4 api→ui',
  ]);
});

test('a part with no call open to it (woken by an async step) leaves the open calls open', () => {
  const d = diagram(
    ['ui', 'svc', 'worker', 'db'],
    [
      {from: 'ui', to: 'svc', label: 'POST'},
      {from: 'svc', to: 'worker', label: 'job', async: true},
      {from: 'worker', to: 'db', label: 'write'},
    ],
    [
      {from: 'ui', to: 'svc', note: '1'},
      {from: 'svc', to: 'worker', note: '2', kind: 'async'},
      {from: 'worker', to: 'db', note: '3'},
    ],
  );

  assert.deepEqual(drawn(sequenceModel(d, 0)), [
    '1 ui→svc',
    '2 svc→worker',
    '3 worker→db',
    'r db→worker',
    'r svc→ui',
  ]);
});

test('on the map, a return step lights the link it answers, not one the other way', () => {
  const d = diagram(
    ['ui', 'api'],
    [
      {from: 'ui', to: 'api', label: 'GET'},
      {from: 'api', to: 'ui', label: 'push event'},
    ],
    [
      {from: 'ui', to: 'api', note: 'asks'},
      {from: 'api', to: 'ui', note: 'answers', kind: 'return'},
    ],
  );

  // Links by index: 0 is ui→api (the call), 1 is api→ui (another link).
  assert.deepEqual([...stepAt(d, 0, 1)!.edges], ['0']);
  assert.deepEqual([...stepAt(d, 0, 1)!.nodes].sort(), ['api', 'ui']);
  assert.deepEqual([...flowLit(d, 0)!.edges], ['0']);
});

test('a return with no label of its own is unlabelled, not the request’s label', () => {
  const d = diagram(
    ['ui', 'api'],
    [{from: 'ui', to: 'api', label: 'GET /cases'}],
    [
      {from: 'ui', to: 'api', note: 'asks'},
      {from: 'api', to: 'ui', note: 'answers', kind: 'return'},
    ],
  );

  const back = sequenceModel(d, 0).rows[1]!;
  assert.equal(back.label, '');
  assert.equal(back.note, 'answers');
});

test('an older diagram’s step with no kind over an async link draws async, with no return', () => {
  // Saved before the sanitizer read such steps as async: the kind is missing.
  const d = diagram(
    ['svc', 'queue'],
    [
      {from: 'svc', to: 'queue', label: 'peek'},
      {from: 'svc', to: 'queue', label: 'enqueue', async: true},
    ],
    [{from: 'svc', to: 'queue', note: 'queues it'}],
  );

  const m = sequenceModel(d, 0);
  assert.equal(m.rows[0]!.kind, 'async');
  // The async link's, when a sync one runs the same way too.
  assert.equal(m.rows[0]!.label, 'enqueue');
  assert.deepEqual(m.returns, []);
});
