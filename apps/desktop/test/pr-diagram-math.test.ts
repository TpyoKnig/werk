import assert from 'node:assert/strict';
import test from 'node:test';

import type {PrDiagram} from '@n8n-werk/protocol/host-api/pr-diagram';

import {
  ASYNC_DASH,
  bundlesOf,
  labelBox,
  wrapLabel,
  DIM,
  linkDash,
  MEDIUM,
  strengthOf,
  linkLabelShown,
  neighbourhood,
  shownHighlight,
} from '../src/renderer/src/features/pr-review/diagram/focus';
import type {DiagramLayout} from '../src/renderer/src/features/pr-review/diagram/layout';
import {
  flowLit,
  nextStep,
  NO_FLOW,
  pickFlow,
  prevStep,
  stepAt,
} from '../src/renderer/src/features/pr-review/diagram/steps';
import {
  ellipsize,
  fitView,
  mainBandY,
  openingView,
  unionBox,
  overlayInsets,
  panBy,
  revealBox,
  viewOnResize,
  zoomAt,
} from '../src/renderer/src/features/pr-review/diagram/view-math';

type Comp = PrDiagram['components'][number];

const comp = (id: string): Comp => ({
  id,
  label: id,
  role: 'service',
  change: 'changed',
  sources: [],
});

const link = (
  from: string,
  to: string,
  label = 'calls',
): PrDiagram['links'][number] => ({from, to, label});

/** a→b→c, d alone. */
const d3chain = (): PrDiagram => ({
  version: 2,
  boundaries: [],
  components: ['a', 'b', 'c', 'd'].map(comp),
  links: [link('a', 'b'), link('b', 'c')],
  flows: [],
});

/** a→b (twice, two labels), b→c, c→d; two flows. */
const withFlows = (): PrDiagram => ({
  version: 2,
  boundaries: [],
  components: ['a', 'b', 'c', 'd'].map(comp),
  links: [
    link('a', 'b', 'GET'),
    link('a', 'b', 'POST'),
    link('b', 'c'),
    link('c', 'd'),
  ],
  flows: [
    {
      name: 'Save',
      steps: [
        {from: 'a', to: 'b', note: 'first'},
        {from: 'b', to: 'c', note: 'second'},
      ],
    },
    {name: 'Load', steps: [{from: 'c', to: 'd', note: 'only'}]},
  ],
});

test('zoomAt keeps the point under the cursor', () => {
  const v = zoomAt({x: 0, y: 0, k: 1}, 2, {x: 100, y: 50});
  // The diagram point under the cursor after the zoom is the one that was under it before (at k = 1). The brief had
  // `n / 2` here, which holds only if the view doesn't move, i.e. zooming about the origin.
  assert.deepEqual(
    [100 - v.x, 50 - v.y].map(n => n / v.k),
    [100, 50].map(n => n / 1),
  );

  assert.equal(v.k, 2);
});

test('zoomAt keeps the point under the cursor from any view', () => {
  const v0 = {x: 30, y: -20, k: 0.8};
  const at = {x: 210, y: 140};
  const before = [(at.x - v0.x) / v0.k, (at.y - v0.y) / v0.k];
  const v = zoomAt(v0, 1.5, at);
  const after = [(at.x - v.x) / v.k, (at.y - v.y) / v.k];
  assert.ok(Math.abs(before[0]! - after[0]!) < 1e-9);
  assert.ok(Math.abs(before[1]! - after[1]!) < 1e-9);
});

test('zoomAt clamps the scale between 0.2 and 4', () => {
  assert.equal(zoomAt({x: 0, y: 0, k: 3}, 10, {x: 0, y: 0}).k, 4);
  assert.equal(zoomAt({x: 0, y: 0, k: 0.3}, 0.1, {x: 0, y: 0}).k, 0.2);
});

test('fitView fits and clamps', () => {
  const v = fitView({width: 4000, height: 100} as DiagramLayout, {
    w: 400,
    h: 300,
  });

  assert.ok(v.k >= 0.2 && v.k <= 2);
});

test('fitView centres the diagram in the box', () => {
  const v = fitView({width: 200, height: 100} as DiagramLayout, {
    w: 448,
    h: 248,
  });

  // (448 - 48) / 200 = 2, (248 - 48) / 100 = 2.
  assert.equal(v.k, 2);
  assert.equal(v.x, 24);
  assert.equal(v.y, 24);
});

