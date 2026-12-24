import {defineCatalog} from '@json-render/core';
import {schema} from '@json-render/react/schema';
import {z} from 'zod';

import {displayText} from '../schema.ts';
import {isLucideIconName} from './icons.ts';

export {SHOW_VIEW} from './view-tool.ts';

/**
 * Short names a view may use for an icon (the card's header, a row's mark, a tile, a day's weather), besides any Lucide
 * icon's kebab-case name.
 */
export const VIEW_ICONS = [
  'plane',
  'hotel',
  'bed',
  'food',
  'cloud',
  'cloud-sun',
  'sun',
  'rain',
  'snow',
  'package',
  'bag',
  'calendar',
  'mail',
  'message',
  'pr',
  'issue',
  'ticket',
  'user',
  'users',
  'chart',
  'pin',
  'car',
  'train',
  'card',
  'file',
  'bell',
  'scale',
  'plug',
  'lock',
  'grid',
  'check',
  'bot',
  'circle',
  'circle-dashed',
  'circle-half',
  'clock',
  'star',
  'alert',
  'link',
  'home',
  'globe',
  'code',
  'list',
] as const;

const VIEW_ICON_NAMES = new Set<string>(VIEW_ICONS);
const icon = z
  .string()
  .trim()
  .toLowerCase()
  .refine(name => VIEW_ICON_NAMES.has(name) || isLucideIconName(name), {
    message: 'Not an icon name.',
  })
  .describe(
    `An icon: any Lucide icon's kebab-case name (lucide.dev/icons, e.g. "git-branch", "chart-line") or one of: ${VIEW_ICONS.join(', ')}.`,
  );

const optionalIcon = icon.optional().catch(undefined);
const markIcon = icon.catch('grid');
const tone = z.enum(['good', 'warn', 'bad']);
const color = z.enum([
  'red',
  'orange',
  'green',
  'teal',
  'blue',
  'purple',
  'pink',
  'grey',
]);

const INLINE =
  '" · " draws a quiet dot, " → " a quiet arrow, ^x^ is superscript (e.g. "^+1^" for next day), `code` is allowed.';

