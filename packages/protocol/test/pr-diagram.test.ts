import assert from 'node:assert/strict';
import {test} from 'node:test';

import {
  DIAGRAM_LIMITS,
  PrDiagramInput,
  isDiagramV2,
  lintDiagram,
  sanitizeDiagram,
} from '../src/host-api/pr-diagram.ts';
import {EMPTY_REVIEW, ReviewState} from '../src/host-api/review.ts';

test('old reviews without prDiagram still parse', () => {
  assert.ok(ReviewState.safeParse(EMPTY_REVIEW).success);
});

const comp = (
  id: string,
  role: 'ui' | 'service' | 'store',
  change: 'changed' | 'context',
  paths: string[],
) => ({
  id,
  label: id,
  role,
  change,
  sources: paths.map(path => ({path})),
});

test('a file-per-box report gets the components warning', () => {
  const files = ['a/List.vue', 'a/Filter.vue', 'a/Item.vue', 'a/store.ts'];

  const {diagram} = sanitizeDiagram(
    {
      components: files.map((p, i) => ({
        id: `c${i}`,
        label: p,
        role: 'ui' as const,
        change: 'changed' as const,
        sources: [{path: p}],
      })),
      links: [],
      flows: [],
    },
    files,
  );

  const warnings = lintDiagram(diagram, files);
  assert.ok(warnings.some(w => /look like files/.test(w)));
  assert.ok(warnings.some(w => /context/.test(w)));
});

test('components with evidence, context and labelled links lint clean', () => {
  const files = ['ui/List.vue', 'ui/Row.vue', 'svc/reviews.ts'];

  const {diagram, dropped} = sanitizeDiagram(
    {
      components: [
        comp('list', 'ui', 'changed', ['ui/List.vue', 'ui/Row.vue']),
        comp('svc', 'service', 'changed', ['svc/reviews.ts']),
        comp('db', 'store', 'context', []),
      ],
      links: [
        {from: 'list', to: 'svc', label: 'loadReviews()'},
        {from: 'svc', to: 'db', label: 'SELECT'},
      ],
      flows: [{name: 'Load', steps: [{from: 'list', to: 'svc', note: 'go'}]}],
    },
    files,
  );

  assert.deepEqual(dropped, []);
  assert.deepEqual(lintDiagram(diagram, files), []);
  assert.equal(diagram.flows.length, 1);
});

test('a changed component with no PR file is named', () => {
  const {diagram} = sanitizeDiagram(
    {
      components: [
        comp('x', 'service', 'changed', ['other.ts']),
        comp('y', 'store', 'context', []),
      ],
    },
    ['a.ts'],
  );

  assert.ok(lintDiagram(diagram, ['a.ts']).some(w => /"x"/.test(w)));
});

test('hostile sources and unlabeled links are dropped', () => {
  const {diagram, dropped} = sanitizeDiagram(
    {
      components: [
        {
          id: 'a',
          label: 'A',
          role: 'api',
          change: 'changed',
          sources: [
            {path: '../../etc/passwd'},
            {path: '/abs'},
            {path: 'ok.ts', line: 3},
          ],
        },
        {id: 'b', label: 'B', role: 'store', change: 'context', sources: []},
      ],
      links: [{from: 'a', to: 'b', label: '  '}],
      flows: [{name: 'F', steps: [{from: 'a', to: 'b', note: 'x'}]}],
    },
    ['ok.ts'],
  );

  assert.deepEqual(diagram.components[0]!.sources, [{path: 'ok.ts', line: 3}]);

  assert.equal(diagram.links.length, 0);
  assert.equal(diagram.flows.length, 0);
  assert.ok(dropped.length >= 4);
});

test('source paths are normalized or rejected', () => {
  const {diagram} = sanitizeDiagram(
    {
      components: [
        {
          id: 'a',
          label: 'A',
          role: 'api',
          change: 'context',
          sources: [
            {path: './src/a.ts'},
            {path: 'a\\b.ts'},
            {path: ''},
            {path: 'x/../y.ts'},
          ],
        },
      ],
    },
    [],
  );

  assert.deepEqual(diagram.components[0]!.sources, [{path: 'src/a.ts'}]);
});