test('fitView never zooms in past 2', () => {
  const v = fitView({width: 10, height: 10} as DiagramLayout, {
    w: 1000,
    h: 1000,
  });

  assert.equal(v.k, 2);
  assert.equal(v.x, (1000 - 20) / 2);
});

test('fitView keeps the diagram clear of per-side insets', () => {
  // A tall flow (363×466) in the e2e frame (~600×614): 50 px toolbar on top, 60 px legend and controls below.
  const layout = {width: 363, height: 466};
  const box = {w: 600, h: 614};
  const insets = {top: 58, right: 24, bottom: 68, left: 24};
  const v = fitView(layout, box, insets);

  // Height binds: (614 - 58 - 68) / 466.
  assert.equal(v.k, (614 - 58 - 68) / 466);
  assert.ok(Math.abs(v.y - 58) < 1e-9);
  // The bottom edge of the diagram sits exactly on the bottom inset.
  assert.ok(Math.abs(v.y + 466 * v.k - (614 - 68)) < 1e-9);
  // Centred across the width that's left.
  assert.ok(Math.abs(v.x - (24 + (600 - 48 - 363 * v.k) / 2)) < 1e-9);
});

test('fitView centres in the room left by uneven insets', () => {
  const v = fitView(
    {width: 100, height: 100},
    {w: 400, h: 400},
    {
      top: 100,
      right: 0,
      bottom: 0,
      left: 0,
    },
  );

  // Room 400×300: k = 2 (clamped from 3), the diagram 200×200 centred in it.
  assert.equal(v.k, 2);
  assert.equal(v.x, 100);
  assert.equal(v.y, 100 + 50);
});

test('a number for insets pads every side alike', () => {
  const layout = {width: 200, height: 100};
  const box = {w: 448, h: 248};

  assert.deepEqual(
    fitView(layout, box, 24),
    fitView(layout, box, {top: 24, right: 24, bottom: 24, left: 24}),
  );
});

test('overlayInsets clears each overlay by a gap, and never pads less than the default', () => {
  assert.deepEqual(overlayInsets({top: 46, bottom: 60}), {
    top: 54,
    right: 24,
    bottom: 68,
    left: 24,
  });

  // A shallow overlay is inside the padding already.
  assert.deepEqual(overlayInsets({top: 10}), {
    top: 24,
    right: 24,
    bottom: 24,
    left: 24,
  });
});

test('viewOnResize fits with the insets it is given', () => {
  const layout = {width: 400, height: 200};
  const box = {w: 848, h: 448};
  const insets = {top: 60, right: 24, bottom: 80, left: 24};

  assert.deepEqual(
    viewOnResize(null, false, layout, box, insets),
    fitView(layout, box, insets),
  );
});

test('revealBox counts a box under an overlay as out of sight', () => {
  const v = {x: 0, y: 0, k: 1};
  const box = {w: 400, h: 300};
  const insets = {top: 50, right: 0, bottom: 60, left: 0};

  // Fully in the frame, but under the bottom overlay.
  const moved = revealBox(v, {x: 10, y: 250, w: 100, h: 40}, box, insets);
  assert.notEqual(moved, v);
  // Centred in the room between the overlays: 50 + 190 / 2 = 145.
  assert.equal(moved.y, 145 - 270);
  assert.equal(revealBox(v, {x: 10, y: 60, w: 100, h: 40}, box, insets), v);
});

test('panBy moves the view', () => {
  assert.deepEqual(panBy({x: 1, y: 2, k: 3}, 10, -5), {x: 11, y: -3, k: 3});
});

test('neighbourhood is the node, its direct neighbours and their edges', () => {
  const n = neighbourhood(d3chain(), 'b'); // a→b→c, d alone
  assert.deepEqual([...n.nodes].sort(), ['a', 'b', 'c']);
  assert.equal(n.edges.size, 2);
});

test('neighbourhood of a lone node is itself', () => {
  const n = neighbourhood(d3chain(), 'd');
  assert.deepEqual([...n.nodes], ['d']);
  assert.equal(n.edges.size, 0);
});

test('steps walk in order and stop at the ends', () => {
  assert.equal(nextStep(2, 3), 2);
  assert.equal(prevStep(0, 3), 0);
  assert.equal(nextStep(0, 3), 1);
  assert.equal(prevStep(2, 3), 1);
  assert.equal(stepAt(withFlows(), 0, 0)?.note, 'first');
});

test('stepAt lights every link between the step ends, and both ends', () => {
  const s = stepAt(withFlows(), 0, 0);
  assert.deepEqual([...s!.edges].sort(), ['0', '1']);
  assert.deepEqual([...s!.nodes].sort(), ['a', 'b']);
});