/** What a view can hold: the vocabulary the agent writes in, and the guardrail its specs are checked against. */
export const viewCatalog = defineCatalog(schema, {
  components: {
    Stack: {
      props: z.object({
        direction: z.enum(['vertical', 'horizontal']).optional(),
      }),
      slots: ['default'],
      description:
        "Groups children. As the root, each child becomes one band of the card, split by hairlines, and trailing Buttons become the footer's actions. Inside an opened Row it stacks Sections.",
    },
    Tabs: {
      props: z.object({
        tabs: z
          .array(z.object({label: z.string(), value: z.string().optional()}))
          .min(2)
          .max(6)
          .describe(
            'e.g. [{label: "Fri 27", value: "€612"}, {label: "Sat 28", value: "€548"}].',
          ),
        selected: z
          .number()
          .int()
          .min(0)
          .optional()
          .describe('Which tab starts picked; default 0.'),
      }),
      slots: ['default'],
      description:
        'Chips that switch what the card shows: dates, ranges, views. One child per tab. As the root, the chips sit under the header and each child (a Stack of bands, or one band) fills the card.',
    },
    Rows: {
      props: z.object({}),
      slots: ['default'],
      description:
        'A list of Row (and Group) children: flights, places, hotels, issues, line items, people. The workhorse; prefer it for anything that is a list of things.',
    },
    Group: {
      props: z.object({label: z.string(), count: z.number().int().optional()}),
      description:
        'A caption row inside Rows heading the rows after it, e.g. {label: "In Review", count: 2}.',
    },
    Row: {
      props: z.object({
        title: z
          .string()
          .describe(
            `e.g. "Cocolo Ramen", or times "2:35 PM → 5:10 AM ^+1^". ${INLINE}`,
          ),
        qualifier: z
          .string()
          .optional()
          .describe('Grey words after the title, e.g. "Tonkotsu" or "× 4".'),
        tag: z
          .object({label: z.string(), tone: tone.optional()})
          .optional()
          .describe(
            'A small chip after the title, e.g. {label: "Cheapest", tone: "good"}.',
          ),
        sub: z
          .string()
          .optional()
          .describe(
            `The grey second line, e.g. "★ 4.6 · €€ · Gipsstraße". Keep it short; put multi-sentence notes in children. ${INLINE}`,
          ),
        mark: z
          .object({icon: markIcon, tone: tone.optional()})
          .optional()
          .describe(
            "A small round icon on the left, for status: an issue's state, a task done or waiting.",
          ),
        tile: z
          .object({
            text: z
              .string()
              .max(3)
              .optional()
              .describe('1-3 letters, e.g. an airline code "TK".'),
            icon: optionalIcon,
            color: color.optional(),
          })
          .optional()
          .describe(
            'A coloured square on the left for things with an identity: an airline, a place, a service.',
          ),
        value: z
          .string()
          .optional()
          .describe('Right side, e.g. a price or distance.'),
        valueSub: z
          .string()
          .optional()
          .describe(
            'Small line under value, e.g. "return" or "Open till 11 PM".',
          ),
        valueTone: tone
          .optional()
          .describe('Colours valueSub, e.g. good for "Open now".'),
        quiet: z
          .boolean()
          .optional()
          .describe('Draws the row in grey, e.g. lunch or a focus block.'),
        open: z
          .boolean()
          .optional()
          .describe('Starts opened, when it has children.'),
        button: z
          .string()
          .optional()
          .describe(
            'Label of a small button on the right, e.g. "Book"; bind on.press. Without it, on.press makes the whole row clickable.',
          ),
      }),
      slots: ['default'],
      description:
        'One item in Rows. Children are its details, hidden behind a chevron until opened: Sections holding Route, Fields or Text.',
    },
    Section: {
      props: z.object({label: z.string()}),
      slots: ['default'],
      description:
        'A labelled block inside an opened Row, e.g. "Route", "Fare", "Why this one".',
    },
    Text: {
      props: z.object({
        text: z.string(),
        tone: z.enum(['body', 'muted', 'strong']).optional(),
        label: z
          .string()
          .optional()
          .describe('A caption above, e.g. "Verdict".'),
      }),
      description: `A sentence or short paragraph. ${INLINE}`,
    },
    Headline: {
      props: z.object({
        value: z.string().describe('The big number, e.g. "4°" or "$184.20".'),
        title: z.string().optional().describe('Beside it, e.g. "Cloudy".'),
        change: z.string().optional().describe('e.g. "+$6.85 (3.9%)".'),
        good: z
          .boolean()
          .optional()
          .describe('Whether the change is good news; colours it.'),
        detail: z
          .string()
          .optional()
          .describe(
            `Small grey line, e.g. "H 6° · L 2° · rain at 4 PM". ${INLINE}`,
          ),
      }),
      description:
        'One big number with what it means: a temperature, a price, a balance.',
    },
    Stats: {
      props: z.object({
        items: z
          .array(
            z.object({
              label: z.string(),
              value: z.string(),
              change: z.string().optional().describe('e.g. "+3" or "−2h".'),
              good: z
                .boolean()
                .optional()
                .describe('Whether the change is good news; colours it.'),
            }),
          )
          .min(1)
          .max(4),
      }),
      description: 'Up to four numbers side by side, each with its change.',
    },
    Fields: {
      props: z.object({
        items: z
          .array(
            z.object({
              label: z.string(),
              value: z.string(),
              strong: z.boolean().optional(),
            }),
          )
          .min(1),
        split: z
          .boolean()
          .optional()
          .describe('Values on the right edge, e.g. a total.'),
      }),
      description: `Label and value lines: terms, totals, details of one thing. ${INLINE}`,
    },
    Route: {
      props: z.object({
        stops: z
          .array(
            z.object({
              time: z.string().optional(),
              code: z.string().optional().describe('e.g. "BER"'),
              place: z.string(),
              leg: z
                .string()
                .optional()
                .describe('The leg after this stop, e.g. "3h 05m · TK 1724".'),
            }),
          )
          .min(2),
      }),
      description:
        'Stops joined by legs: a flight with layovers, a train, a trip.',
    },
    Days: {
      props: z.object({
        items: z
          .array(
            z.object({
              label: z.string().describe('e.g. "Today", "Mon"'),
              icon: optionalIcon,
              note: z.string().optional().describe('e.g. "Rain, 80%"'),
              low: z.number(),
              high: z.number(),
            }),
          )
          .min(1)
          .max(10),
        unit: z.string().optional().describe('After each number, e.g. "°".'),
      }),
      description:
        'One row per day (or item) with a low to high bar on a shared scale: a forecast, price ranges.',
    },
    Events: {
      props: z.object({
        items: z
          .array(
            z.object({
              time: z.string(),
              title: z.string(),
              detail: z
                .string()
                .optional()
                .describe('Right side, e.g. a place.'),
            }),
          )
          .min(1),
      }),
      description:
        'Things that happened, newest first: tracking events, activity, a log. The first reads strongest.',
    },
    Schedule: {
      props: z.object({
        items: z
          .array(
            z.object({
              start: z.string(),
              end: z.string().optional(),
              title: z.string(),
              detail: z.string().optional(),
              quiet: z
                .boolean()
                .optional()
                .describe('Lunch, focus time, holds: drawn quieter.'),
            }),
          )
          .min(1),
      }),
      description:
        "A day's meetings and blocks, with a time column and a bar per event.",
    },
    Steps: {
      props: z.object({
        steps: z.array(z.string()).min(2).max(6),
        at: z.number().int().min(0).describe('Index of the current step.'),
      }),
      description:
        'Where something is along fixed steps: Ordered, Shipped, Out for delivery, Delivered.',
    },
    Compare: {
      props: z.object({
        columns: z
          .array(z.string())
          .min(1)
          .max(4)
          .describe('What is compared, e.g. ["Air 13", "Pro 14"].'),
        rows: z
          .array(
            z.object({
              label: z.string(),
              values: z.array(z.string()),
              best: z
                .number()
                .int()
                .min(0)
                .optional()
                .describe('Index of the better value, drawn in ink.'),
            }),
          )
          .min(1),
      }),
      description:
        'A small table: one row per attribute, one column per option. Follow it with a Text labelled "Verdict".',
    },
    Chart: {
      props: z.object({
        type: z.enum(['line', 'bar']),
        values: z.array(z.number()).min(2),
        labels: z
          .array(z.string())
          .optional()
          .describe('Under bars; leave out for a sparkline.'),
        good: z
          .boolean()
          .optional()
          .describe(
            'Colours a line green (true) or red (false); grey if left out.',
          ),
      }),
      description: 'A small sparkline (line) or bar chart of one series.',
    },
    Progress: {
      props: z.object({
        label: z.string(),
        value: z.number(),
        max: z.number().optional().describe('Default 100.'),
        detail: z
          .string()
          .optional()
          .describe('Right side, e.g. "€410 of €600".'),
      }),
      description: 'How far along or how full something is.',
    },
    Choice: {
      props: z.object({
        name: z
          .string()
          .describe("Where the picks go: a reply's text can use {name}."),
        multiple: z
          .boolean()
          .optional()
          .describe('Checkboxes; otherwise pick one.'),
        options: z
          .array(
            z.object({
              label: z.string(),
              detail: z.string().optional(),
              value: z.string().optional(),
            }),
          )
          .min(2),
        picked: z
          .array(z.string())
          .optional()
          .describe('Values (or labels) picked to start with.'),
      }),
      description:
        'A question as rows to pick from. Pair it with a Button whose reply text uses {name}, e.g. "Nudge {who}".',
    },
    Form: {
      props: z.object({
        fields: z
          .array(
            z.object({
              name: z.string(),
              label: z.string(),
              value: z.string().optional(),
              placeholder: z.string().optional(),
              multiline: z.boolean().optional().describe('A message body.'),
              half: z
                .boolean()
                .optional()
                .describe('Half width, in grid layout.'),
            }),
          )
          .min(1),
        layout: z
          .enum(['draft', 'grid'])
          .optional()
          .describe(
            'draft: To / Subject lines and a body, for messages. grid: boxed inputs, for details to fill in.',
          ),
      }),
      description:
        "Editable fields: a message draft, details to fill in. A Button's reply text can use {name} for a field's value.",
    },
    Button: {
      props: z.object({
        label: z.string(),
        primary: z
          .boolean()
          .optional()
          .describe('The one main action; at most one per card.'),
      }),
      description:
        "An action in the card's footer. Bind on.press to reply or open.",
    },
  },
  actions: {
    reply: {
      params: z.object({text: z.string()}),
      description:
        "Sends this text as the user's next message, e.g. \"Book TK on Sat 28\". {name} is replaced with a Choice's picks or a Form field's value.",
    },
    open: {
      params: z.object({url: z.string()}),
      description: 'Opens a link in the browser.',
    },
    rpc: {
      params: z.object({
        method: z.string().min(1),
        payload: z.unknown().optional(),
      }),
      description:
        'Calls a mod RPC method with an optional payload (used by mod UI views).',
    },
  },
});