test('a bad line range is mended, not refused: stored lines are positive and endLine not before line', () => {
  const base = {id: 'a', label: 'A', role: 'api', change: 'context'} as const;
  const sources = [
    {path: 'zero.ts', line: 0},
    {path: 'negative.ts', line: -3, endLine: 4},
    {path: 'backwards.ts', line: 5, endLine: 2},
    {path: 'end-zero.ts', line: 3, endLine: 0},
    {path: 'fine.ts', line: 2, endLine: 2},
  ];

  const parsed = PrDiagramInput.safeParse({
    components: [{...base, sources}],
  });

  assert.equal(parsed.success, true);
  // A fraction is still not a line.
  assert.equal(
    PrDiagramInput.safeParse({
      components: [{...base, sources: [{path: 'a.ts', line: 1.5}]}],
    }).success,
    false,
  );

  const {diagram, dropped} = sanitizeDiagram(parsed.data!, []);
  assert.deepEqual(diagram.components[0]?.sources, [
    {path: 'zero.ts'},
    {path: 'negative.ts'},
    {path: 'backwards.ts', line: 5},
    {path: 'end-zero.ts', line: 3},
    {path: 'fine.ts', line: 2, endLine: 2},
  ]);

  assert.equal(isDiagramV2(diagram), true);
  assert.equal(
    dropped.filter(r => /zero\.ts|negative\.ts/.test(r) && /line/.test(r))
      .length,
    3,
  );

  assert.ok(dropped.some(r => /backwards\.ts.*endLine/.test(r)));
});

test('a component may leave out sources', () => {
  const parsed = PrDiagramInput.safeParse({
    components: [{id: 'u', label: 'User', role: 'user', change: 'context'}],
  });

  assert.equal(parsed.success, true);
  assert.deepEqual(
    sanitizeDiagram(parsed.data!, []).diagram.components[0]?.sources,
    [],
  );
});

test('a blank label falls back to the id, as links and flows do', () => {
  const {diagram} = sanitizeDiagram(
    {
      boundaries: [{id: 'b', label: '   ', kind: 'app'}],
      components: [
        {
          id: 'a',
          label: '  ',
          role: 'ui',
          change: 'changed',
          sources: [],
          boundary: 'b',
        },
        {
          id: 'c',
          label: '  Padded  ',
          role: 'api',
          change: 'context',
          sources: [],
        },
      ],
    },
    [],
  );

  assert.equal(diagram.components[0]?.label, 'a');
  assert.equal(diagram.components[1]?.label, 'Padded');
  assert.equal(diagram.boundaries[0]?.label, 'b');
});

test('flow steps matching a dropped link are dropped, the flow stays if any step remains', () => {
  const {diagram} = sanitizeDiagram(
    {
      components: [
        comp('a', 'ui', 'changed', ['a.ts']),
        comp('b', 'service', 'context', []),
      ],
      links: [
        {from: 'a', to: 'b', label: 'call'},
        {from: 'b', to: 'a', label: ''},
      ],
      flows: [
        {
          name: 'F',
          steps: [
            {from: 'a', to: 'b', note: '1'},
            {from: 'b', to: 'a', note: '2'},
          ],
        },
      ],
    },
    ['a.ts'],
  );

  assert.equal(diagram.flows.length, 1);
  assert.equal(diagram.flows[0]!.steps.length, 1);
});

test('self-loops, unknown refs and duplicate links are dropped', () => {
  const {diagram} = sanitizeDiagram(
    {
      components: [
        comp('a', 'ui', 'context', []),
        comp('b', 'service', 'context', []),
      ],
      links: [
        {from: 'a', to: 'a', label: 'x'},
        {from: 'a', to: 'zz', label: 'x'},
        {from: 'a', to: 'b', label: 'x'},
        {from: 'a', to: 'b', label: 'x'},
        {from: 'a', to: 'b', label: 'y'},
      ],
    },
    [],
  );

  assert.equal(diagram.links.length, 2);
});