test('stepAt reads the flow it is given', () => {
  assert.equal(stepAt(withFlows(), 0, 1)?.note, 'second');
  assert.deepEqual([...stepAt(withFlows(), 0, 1)!.edges], ['2']);
  assert.equal(stepAt(withFlows(), 1, 0)?.note, 'only');
  assert.deepEqual([...stepAt(withFlows(), 1, 0)!.edges], ['3']);
  assert.deepEqual([...stepAt(withFlows(), 1, 0)!.nodes].sort(), ['c', 'd']);
});

test('stepAt is null out of range, for a missing flow or without flows', () => {
  assert.equal(stepAt(withFlows(), 0, 2), null);
  assert.equal(stepAt(withFlows(), 0, -1), null);
  assert.equal(stepAt(withFlows(), 1, 1), null);
  assert.equal(stepAt(withFlows(), 2, 0), null);
  assert.equal(stepAt(withFlows(), null, 0), null);
  assert.equal(stepAt(d3chain(), 0, 0), null);
});

test('flowLit is every link and component on a flow', () => {
  const f = flowLit(withFlows(), 0);
  assert.deepEqual([...f!.edges].sort(), ['0', '1', '2']);
  assert.deepEqual([...f!.nodes].sort(), ['a', 'b', 'c']);
  assert.equal(flowLit(withFlows(), null), null);
  assert.equal(flowLit(withFlows(), 5), null);
});

test('no flow is picked at first; picking one starts before its first step, stopped', () => {
  assert.deepEqual(NO_FLOW, {flow: null, step: -1, playing: false});
  assert.deepEqual(pickFlow(NO_FLOW, 1), {flow: 1, step: -1, playing: false});
});

test('switching flows resets the step and stops playback', () => {
  const playing = {flow: 0, step: 1, playing: true};
  assert.deepEqual(pickFlow(playing, 1), {flow: 1, step: -1, playing: false});
});

test('picking the picked flow again clears it', () => {
  assert.deepEqual(pickFlow({flow: 0, step: 1, playing: true}, 0), NO_FLOW);
  assert.deepEqual(pickFlow({flow: 0, step: 1, playing: true}, null), NO_FLOW);
});

test('a resize fits the diagram until the user moves the view, then keeps it', () => {
  const layout = {width: 400, height: 200};
  const box = {w: 848, h: 448};
  const theirs = {x: 10, y: 20, k: 1.5};

  assert.deepEqual(
    viewOnResize(null, false, layout, box),
    fitView(layout, box),
  );

  assert.deepEqual(
    viewOnResize(theirs, false, layout, box),
    fitView(layout, box),
  );

  assert.equal(viewOnResize(theirs, true, layout, box), theirs);
  // Nothing to keep yet: the first size still fits.
  assert.deepEqual(viewOnResize(null, true, layout, box), fitView(layout, box));
});

test('revealBox keeps a box in view as it is and centres one out of view', () => {
  const v = {x: 0, y: 0, k: 1};
  const box = {w: 400, h: 300};

  assert.equal(revealBox(v, {x: 10, y: 10, w: 100, h: 40}, box), v);
  assert.deepEqual(revealBox(v, {x: 600, y: 500, w: 100, h: 40}, box), {
    x: 200 - 650,
    y: 150 - 520,
    k: 1,
  });

  // Partly out counts as out.
  const half = revealBox(v, {x: 350, y: 10, w: 100, h: 40}, box);
  assert.equal(half.x, 200 - 400);
});

test('an export shows the whole diagram: no dimming', () => {
  const lit = {nodes: new Set(['a']), edges: new Set(['0'])};
  const step = {nodes: new Set(['b']), edges: new Set(['1']), note: ''};

  assert.equal(shownHighlight({exporting: false, lit, step}), lit);
  assert.equal(shownHighlight({exporting: false, lit: null, step}), step);
  assert.equal(shownHighlight({exporting: true, lit, step}), null);
});

test('a link label shows when hovered or next to the hovered box, on the picked flow, or zoomed in', () => {
  const off = {hovered: false, flowActive: false, k: 0.5};
  assert.equal(linkLabelShown(off), false);
  assert.equal(linkLabelShown({...off, hovered: true}), true);
  assert.equal(linkLabelShown({...off, flowActive: true}), true);
  assert.equal(linkLabelShown({...off, k: 0.89}), false);
  assert.equal(linkLabelShown({...off, k: 0.9}), true);
  assert.equal(linkLabelShown({...off, k: 2}), true);
});