/**
 * The catalog's own list of components, as json-render writes it for a prompt. Its full prompt (about 18k characters)
 * teaches streamed JSONL patches, state, repeat and visibility, none of which a tool argument needs, so only the
 * generated component list is kept.
 */
export function viewComponentsPrompt(): string {
  const full = viewCatalog.prompt({mode: 'inline'});
  const from = full.indexOf('AVAILABLE COMPONENTS (');
  const to = full.indexOf('AVAILABLE ACTIONS', from);

  return full.slice(from, to).trim();
}

export interface ViewElement {
  type: string;
  props: Record<string, unknown>;
  children: string[];
  on?: Record<string, {action: string; params?: Record<string, unknown>}>;
}

export interface ViewSpec {
  root: string;
  elements: Record<string, ViewElement>;
}

export type ViewCheck =
  | {ok: true; spec: ViewSpec}
  | {ok: false; problems: string[]};

/**
 * Checks a spec the agent wrote and fills in what it may leave out (`props: {}`, `children: []`). json-render's own
 * `catalog.validate` checks the tree's shape and the component names but not each component's props, nor that
 * children and actions exist, so those are checked here, with messages the agent can fix from.
 */
export function checkView(input: unknown): ViewCheck {
  const raw = (input ?? {}) as {root?: unknown; elements?: unknown};
  const elements: Record<string, Record<string, unknown>> = {};
  if (raw.elements && typeof raw.elements === 'object')
    for (const [key, el] of Object.entries(raw.elements as object))
      elements[key] =
        el && typeof el === 'object'
          ? {props: {}, children: [], ...(el as object)}
          : (el as Record<string, unknown>);

  const spec = {root: raw.root, elements};
  const shape = viewCatalog.validate(spec);
  if (!shape.success)
    return {
      ok: false,
      problems: (shape.error?.issues ?? []).map(
        i => `${i.path.join('.') || 'spec'}: ${i.message}`,
      ),
    };

  const problems: string[] = [];
  const components = viewCatalog.data.components as Record<
    string,
    {props: z.ZodType; slots?: string[]}
  >;

  const actions = viewCatalog.data.actions as Record<
    string,
    {params?: z.ZodType}
  >;

  const typed = spec as unknown as ViewSpec;

  if (!typed.elements[typed.root])
    problems.push(`root: no element "${typed.root}"`);

  for (const [key, el] of Object.entries(typed.elements)) {
    const def = components[el.type]!;
    const props = def.props.safeParse(el.props);
    if (!props.success)
      for (const i of props.error.issues)
        problems.push(`${key}.props.${i.path.join('.')}: ${i.message}`);
    if (el.children.length && !def.slots)
      problems.push(`${key}: ${el.type} takes no children`);
    for (const child of el.children)
      if (!typed.elements[child])
        problems.push(`${key}.children: no element "${child}"`);

    if (el.type === 'Tabs') {
      const tabs = (el.props.tabs as unknown[] | undefined)?.length ?? 0;
      if (tabs && el.children.length !== tabs)
        problems.push(
          `${key}: Tabs has ${tabs} tabs but ${el.children.length} children; give one child per tab`,
        );
    }

    for (const [event, binding] of Object.entries(el.on ?? {})) {
      const list = Array.isArray(binding) ? binding : [binding];

      for (const b of list) {
        const action = actions[b.action];

        if (!action) {
          problems.push(`${key}.on.${event}: no action "${b.action}"`);
          continue;
        }

        const params = action.params?.safeParse(b.params ?? {});
        if (params && !params.success)
          problems.push(
            `${key}.on.${event}.params: ${params.error.issues.map(i => `${i.path.join('.')} ${i.message}`).join('; ')}`,
          );
      }
    }
  }

  return problems.length ? {ok: false, problems} : {ok: true, spec: typed};
}

/** What show_view takes. */
export const ShowViewInput = z.object({
  title: displayText(100, {min: 1}).describe(
    'What the card shows, in a few words, e.g. "Berlin → Chennai". Drawn as the header, so don\'t repeat it inside.',
  ),
  icon: optionalIcon.describe(
    'The header\'s icon, e.g. "plane": any Lucide icon name in kebab-case, or a short name like pr, issue, food.',
  ),
  meta: displayText(80)
    .optional()
    .describe('Grey words after the title, e.g. "1 adult, economy".'),
  right: displayText(40)
    .optional()
    .describe(
      'Quiet words on the header\'s right, e.g. "3 of 41 flights" or "Updated 12:40".',
    ),
  status: z
    .object({label: displayText(30), tone: tone.optional()})
    .optional()
    .describe(
      'A chip on the header\'s right instead, e.g. {label: "Arrives today", tone: "good"}.',
    ),
  source: displayText(80)
    .optional()
    .describe('Small at the bottom left, e.g. "Google Flights · 2 min ago".'),
  spec: z
    .record(z.string(), z.unknown())
    .describe('The json-render spec: {root, elements}.'),
});

export type ShowViewInput = z.infer<typeof ShowViewInput>;