test('everything is capped', () => {
  const many = Array.from({length: 100}, (_, i) =>
    comp(`c${i}`, 'ui', 'context', []),
  );

  const {diagram, dropped} = sanitizeDiagram({components: many}, []);
  assert.equal(diagram.components.length, DIAGRAM_LIMITS.components);
  assert.ok(dropped.length <= 20);
  assert.equal(diagram.version, 2);
});

test('a v1 diagram is not v2', () => {
  assert.equal(
    isDiagramV2({kind: 'architecture', nodes: [], edges: []}),
    false,
  );

  const {diagram} = sanitizeDiagram({components: []}, []);
  assert.equal(isDiagramV2(diagram), true);
});

test('an old review with a v1 prDiagram still parses, with the diagram absent', () => {
  const v1 = {
    kind: 'architecture',
    groups: [],
    nodes: [{id: 'a', label: 'A', type: 'module', change: 'changed'}],
    edges: [],
  };

  const r = ReviewState.safeParse({
    ...EMPTY_REVIEW,
    prDiagram: {sha: 'abc', diagram: v1},
  });

  assert.equal(r.success, true);
  assert.equal(r.data?.prDiagram, undefined);
});

test('a review with a current prDiagram keeps it', () => {
  const {diagram} = sanitizeDiagram({components: []}, []);
  const r = ReviewState.safeParse({
    ...EMPTY_REVIEW,
    prDiagram: {sha: 'abc', diagram},
  });

  assert.equal(r.success, true);
  assert.deepEqual(r.data?.prDiagram, {sha: 'abc', diagram});
});

test('an async link keeps its flag; a sync one stores none', () => {
  const c = (id: string) => ({
    id,
    label: id,
    role: 'service' as const,
    change: 'changed' as const,
    sources: [],
  });

  const {diagram} = sanitizeDiagram(
    {
      components: [c('a'), c('b')],
      links: [
        {from: 'a', to: 'b', label: 'enqueue', async: true},
        {from: 'a', to: 'b', label: 'call', async: false},
      ],
    },
    [],
  );

  assert.equal(diagram.links[0]?.async, true);
  assert.equal('async' in diagram.links[1]!, false);
  assert.equal(isDiagramV2(diagram), true);
});

test('flow steps carry kind and label: call is implied, return needs a reverse link', () => {
  const base = {
    components: [
      comp('a', 'ui', 'changed', ['a.ts']),
      comp('b', 'service', 'context', []),
      comp('c', 'service', 'context', []),
    ],
    links: [
      {from: 'a', to: 'b', label: 'GET'},
      {from: 'b', to: 'c', label: 'enqueue', async: true},
    ],
  };

  const {diagram, dropped, adjusted} = sanitizeDiagram(
    {
      ...base,
      flows: [
        {
          name: 'F',
          steps: [
            {
              from: 'a',
              to: 'b',
              note: '1',
              kind: 'call',
              label: 'x'.repeat(60),
            },
            {
              from: 'b',
              to: 'a',
              note: '2',
              kind: 'return',
              label: '200 · gold',
            },
            {from: 'b', to: 'c', note: '3', kind: 'async'},
            {from: 'c', to: 'b', note: '4', kind: 'return'},
            {from: 'a', to: 'c', note: '5', kind: 'return'},
            {from: 'a', to: 'b', note: '6'},
          ],
        },
      ],
    },
    ['a.ts'],
  );

  const steps = diagram.flows[0]!.steps;

  assert.equal(steps.length, 4);
  assert.equal('kind' in steps[0]!, false);
  assert.equal(steps[0]!.label!.length, 40);
  // Clipped, and it says so: in the label and to the agent.
  assert.equal(steps[0]!.label, `${'x'.repeat(39)}…`);
  // Kept, so not dropped: adjusted.
  assert.equal(
    adjusted.filter(d => /step label clipped to 40 characters/.test(d)).length,
    1,
  );

  assert.equal(
    dropped.some(d => /clipped/.test(d)),
    false,
  );

  assert.equal(steps[1]!.kind, 'return');
  assert.equal(steps[1]!.label, '200 · gold');
  assert.equal(steps[2]!.kind, 'async');
  assert.equal('kind' in steps[3]!, false);
  assert.equal('label' in steps[3]!, false);
  assert.equal(dropped.filter(d => /return/.test(d)).length, 2);
  assert.equal(isDiagramV2(diagram), true);
});

