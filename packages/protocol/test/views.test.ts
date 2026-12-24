import assert from 'node:assert/strict';
import {test} from 'node:test';

import {
  ShowViewInput,
  checkView,
  viewComponentsPrompt,
} from '../src/host-api/views.ts';

const good = {
  root: 'root',
  elements: {
    root: {type: 'Stack', children: ['rows', 'go']},
    rows: {type: 'Rows', children: ['g', 'tk']},
    g: {type: 'Group', props: {label: 'Cheapest', count: 1}},
    tk: {
      type: 'Row',
      props: {
        title: '2:35 PM → 5:10 AM ^+1^',
        tile: {text: 'TK', color: 'red'},
        tag: {label: 'Cheapest', tone: 'good'},
        sub: 'Turkish Airlines · 12h 05m · 1 stop IST',
        value: '€548',
        valueSub: 'return',
      },
      children: ['route'],
    },
    route: {
      type: 'Route',
      props: {
        stops: [
          {time: '2:35 PM', code: 'BER', place: 'Berlin', leg: '3h'},
          {code: 'IST', place: 'Istanbul'},
        ],
      },
    },
    go: {
      type: 'Button',
      props: {label: 'Book TK', primary: true},
      on: {press: {action: 'reply', params: {text: 'Book TK'}}},
    },
  },
};

test('accepts a good spec and fills in props and children', () => {
  const r = checkView(good);
  assert.equal(r.ok, true, r.ok ? '' : r.problems.join('\n'));

  if (r.ok) {
    assert.deepEqual(r.spec.elements.route!.children, []);
    assert.deepEqual(r.spec.elements.rows!.props, {});
  }
});

test('reports bad props, missing children, unknown actions', () => {
  const r = checkView({
    root: 'root',
    elements: {
      root: {type: 'Stack', children: ['stats', 'ghost']},
      stats: {type: 'Stats', props: {items: []}},
      b: {type: 'Button', props: {label: 'x'}, on: {press: {action: 'nuke'}}},
    },
  });

  assert.equal(r.ok, false);

  if (!r.ok) {
    const all = r.problems.join('\n');
    assert.match(all, /stats\.props\.items/);
    assert.match(all, /no element "ghost"/);
    assert.match(all, /no action "nuke"/);
  }
});

test('wants one child per tab', () => {
  const r = checkView({
    root: 't',
    elements: {
      t: {
        type: 'Tabs',
        props: {tabs: [{label: 'Fri'}, {label: 'Sat'}]},
        children: ['a'],
      },
      a: {type: 'Text', props: {text: 'x'}},
    },
  });

  assert.equal(r.ok, false);
  if (!r.ok) assert.match(r.problems.join('\n'), /one child per tab/);
});

test('leaves take no children', () => {
  const r = checkView({
    root: 'a',
    elements: {
      a: {type: 'Text', props: {text: 'x'}, children: ['b']},
      b: {type: 'Text', props: {text: 'y'}},
    },
  });

  assert.equal(r.ok, false);
});

test('rejects unknown components', () => {
  const r = checkView({root: 'a', elements: {a: {type: 'Marquee', props: {}}}});
  assert.equal(r.ok, false);
});

test('falls back cleanly on unknown header and row mark icons while keeping known icons', () => {
  const unknown = ShowViewInput.safeParse({
    title: 'x',
    icon: 'not-an-icon',
    spec: {},
  });

  assert.equal(unknown.success, true);
  if (unknown.success) assert.equal(unknown.data.icon, undefined);

  const known = ShowViewInput.safeParse({
    title: 'x',
    icon: 'plane',
    spec: {},
  });

  assert.equal(known.success, true);
  if (known.success) assert.equal(known.data.icon, 'plane');

  // Any Lucide icon name works too.
  const lucide = ShowViewInput.safeParse({
    title: 'x',
    icon: 'git-branch',
    spec: {},
  });

  assert.equal(lucide.success, true);
  if (lucide.success) assert.equal(lucide.data.icon, 'git-branch');

  // In any case, like mod and workspace icons.
  const upper = ShowViewInput.safeParse({
    title: 'x',
    icon: ' Git-Branch ',
    spec: {},
  });

  assert.equal(upper.success, true);
  if (upper.success) assert.equal(upper.data.icon, 'git-branch');

  const markFallback = checkView({
    root: 'r',
    elements: {
      r: {type: 'Rows', children: ['row']},
      row: {
        type: 'Row',
        props: {title: 'Deploy', mark: {icon: 'not-an-icon', tone: 'good'}},
      },
    },
  });

  assert.equal(markFallback.ok, true);
});

test('prompt lists the components only', () => {
  const p = viewComponentsPrompt();
  assert.match(p, /Rows/);
  assert.match(p, /Choice/);
  assert.doesNotMatch(p, /\$bindState/);
  assert.ok(p.length < 12000, `prompt is ${p.length} chars`);
});