test('an export shows every link label', () => {
  assert.equal(
    linkLabelShown({
      hovered: false,
      flowActive: false,
      k: 0.2,
      exporting: true,
    }),
    true,
  );
});

test('ellipsize keeps text that fits and cuts the rest to fit with an ellipsis', () => {
  const m = (t: string) => t.length * 10;
  assert.equal(ellipsize('short', 50, m), 'short');
  assert.equal(ellipsize('a longer label', 60, m), 'a lon…');
  assert.ok(m(ellipsize('a longer label', 60, m)) <= 60);
  assert.equal(ellipsize('abc', 5, m), '…');
});

test('openingView is the fit when the fit is readable', () => {
  const layout = {width: 800, height: 400};
  const box = {w: 1010, h: 700};
  assert.deepEqual(openingView(layout, box, 24), fitView(layout, box, 24));
});

test('openingView of a wide diagram opens readable, at the left, fitting the height', () => {
  // Fit would be (1010 - 48) / 3000 = 0.32; fit-to-height (700 - 48) / 600 = 1.09, capped at 1.
  const v = openingView({width: 3000, height: 600}, {w: 1010, h: 700}, 24);
  assert.equal(v.k, 1);
  assert.equal(v.x, 24);
  // The whole height fits: centred.
  assert.equal(v.y, 24 + (652 - 600) / 2);
});

test('openingView of a big diagram opens at the floor, centred on the main band', () => {
  // Fit-to-height (652 / 2000 = 0.33) is under the floor: 0.6.
  const layout = {width: 3000, height: 2000};
  const box = {w: 1010, h: 700};
  const v = openingView(layout, box, 24, {focusY: 900});
  assert.equal(v.k, 0.6);
  assert.equal(v.x, 24);
  // focusY sits in the middle of the room: 24 + 652 / 2 = 350.
  assert.ok(Math.abs(v.y + 900 * 0.6 - 350) < 1e-9);

  // Near the top it stops at the diagram's top edge rather than showing empty space above it.
  assert.equal(openingView(layout, box, 24, {focusY: 50}).y, 24);
  // Near the bottom, at its bottom edge.
  const low = openingView(layout, box, 24, {focusY: 1990});
  assert.ok(Math.abs(low.y + 2000 * 0.6 - (700 - 24)) < 1e-9);
});

test('a resize opens readable until the user moves the view', () => {
  const layout = {width: 3000, height: 600};
  const box = {w: 1010, h: 700};
  assert.deepEqual(
    viewOnResize(null, false, layout, box, 24),
    openingView(layout, box, 24),
  );

  // After Fit, resizes keep fitting the whole diagram.
  assert.deepEqual(
    viewOnResize(null, false, layout, box, 24, {fit: true}),
    fitView(layout, box, 24),
  );
});

test('an async link is dashed, a waiting one solid', () => {
  assert.equal(linkDash({async: true}), ASYNC_DASH);
  assert.equal(linkDash({}), undefined);
});

test('while a step shows, the rest of its flow stays at medium strength', () => {
  const step = {nodes: new Set(['b']), edges: new Set(['1'])};
  const flow = new Set(['0', '1', '2']);
  assert.equal(strengthOf('1', step, flow), 1);
  assert.equal(strengthOf('0', step, flow), MEDIUM);
  assert.equal(strengthOf('3', step, flow), DIM);
  // No step or flow: hover dimming as before.
  assert.equal(strengthOf('3', step, null), DIM);
  assert.equal(strengthOf('3', null, null), 1);
});

test('mainBandY is the middle of the boundary with the most components', () => {
  const d = {
    ...d3chain(),
    boundaries: [
      {id: 'x', label: 'X', kind: 'process' as const},
      {id: 'y', label: 'Y', kind: 'process' as const},
    ],
    components: [
      {...comp('a'), boundary: 'x'},
      {...comp('b'), boundary: 'y'},
      {...comp('c'), boundary: 'y'},
      comp('d'),
    ],
  };

  const box = (id: string, y: number) => ({id, x: 0, y, w: 10, h: 20});
  const layout = {
    width: 100,
    height: 500,
    nodes: [box('a', 0), box('b', 200), box('c', 300), box('d', 400)],
    boundaries: [],
    links: [],
  };

  // b and c: centres 210 and 310.
  assert.equal(mainBandY(d, layout), 260);
  assert.equal(
    mainBandY({...d, components: []}, {...layout, nodes: []}),
    undefined,
  );
});

