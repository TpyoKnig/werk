import {existsSync} from 'node:fs';
import {join} from 'node:path';
import {pathToFileURL} from 'node:url';

import {SHOW_PAGE} from '@n8n-werk/protocol/host-api/canvas';
import {SHOW_CODE_GUIDE} from '@n8n-werk/protocol/host-api/code-guide';
import {previewKey} from '@n8n-werk/protocol/host-api/preview';
import {SHOW_VIEW} from '@n8n-werk/protocol/host-api/view-tool';

/** The display tools whose result the terminal draws from the call's input, as the app draws them in the chat. */
export const ARTIFACT_TOOLS: ReadonlySet<string> = new Set([
  SHOW_VIEW,
  SHOW_PAGE,
  SHOW_CODE_GUIDE,
]);

type Props = Record<string, unknown>;

interface Element {
  type?: string;
  props?: Props;
  children?: string[];
}

const str = (v: unknown): string => {
  if (typeof v === 'number') return String(v);

  return typeof v === 'string' ? v : '';
};

/** A view's inline marks as plain text: `^+1^` is superscript. */
const plain = (v: unknown) => str(v).replace(/\^([^^]+)\^/g, '$1');

const list = <T = Props>(v: unknown): T[] => (Array.isArray(v) ? v : []);

const join2 = (...parts: unknown[]) =>
  parts.map(plain).filter(Boolean).join(' ');

/** How each kind of band reads, as lines without their indent. */
const LEAVES: Record<string, (p: Props) => string[]> = {
  Group: p => [
    `${plain(p.label)}${p.count !== undefined ? ` (${str(p.count)})` : ''}`,
  ],
  Text: p => [`${p.label ? `${plain(p.label)}: ` : ''}${plain(p.text)}`],
  Headline: p => [
    join2(p.value, p.title, p.change && `(${plain(p.change)})`),
    ...(p.detail ? [plain(p.detail)] : []),
  ],
  Stats: p => [
    list(p.items)
      .map(i =>
        join2(
          `${plain(i.label)}:`,
          i.value,
          i.change && `(${plain(i.change)})`,
        ),
      )
      .join(' · '),
  ],
  Fields: p => list(p.items).map(i => `${plain(i.label)}: ${plain(i.value)}`),
  Route: p =>
    list(p.stops).flatMap(s => [
      join2(s.time, s.code, s.place),
      ...(s.leg ? [`  ↓ ${plain(s.leg)}`] : []),
    ]),
  Days: p =>
    list(p.items).map(
      d =>
        `${join2(d.label)}  ${str(d.low)}${str(p.unit)}–${str(d.high)}${str(p.unit)}${d.note ? `  ${plain(d.note)}` : ''}`,
    ),
  Events: p =>
    list(p.items).map(
      e =>
        `${plain(e.time)}  ${plain(e.title)}${e.detail ? ` - ${plain(e.detail)}` : ''}`,
    ),
  Schedule: p =>
    list(p.items).map(
      e =>
        `${plain(e.start)}${e.end ? `–${plain(e.end)}` : ''}  ${plain(e.title)}${e.detail ? ` - ${plain(e.detail)}` : ''}`,
    ),
  Steps: p => {
    const at = Number(p.at ?? 0);

    const mark = (i: number) => {
      if (i < at) return '✓';

      return i === at ? '●' : '○';
    };

    return [
      list<string>(p.steps)
        .map((s, i) => `${mark(i)} ${plain(s)}`)
        .join(' → '),
    ];
  },
  Compare: p => [
    `| | ${list<string>(p.columns).map(plain).join(' | ')} |`,
    ...list(p.rows).map(
      r =>
        `| ${plain(r.label)} | ${list(r.values)
          .map((v, i) => (i === r.best ? `*${plain(v)}*` : plain(v)))
          .join(' | ')} |`,
    ),
  ],
  Chart: p => {
    const labels = list<string>(p.labels);

    return [
      `${str(p.type)} chart: ${list(p.values)
        .map((v, i) => (labels[i] ? `${plain(labels[i])} ${str(v)}` : str(v)))
        .join(', ')}`,
    ];
  },
  Progress: p => [
    `${plain(p.label)}: ${str(p.value)}/${str(p.max ?? 100)}${p.detail ? ` (${plain(p.detail)})` : ''}`,
  ],
  Choice: p => {
    const picked = new Set(list<string>(p.picked));

    return list(p.options).map(
      o =>
        `${picked.has(str(o.value)) || picked.has(str(o.label)) ? '●' : '○'} ${plain(o.label)}${o.detail ? ` - ${plain(o.detail)}` : ''}`,
    );
  },
  Form: p =>
    list(p.fields).map(
      f =>
        `${plain(f.label)}: ${plain(f.value) || `(${plain(f.placeholder)})`}`,
    ),
};