test('a return step with no link back is dropped with a reason', () => {
  const {diagram, dropped} = sanitizeDiagram(
    {
      components: [
        comp('a', 'ui', 'changed', ['a.ts']),
        comp('b', 'service', 'context', []),
      ],
      links: [{from: 'a', to: 'b', label: 'GET'}],
      flows: [
        {
          name: 'F',
          steps: [
            {from: 'a', to: 'b', note: '1'},
            {from: 'b', to: 'a', note: '2', kind: 'return'},
            {from: 'a', to: 'b', note: '3', kind: 'return'},
          ],
        },
      ],
    },
    ['a.ts'],
  );

  assert.equal(diagram.flows[0]!.steps.length, 2);
  assert.ok(dropped.some(d => /return/.test(d)));
});

test('a return from an async link is dropped; an unknown kind is a call with a reason', () => {
  const input = {
    components: [
      comp('a', 'ui', 'changed', ['a.ts']),
      comp('b', 'service', 'context', []),
    ],
    links: [
      {from: 'a', to: 'b', label: 'enqueue', async: true},
      {from: 'b', to: 'a', label: 'reply'},
    ],
    flows: [
      {
        name: 'F',
        steps: [
          {from: 'a', to: 'b', note: '1', kind: 'response'},
          {from: 'b', to: 'a', note: '2', kind: 'return'},
        ],
      },
    ],
  };

  assert.equal(PrDiagramInput.safeParse(input).success, true);

  const {diagram, dropped, adjusted} = sanitizeDiagram(input, ['a.ts']);

  assert.equal(diagram.flows[0]!.steps.length, 1);
  assert.equal('kind' in diagram.flows[0]!.steps[0]!, false);
  assert.ok(
    adjusted.some(d => /kind "response" unknown, treated as call/.test(d)),
  );

  assert.ok(dropped.some(d => /answers an async link/.test(d)));
});

test('a step on an async link with no kind of its own is async, as the map draws it', () => {
  const {diagram} = sanitizeDiagram(
    {
      components: [
        comp('a', 'service', 'changed', ['a.ts']),
        comp('q', 'store', 'context', []),
      ],
      links: [{from: 'a', to: 'q', label: 'enqueue', async: true}],
      flows: [
        {
          name: 'F',
          steps: [
            {from: 'a', to: 'q', note: 'queues it'},
            {from: 'a', to: 'q', note: 'says call', kind: 'call'},
          ],
        },
      ],
    },
    ['a.ts'],
  );

  const steps = diagram.flows[0]!.steps;
  assert.equal(steps[0]!.kind, 'async');
  // An explicit kind stays as the agent gave it.
  assert.equal('kind' in steps[1]!, false);
});

test('a step with no kind reads as async when any link its way is async, even beside a sync one', () => {
  const {diagram} = sanitizeDiagram(
    {
      components: [
        comp('a', 'service', 'changed', ['a.ts']),
        comp('q', 'store', 'context', []),
      ],
      links: [
        {from: 'a', to: 'q', label: 'peek'},
        {from: 'a', to: 'q', label: 'enqueue', async: true},
      ],
      flows: [{name: 'F', steps: [{from: 'a', to: 'q', note: 'queues it'}]}],
    },
    ['a.ts'],
  );

  assert.equal(diagram.flows[0]!.steps[0]!.kind, 'async');
});