test('unionBox is the box around the given ids, or undefined for none', () => {
  const nodes = [
    {id: 'a', x: 10, y: 20, w: 30, h: 10},
    {id: 'b', x: 100, y: 5, w: 20, h: 40},
    {id: 'c', x: 500, y: 500, w: 1, h: 1},
  ];

  assert.deepEqual(unionBox(nodes, new Set(['a', 'b'])), {
    x: 10,
    y: 5,
    w: 110,
    h: 40,
  });

  assert.equal(unionBox(nodes, new Set(['zzz'])), undefined);
  assert.equal(unionBox(nodes, new Set()), undefined);
});

test('openingView centres a tall, narrow diagram across the width', () => {
  // Fit is height-bound (652 / 2000 = 0.33): opens at 0.6, 300 × 0.6 = 180 wide, which fits in 962.
  const v = openingView({width: 300, height: 2000}, {w: 1010, h: 700}, 24);
  assert.equal(v.k, 0.6);
  assert.equal(v.x, 24 + (962 - 180) / 2);
});

test('bundlesOf draws one path per bundle, with every member and its label, and a shared look', () => {
  const pts = [
    {x: 0, y: 0},
    {x: 10, y: 0},
  ];

  const layoutLinks = [
    {id: '0', from: 'a', to: 'b', points: pts, bundle: '0'},
    {id: '1', from: 'b', to: 'c', points: pts},
    {id: '2', from: 'a', to: 'b', points: pts, bundle: '0'},
  ];

  const links = [
    {from: 'a', to: 'b', label: 'GET /x', change: 'added' as const},
    {
      from: 'b',
      to: 'c',
      label: 'call',
      change: 'changed' as const,
      async: true,
    },
    {from: 'a', to: 'b', label: 'POST /y', change: 'added' as const},
  ];

  const paths = bundlesOf(layoutLinks, links);
  assert.deepEqual(
    paths.map(p => [p.id, p.members, p.labels, p.change, p.async]),
    [
      ['0', ['0', '2'], ['GET /x', 'POST /y'], 'added', false],
      ['1', ['1'], ['call'], 'changed', true],
    ],
  );
});

/** 10px a character, so widths are easy to follow. */
const ten = (t: string) => t.length * 10;

test('wrapLabel keeps a label that fits on one line', () => {
  assert.deepEqual(wrapLabel('call()', 100, ten), ['call()']);
});

test('wrapLabel breaks at spaces, slashes, dots, underscores, middots and before brackets, and never cuts', () => {
  assert.deepEqual(wrapLabel('SQL insert gold_case', 100, ten), [
    'SQL insert',
    'gold_case',
  ]);

  assert.deepEqual(wrapLabel('REST POST /rest/agents', 100, ten), [
    'REST POST',
    '/rest/',
    'agents',
  ]);

  assert.deepEqual(wrapLabel('markGold(runId)', 100, ten), [
    'markGold',
    '(runId)',
  ]);

  assert.deepEqual(wrapLabel('a.b.c.d.e.f', 40, ten), ['a.b.', 'c.d.', 'e.f']);

  for (const text of [
    'SQL insert gold_case',
    'restoreWorld(tenantId-uuid)',
    'HTTPS chat completion',
    'REST POST /rest/agents/…',
  ]) {
    const lines = wrapLabel(text, 60, ten);
    assert.ok(lines.length <= 3, `${text}: ${lines.length} lines`);
    assert.equal(lines.join('').replace(/\s/g, ''), text.replace(/\s/g, ''));
  }
});

test('wrapLabel widens past its room rather than take a fourth line', () => {
  const lines = wrapLabel('one two three four five six', 30, ten);
  assert.equal(lines.length, 3);
  assert.equal(lines.join(' '), 'one two three four five six');
});

test('labelBox sizes a label to its widest line and its line count', () => {
  assert.deepEqual(labelBox(['ab', 'abcd'], ten), {w: 40 + 10, h: 2 * 13 + 5});
  assert.deepEqual(labelBox(['x'], ten), {w: 20, h: 18});
});

test('wrapLabel breaks at spaces first, and inside a word only when the word alone is too wide', () => {
  assert.deepEqual(wrapLabel('SQL insert gold_case', 160, ten), [
    'SQL insert',
    'gold_case',
  ]);

  assert.deepEqual(wrapLabel('HTTPS chat completion', 110, ten), [
    'HTTPS chat',
    'completion',
  ]);
});
