import assert from 'node:assert/strict';
import {mkdirSync, mkdtempSync, writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {test} from 'node:test';
import {pathToFileURL} from 'node:url';

import type {CoreEvent} from '@n8n-werk/protocol';
import {previewKey} from '@n8n-werk/protocol/host-api/preview';

import {createRenderer} from '../src/render.ts';

const base = {sessionId: 's1', seq: 0, ts: 0} as const;

/** What the renderer prints for a display tool call that ran and ended ok. */
function rendered(
  tool: string,
  input: unknown,
  options: {dataDir?: string; summary?: string} = {},
): string {
  let out = '';
  const render = createRenderer(text => (out += text), options);

  render.event({
    ...base,
    type: 'tool.started',
    callId: 'c1',
    tool,
  } as CoreEvent);

  render.event({
    ...base,
    type: 'tool.started',
    callId: 'c1',
    tool,
    input,
  } as CoreEvent);

  render.event({
    ...base,
    type: 'tool.finished',
    callId: 'c1',
    ok: true,
    summary: options.summary ?? 'done',
  } as CoreEvent);

  return out;
}

test('show_view renders as a text card: header, bands, buttons and source', () => {
  const out = rendered('show_view', {
    title: 'Berlin → Chennai',
    meta: '1 adult',
    status: {label: 'Cheapest Sat', tone: 'good'},
    source: 'Google Flights',
    spec: {
      root: 'card',
      elements: {
        card: {
          type: 'Stack',
          children: ['rows', 'stats', 'steps', 'cmp', 'book'],
        },
        rows: {type: 'Rows', children: ['g', 'r1']},
        g: {type: 'Group', props: {label: 'Nonstop', count: 1}},
        r1: {
          type: 'Row',
          props: {
            title: '2:35 PM → 5:10 AM ^+1^',
            qualifier: 'TK',
            tag: {label: 'Cheapest'},
            sub: '1 stop · IST',
            value: '€548',
            valueSub: 'return',
          },
          children: ['sec'],
        },
        sec: {type: 'Section', props: {label: 'Fare'}, children: ['f']},
        f: {type: 'Fields', props: {items: [{label: 'Bag', value: '23 kg'}]}},
        stats: {
          type: 'Stats',
          props: {items: [{label: 'Flights', value: '41', change: '+3'}]},
        },
        steps: {
          type: 'Steps',
          props: {steps: ['Search', 'Pick', 'Book'], at: 1},
        },
        cmp: {
          type: 'Compare',
          props: {
            columns: ['TK', 'LH'],
            rows: [{label: 'Price', values: ['€548', '€612'], best: 0}],
          },
        },
        book: {
          type: 'Button',
          props: {label: 'Book', primary: true},
          on: {press: {action: 'reply', params: {text: 'Book it'}}},
        },
      },
    },
  });

  assert.equal(
    out,
    `  › show_view Berlin → Chennai
┌ Berlin → Chennai · 1 adult - Cheapest Sat
│  Nonstop (1)
│  • 2:35 PM → 5:10 AM +1 TK [Cheapest] - €548 (return)
│    1 stop · IST
│    Fare:
│      Bag: 23 kg
│  Flights: 41 (+3)
│  ✓ Search → ● Pick → ○ Book
│  | | TK | LH |
│  | Price | *€548* | €612 |
└ [Book]  Google Flights
`,
  );
});

test('show_code_guide renders its references with their comments', () => {
  const out = rendered('show_code_guide', {
    title: 'How sign-in works',
    summary: 'A token is kept per server.',
    references: [
      {
        path: 'src/auth.ts',
        startLine: 3,
        endLine: 9,
        title: 'Saving the token',
        comment: 'Written atomically.\nRead on start.',
      },
    ],
  });

  assert.match(
    out,
    /┌ Code guide: How sign-in works\n│ A token is kept per server\.\n│\n│ 1\. Saving the token {2}src\/auth\.ts:3-9\n│ {4}Written atomically\.\n│ {4}Read on start\.\n└\n$/,
  );
});

test('show_code_guide says what a step diagram holds', () => {
  const out = rendered('show_code_guide', {
    title: 'Flow',
    references: [
      {
        path: 'a.ts',
        startLine: 1,
        endLine: 1,
        title: 'Boxes',
        comment: 'Why.',
        diagram: {
          type: 'diagram',
          nodes: [{id: 'a'}, {id: 'b'}],
          edges: [{from: 'a', to: 'b'}],
        },
      },
      {
        path: 'a.ts',
        startLine: 1,
        endLine: 1,
        title: 'Calls',
        comment: 'Why.',
        diagram: {type: 'sequence', actors: ['UI', 'Host'], messages: []},
      },
    ],
  });

  assert.match(out, /│ {4}Why\.\n│ {4}Diagram: 2 boxes, 1 arrows\n/);
  assert.match(out, /│ {4}Diagram: 2 actors, 0 messages\n/);
});

test('show_page prints where the page was saved, as a file URL', () => {
  const dataDir = mkdtempSync(join(tmpdir(), 'loop-render-'));
  const dir = join(dataDir, 'threads', 's1', 'previews', previewKey('c1'));
  mkdirSync(dir, {recursive: true});
  writeFileSync(join(dir, 'b.html'), '<p>hi</p>');

  const out = rendered(
    'show_page',
    {title: 'Options', dir: 'pages/x', pages: [{file: 'b.html', label: 'B'}]},
    {dataDir, summary: 'Options'},
  );

  assert.ok(
    out.endsWith(
      `    ⧉ Page "Options": ${pathToFileURL(join(dir, 'b.html')).href}\n`,
    ),
    out,
  );

  // Not on this machine (a cloud thread's): named only.
  assert.ok(
    rendered(
      'show_page',
      {title: 'Elsewhere', html: '<p/>'},
      {dataDir, summary: 'Elsewhere'},
    ).endsWith('    ⧉ Page "Elsewhere"\n'),
  );
});
