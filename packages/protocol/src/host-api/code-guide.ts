import {z} from 'zod';

/** Presents an ordered explanation anchored to saved workspace files. */
export const SHOW_CODE_GUIDE = 'show_code_guide';
export const MAX_GUIDE_BYTES = 5 * 1024 * 1024;
export const MAX_GUIDE_FILE_BYTES = 1024 * 1024;

const line = z.number().int().positive();
const id = z.string().trim().min(1).max(60);
const short = z.string().trim().min(1).max(80);

/** Boxes and arrows, drawn with canvas.diagram from the canvas kit (packages/host/src/canvas/kit.js). */
const boxDiagram = z.object({
  type: z.literal('diagram'),
  direction: z.enum(['lr', 'tb']).optional(),
  groups: z
    .array(z.object({label: short, nodes: z.array(id).min(1).max(30)}))
    .max(10)
    .optional()
    .describe('Places such as a process or a package, drawn as an outline.'),
  nodes: z
    .array(
      z.object({
        id,
        label: short,
        note: z.string().trim().min(1).max(200).optional(),
        path: z
          .string()
          .trim()
          .min(1)
          .max(4096)
          .optional()
          .describe('A workspace file. A click on the box opens it.'),
        kind: z
          .enum(['start', 'end', 'decision', 'io', 'store', 'new', 'bad'])
          .optional(),
      }),
    )
    .min(1)
    .max(30),
  edges: z
    .array(
      z.object({
        from: id,
        to: id,
        label: short.optional(),
        dashed: z.boolean().optional(),
        issue: z.boolean().optional(),
      }),
    )
    .max(60)
    .optional(),
  steps: z
    .array(
      z.object({
        text: z.string().trim().min(1).max(300),
        nodes: z.array(id).max(30).optional(),
        edges: z
          .array(z.tuple([id, id]))
          .max(30)
          .optional(),
      }),
    )
    .max(8)
    .optional()
    .describe('Numbered stops for things that happen in order.'),
});

/** Messages between actors in time order, drawn with canvas.sequence. */
const sequenceDiagram = z.object({
  type: z.literal('sequence'),
  actors: z.array(short).min(2).max(8),
  messages: z
    .array(
      z.object({
        from: short,
        to: short,
        label: z.string().trim().min(1).max(120),
        reply: z.boolean().optional(),
        issue: z.boolean().optional(),
      }),
    )
    .min(1)
    .max(30),
});

/** A picture for one step: data for the canvas kit, not HTML. Every name it uses must be declared in it. */
export const GuideDiagram = z
  .discriminatedUnion('type', [boxDiagram, sequenceDiagram])
  .superRefine((d, ctx) => {
    const unknown = (names: Set<string>, what: string) => (name: string) => {
      if (!names.has(name))
        ctx.addIssue({
          code: 'custom',
          message: `The diagram uses ${what} "${name}", which it does not declare.`,
        });
    };

    if (d.type === 'sequence') {
      const actors = new Set(d.actors);
      if (actors.size !== d.actors.length)
        ctx.addIssue({
          code: 'custom',
          message: 'Each actor name must be unique.',
        });
      const actor = unknown(actors, 'the actor');
      d.messages.forEach(m => [m.from, m.to].forEach(actor));

      return;
    }

    const ids = new Set(d.nodes.map(n => n.id));
    if (ids.size !== d.nodes.length)
      ctx.addIssue({code: 'custom', message: 'Each node id must be unique.'});
    const node = unknown(ids, 'the node');
    d.edges?.forEach(e => [e.from, e.to].forEach(node));
    d.groups?.forEach(g => g.nodes.forEach(node));
    d.steps?.forEach(s => {
      s.nodes?.forEach(node);
      s.edges?.forEach(e => e.forEach(node));
    });
  });

export type GuideDiagram = z.infer<typeof GuideDiagram>;

/** The saved page that draws a reference's diagram, in the guide's preview folder. */
export const guideDiagramFile = (index: number): string =>
  `step-${index + 1}.html`;

const reference = z
  .object({
    path: z
      .string()
      .min(1)
      .max(4096)
      .describe('The workspace path of a file you have read.'),
    title: z
      .string()
      .trim()
      .min(1)
      .max(100)
      .describe('A short explanation of this step, such as How tools execute.'),
    startLine: line.describe('The first line to highlight, 1-based.'),
    endLine: line.describe(
      'The last line to highlight, inclusive. Keep each reference within 200 lines.',
    ),
    comment: z
      .string()
      .trim()
      .min(1)
      .max(5000)
      .describe(
        'Explain what these lines do and why they matter. Markdown is supported.',
      ),
    diagram: GuideDiagram.optional().describe(
      'A picture for this step, shown under the comment: boxes and arrows (type "diagram") or messages between actors (type "sequence"). Add one only where a picture explains the step better than text.',
    ),
  })
  .refine(r => r.endLine >= r.startLine, {
    message: 'The end line must not precede the start line.',
  })
  .refine(r => r.endLine - r.startLine < 200, {
    message:
      'Keep each reference within 200 lines. Use another reference for the next section.',
  });

export const CodeGuideInput = z.object({
  title: z.string().trim().min(1).max(100),
  group: z
    .string()
    .trim()
    .min(1)
    .max(100)
    .optional()
    .describe(
      'Reuse this group to publish a new version. Defaults to the title.',
    ),
  question: z
    .string()
    .trim()
    .min(1)
    .max(1000)
    .optional()
    .describe('The question this walkthrough answers, shown in its navigator.'),
  summary: z
    .string()
    .trim()
    .min(1)
    .max(2000)
    .optional()
    .describe('A brief answer, shown below the question.'),
  references: z
    .array(reference)
    .min(1)
    .max(30)
    .describe(
      'Code references in reading order. Several may refer to the same file. The host saves the actual files; do not supply code.',
    ),
});

export type CodeGuideInput = z.infer<typeof CodeGuideInput>;

/** A file is captured once per guide version, including uncommitted changes. */
export const CodeGuideSnapshot = z.object({
  title: z.string(),
  question: z.string().optional(),
  summary: z.string().optional(),
  capturedAt: z.number(),
  files: z.array(z.object({path: z.string(), text: z.string()})),
  references: z.array(
    z.object({
      file: z.number().int().nonnegative(),
      title: z.string(),
      startLine: line,
      endLine: line,
      comment: z.string(),
      diagram: GuideDiagram.optional(),
    }),
  ),
});

export type CodeGuideSnapshot = z.infer<typeof CodeGuideSnapshot>;