/** One element of a view and its children, as indented lines; buttons are gathered for the footer. */
function elementLines(
  elements: Record<string, Element>,
  key: string,
  depth: number,
  buttons: string[],
  seen = new Set<string>(),
): string[] {
  const el = elements[key];
  if (!el || seen.has(key)) return [];
  seen.add(key);
  const p = el.props ?? {};
  const pad = '  '.repeat(depth);
  const children = (d = depth) =>
    (el.children ?? []).flatMap(c =>
      elementLines(elements, c, d, buttons, seen),
    );

  const leaf = LEAVES[el.type ?? ''];
  if (leaf) return leaf(p).map(line => pad + line);

  switch (el.type) {
    case 'Tabs': {
      const tabs = list(p.tabs);

      return (el.children ?? []).flatMap((c, i) => [
        `${pad}[${join2(tabs[i]?.label, tabs[i]?.value)}]${i === (p.selected ?? 0) ? ' *' : ''}`,
        ...elementLines(elements, c, depth + 1, buttons, seen),
      ]);
    }

    case 'Row': {
      const tag = p.tag as Props | undefined;
      const right = join2(p.value, p.valueSub && `(${plain(p.valueSub)})`);

      return [
        `${pad}• ${join2(p.title, p.qualifier, tag && `[${plain(tag.label)}]`)}${right ? ` - ${right}` : ''}`,
        ...(p.sub ? [`${pad}  ${plain(p.sub)}`] : []),
        ...children(depth + 1),
      ];
    }

    case 'Section':
      return [`${pad}${plain(p.label)}:`, ...children(depth + 1)];

    case 'Button':
      buttons.push(plain(p.label));

      return [];

    // Stack, Rows and anything new: their children.
    default:
      return children();
  }
}

/** A `show_view` card as text: its header, its bands and its footer's buttons and source. */
export function viewText(input: unknown): string {
  const view = (input ?? {}) as Props;
  const spec = (view.spec ?? {}) as {
    root?: string;
    elements?: Record<string, Element>;
  };

  const status = view.status as Props | undefined;
  const header = [
    plain(view.title),
    view.meta && `· ${plain(view.meta)}`,
    (status?.label || view.right) && `- ${plain(status?.label ?? view.right)}`,
  ]
    .filter(Boolean)
    .join(' ');

  const buttons: string[] = [];
  const body = spec.root
    ? elementLines(spec.elements ?? {}, spec.root, 1, buttons)
    : [];

  const footer = [
    buttons.map(b => `[${b}]`).join(' '),
    view.source && plain(view.source),
  ].filter(Boolean);

  return [
    `┌ ${header}`,
    ...body.map(l => `│${l}`),
    `└${footer.length ? ` ${footer.join('  ')}` : ''}`,
  ].join('\n');
}

/** A step's diagram in a word: what it holds, since the terminal can't draw it. */
function diagramLine(diagram: unknown): string[] {
  const d = (diagram ?? null) as Props | null;
  if (!d) return [];
  if (d.type === 'sequence')
    return [
      `│    Diagram: ${list(d.actors).length} actors, ${list(d.messages).length} messages`,
    ];

  return [
    `│    Diagram: ${list(d.nodes).length} boxes, ${list(d.edges).length} arrows`,
  ];
}

/** A `show_code_guide` walkthrough as text: its question and answer, then each reference with its comment. */
export function codeGuideText(input: unknown): string {
  const guide = (input ?? {}) as Props;

  return [
    `┌ Code guide: ${str(guide.title)}`,
    ...(guide.question ? [`│ ${str(guide.question)}`] : []),
    ...(guide.summary ? [`│ ${str(guide.summary)}`] : []),
    ...list(guide.references).flatMap((r, i) => [
      `│`,
      `│ ${i + 1}. ${str(r.title)}  ${str(r.path)}:${str(r.startLine)}-${str(r.endLine)}`,
      ...str(r.comment)
        .split('\n')
        .map(line => `│    ${line}`),
      ...diagramLine(r.diagram),
    ]),
    '└',
  ].join('\n');
}

/**
 * Where a `show_page` call's page was saved: the thread's previews folder in the data folder, as a file URL to open.
 * Undefined when it isn't on this machine (a cloud thread's).
 */
export function pageLocation(
  dataDir: string,
  threadId: string,
  callId: string,
  input: unknown,
): string | undefined {
  const pages = list((input as Props | undefined)?.pages);
  const file = str(pages[0]?.file) || 'index.html';
  const path = join(
    dataDir,
    'threads',
    threadId,
    'previews',
    previewKey(callId),
    file,
  );

  return existsSync(path) ? pathToFileURL(path).href : undefined;
}
