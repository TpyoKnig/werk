import {z} from 'zod';

/** How much looser the tool's input is than the stored diagram; the sanitizer trims it down to the limits. */
const SLACK = 10;
/** Most reasons `sanitizeDiagram` reports back. */
const MAX_DROPPED = 20;

const ID_MAX = 200;
const PATH_MAX = 4096;

export const DiagramChange = z.enum(['added', 'changed', 'removed', 'context']);

const clip = (text: string, max: number) => text.slice(0, max);

// A PR diagram: components (runtime parts with file evidence), labelled links, boundaries and named flows.

/** Hard caps on a PR diagram, so a bad or hostile report can't flood the window. */
export const DIAGRAM_LIMITS = {
  components: 24,
  boundaries: 6,
  links: 48,
  flows: 4,
  steps: 12,
  sources: 8,
  label: 60,
  sublabel: 40,
  linkLabel: 40,
  stepLabel: 40,
  note: 400,
} as const;

/** Most warnings `lintDiagram` returns. */
const MAX_WARNINGS = 10;

export const ComponentRole = z.enum([
  'user',
  'ui',
  'api',
  'service',
  'worker',
  'store',
  'queue',
  'external',
]);
export type ComponentRole = z.infer<typeof ComponentRole>;

/** Column order, left to right, when a diagram is laid out by role. */
export const ROLE_RANK: Record<ComponentRole, number> = {
  user: 0,
  ui: 1,
  api: 2,
  service: 3,
  worker: 3,
  queue: 4,
  store: 5,
  external: 5,
};

export const BoundaryKind = z.enum(['app', 'process', 'service', 'trust']);
export type BoundaryKind = z.infer<typeof BoundaryKind>;

const source = z
  .object({
    /** Repo-relative, forward slashes, no `..`. */
    path: z.string().min(1).max(PATH_MAX),
    line: z.number().int().positive().optional(),
    endLine: z.number().int().positive().optional(),
  })
  .refine(s => s.endLine === undefined || s.endLine >= (s.line ?? 1), {
    message: 'endLine is before line',
  });

/**
 * A source as the agent may send it: any whole line numbers, mended by `sanitizeDiagram` (a range that runs backwards or
 * a line that isn't positive loses its line info) rather than refusing the whole report.
 */
const sourceInput = z.object({
  path: z.string().min(1).max(PATH_MAX),
  line: z.number().int().optional(),
  endLine: z.number().int().optional(),
});

const componentSchema = (
  labelMax: number,
  sublabelMax: number,
  noteMax: number,
  sourcesMax: number,
) =>
  z.object({
    id: z.string().min(1).max(ID_MAX),
    label: z.string().max(labelMax),
    sublabel: z.string().max(sublabelMax).optional(),
    role: ComponentRole,
    /** A boundary's id; absent when the component sits outside any boundary. */
    boundary: z.string().max(ID_MAX).optional(),
    change: DiagramChange,
    /** Where it lives in the code. Empty for a context component with nothing to point at. */
    sources: z.array(source).max(sourcesMax),
    note: z.string().max(noteMax).optional(),
  });

const boundarySchema = (labelMax: number) =>
  z.object({
    id: z.string().min(1).max(ID_MAX),
    label: z.string().max(labelMax),
    kind: BoundaryKind,
  });

const linkSchema = (labelMax: number) =>
  z.object({
    from: z.string().min(1).max(ID_MAX),
    to: z.string().min(1).max(ID_MAX),
    /** What travels or happens along it, such as "POST /reviews". Required. */
    label: z.string().max(labelMax),
    /** Fire and forget (a queue, an event): drawn dashed. Absent for a call that waits. */
    async: z.boolean().optional(),
    change: DiagramChange.optional(),
  });

const flowSchema = (
  labelMax: number,
  noteMax: number,
  stepsMax: number,
  stepLabelMax: number,
  kindSchema: z.ZodOptional<z.ZodType<string>>,
) =>
  z.object({
    name: z.string().max(labelMax),
    /** Each step is a link, by its ends. */
    steps: z
      .array(
        z.object({
          from: z.string().min(1).max(ID_MAX),
          to: z.string().min(1).max(ID_MAX),
          note: z.string().max(noteMax),
          /** A call waits (the default, omitted when stored); a return answers an earlier call; async doesn't wait. */
          kind: kindSchema,
          /** What travels on this step, such as "200 · goldCase". */
          label: z.string().max(stepLabelMax).optional(),
        }),
      )
      .max(stepsMax),
  });

const StepKind = z.enum(['call', 'return', 'async']).optional();
/** The input forgives an unknown kind; the sanitizer treats it as a call. */
const LenientStepKind = z.string().optional();

const L = DIAGRAM_LIMITS;

/** A PR's diagram as the app stores and draws it: within the limits, with every reference resolving. */
export const PrDiagram = z.object({
  version: z.literal(2),
  components: z
    .array(componentSchema(L.label, L.sublabel, L.note, L.sources))
    .max(L.components),
  boundaries: z.array(boundarySchema(L.label)).max(L.boundaries),
  links: z.array(linkSchema(L.linkLabel)).max(L.links),
  flows: z
    .array(flowSchema(L.label, L.note, L.steps, L.stepLabel, StepKind))
    .max(L.flows),
});
export type PrDiagram = z.infer<typeof PrDiagram>;

/** What the agent's tool accepts: the same shape, up to 10x the limits, so `sanitizeDiagram` trims instead of bouncing. */
export const PrDiagramInput = z.object({
  components: z
    .array(
      componentSchema(
        L.label * SLACK,
        L.sublabel * SLACK,
        L.note * SLACK,
        L.sources * SLACK,
      ).extend({
        // A context component may have nothing to point at, so it may leave sources out.
        sources: z
          .array(sourceInput)
          .max(L.sources * SLACK)
          .default([]),
      }),
    )
    .max(L.components * SLACK),
  boundaries: z
    .array(boundarySchema(L.label * SLACK))
    .max(L.boundaries * SLACK)
    .default([]),
  links: z
    .array(linkSchema(L.linkLabel * SLACK))
    .max(L.links * SLACK)
    .default([]),
  flows: z
    .array(
      flowSchema(
        L.label * SLACK,
        L.note * SLACK,
        L.steps * SLACK,
        L.stepLabel * SLACK,
        LenientStepKind,
      ),
    )
    .max(L.flows * SLACK)
    .default([]),
});
export type PrDiagramInput = z.input<typeof PrDiagramInput>;

/**
 * True for a diagram this build can draw; false for anything else, such as one an older build saved as files and
 * imports (v1, without `version`).
 */
export function isDiagramV2(x: unknown): x is PrDiagram {
  return PrDiagram.safeParse(x).success;
}

/**
 * A repo-relative path made tidy (leading `./`, `.` and empty segments removed), or `undefined` when it is empty,
 * absolute, has a backslash, a NUL or a `..` segment.
 */
export function normalizeSourcePath(raw: string): string | undefined {
  if (
    raw.length === 0 ||
    raw.length > PATH_MAX ||
    raw.includes('\\') ||
    raw.includes('\0') ||
    raw.startsWith('/') ||
    /^[A-Za-z]:/.test(raw)
  )
    return undefined;

  const parts = raw.split('/').filter(p => p !== '' && p !== '.');

  if (parts.length === 0 || parts.includes('..')) return undefined;

  return parts.join('/');
}

/**
 * Turns a reported diagram into one safe to store and draw. Drops bad, absolute or `..` sources, unknown refs,
 * self-loops, unlabeled and duplicate links (same from, to and label), flow steps that match no link and flows left
 * empty, and caps every array. Never throws on input that parsed. `dropped` says why, at most 20 reasons; `adjusted`
 * says what was kept but changed (a step label clipped, an unknown step kind read as a call), at most 20 too. A step
 * with no kind on an async link is async, as the map draws it.
 */
export function sanitizeDiagram(
  input: PrDiagramInput,
  // oxlint-disable-next-line no-unused-vars -- kept for symmetry with `lintDiagram`; sources outside the PR are fine
  _changedPaths: readonly string[],
): {diagram: PrDiagram; dropped: string[]; adjusted: string[]} {
  const dropped: string[] = [];

  const drop = (reason: string) => {
    if (dropped.length < MAX_DROPPED) dropped.push(clip(reason, 200));
  };

  const adjusted: string[] = [];

  const adjust = (reason: string) => {
    if (adjusted.length < MAX_DROPPED) adjusted.push(clip(reason, 200));
  };

  const boundaries: PrDiagram['boundaries'] = [];
  const boundaryIds = new Set<string>();

  for (const b of input.boundaries ?? []) {
    if (boundaryIds.has(b.id)) drop(`Duplicate boundary id "${b.id}"`);
    else if (boundaries.length >= L.boundaries)
      drop(`Boundary "${b.id}" over the limit of ${L.boundaries}`);
    else {
      boundaryIds.add(b.id);
      boundaries.push({
        id: b.id,
        label: clip(b.label.trim(), L.label) || clip(b.id, L.label),
        kind: b.kind,
      });
    }
  }

  const components: PrDiagram['components'] = [];
  const componentIds = new Set<string>();
  const seenIds = new Set<string>();

  for (const c of input.components) {
    if (seenIds.has(c.id)) {
      drop(`Duplicate component id "${c.id}"`);
      continue;
    }

    seenIds.add(c.id);

    if (components.length >= L.components) {
      drop(`Component "${c.id}" over the limit of ${L.components}`);
      continue;
    }

    let boundary: string | undefined;

    if (c.boundary !== undefined) {
      if (boundaryIds.has(c.boundary)) boundary = c.boundary;
      else drop(`Component "${c.id}" names unknown boundary "${c.boundary}"`);
    }

    const sources: PrDiagram['components'][number]['sources'] = [];

    for (const s of c.sources ?? []) {
      const path = normalizeSourcePath(s.path);

      if (path === undefined) {
        drop(
          `Component "${c.id}" source "${s.path}" is not a repo-relative path`,
        );
      } else if (sources.length >= L.sources) {
        drop(`Component "${c.id}" sources over the limit of ${L.sources}`);
      } else {
        let line = s.line;
        let endLine = s.endLine;

        if (line !== undefined && line < 1) {
          drop(
            `Component "${c.id}" source "${path}" line ${line} isn't a line: line info dropped`,
          );

          line = undefined;
          endLine = undefined;
        } else if (endLine !== undefined && endLine < Math.max(1, line ?? 1)) {
          drop(
            `Component "${c.id}" source "${path}" endLine ${endLine} is before line ${line ?? 1}: endLine dropped`,
          );

          endLine = undefined;
        }

        sources.push({
          path,
          ...(line !== undefined && {line}),
          ...(endLine !== undefined && {endLine}),
        });
      }
    }

    const sublabel = c.sublabel
      ? clip(c.sublabel.trim(), L.sublabel)
      : undefined;

    componentIds.add(c.id);
    components.push({
      id: c.id,
      label: clip(c.label.trim(), L.label) || clip(c.id, L.label),
      ...(sublabel && {sublabel}),
      role: c.role,
      ...(boundary !== undefined && {boundary}),
      change: c.change,
      sources,
      ...(c.note ? {note: clip(c.note, L.note)} : {}),
    });
  }

  const links: PrDiagram['links'] = [];

  for (const l of input.links ?? []) {
    const label = clip(l.label.trim(), L.linkLabel);

    if (!componentIds.has(l.from) || !componentIds.has(l.to)) {
      drop(`Link "${l.from}" to "${l.to}" names an unknown component`);
    } else if (l.from === l.to) {
      drop(`Link "${l.from}" to itself dropped`);
    } else if (!label) {
      drop(`Link "${l.from}" to "${l.to}" has no label`);
    } else if (
      links.some(x => x.from === l.from && x.to === l.to && x.label === label)
    ) {
      drop(`Duplicate link "${l.from}" to "${l.to}" labelled "${label}"`);
    } else if (links.length >= L.links) {
      drop(`Link "${l.from}" to "${l.to}" over the limit of ${L.links}`);
    } else {
      links.push({
        from: l.from,
        to: l.to,
        label,
        ...(l.async === true && {async: true}),
        ...(l.change !== undefined && {change: l.change}),
      });
    }
  }

  const flows: PrDiagram['flows'] = [];

  for (const [i, f] of (input.flows ?? []).entries()) {
    const name = clip(f.name.trim(), L.label) || `Flow ${i + 1}`;
    const steps: PrDiagram['flows'][number]['steps'] = [];

    for (const s of f.steps) {
      const known =
        s.kind === 'call' || s.kind === 'return' || s.kind === 'async';

      let kind: 'call' | 'return' | 'async' = known
        ? (s.kind as 'call' | 'return' | 'async')
        : 'call';

      if (s.kind !== undefined && !known)
        adjust(`Flow "${name}" step kind "${s.kind}" unknown, treated as call`);

      // A return answers a call, so it runs along a link the other way.
      const [a, b] = kind === 'return' ? [s.to, s.from] : [s.from, s.to];

      // An async link wins when there's one, so a step with no kind over it reads as async below.
      const answered =
        (s.kind === undefined &&
          links.find(l => l.from === a && l.to === b && l.async)) ||
        links.find(l => l.from === a && l.to === b);

      // No kind given, along a link that doesn't wait: it doesn't wait either.
      if (s.kind === undefined && answered?.async) kind = 'async';

      if (!answered) {
        drop(
          kind === 'return'
            ? `Flow "${name}" return step "${s.from}" to "${s.to}" answers no link from "${s.to}" to "${s.from}"`
            : `Flow "${name}" step "${s.from}" to "${s.to}" matches no link`,
        );
      } else if (kind === 'return' && answered.async) {
        drop(
          `Flow "${name}" return step "${s.from}" to "${s.to}" answers an async link`,
        );
      } else if (steps.length >= L.steps) {
        drop(`Flow "${name}" steps over the limit of ${L.steps}`);
      } else {
        const raw = (s.label ?? '').trim();
        // Over the limit: cut to it, ending in an ellipsis so the reader sees it was cut, and the agent is told.
        const label =
          raw.length > L.stepLabel
            ? `${raw.slice(0, L.stepLabel - 1).trimEnd()}…`
            : raw;

        if (raw.length > L.stepLabel)
          adjust(
            `Flow "${name}" step "${s.from}" to "${s.to}" step label clipped to ${L.stepLabel} characters`,
          );

        steps.push({
          from: s.from,
          to: s.to,
          note: clip(s.note, L.note),
          ...(kind !== 'call' && {kind}),
          ...(label && {label}),
        });
      }
    }

    if (steps.length === 0) drop(`Flow "${name}" has no steps left`);
    else if (flows.length >= L.flows)
      drop(`Flow "${name}" over the limit of ${L.flows}`);
    else flows.push({name, steps});
  }

  return {
    diagram: {version: 2, components, boundaries, links, flows},
    dropped,
    adjusted,
  };
}

/**
 * Quality warnings for the agent, as short instructions. Never blocks storage. At most 10.
 */
export function lintDiagram(
  d: PrDiagram,
  changedPaths: readonly string[],
): string[] {
  const warnings: string[] = [];
  const changed = new Set(changedPaths);

  if (d.components.length === 0) {
    warnings.push(
      'The diagram has no components. Add the runtime parts the PR touches.',
    );
  } else {
    const fileLike = d.components.filter(
      c => c.sources.length === 1 && changed.has(c.sources[0]!.path),
    );

    if (fileLike.length / d.components.length >= 0.6)
      warnings.push(
        'Components look like files: group files into the runtime part they belong to.',
      );

    if (!d.components.some(c => c.change === 'context'))
      warnings.push('Add the direct callers, callees or stores as context.');
  }

  for (const c of d.components) {
    if (
      (c.change === 'added' || c.change === 'changed') &&
      !c.sources.some(s => changed.has(s.path))
    )
      warnings.push(
        `Component "${c.label}" is ${c.change} but none of its sources is a PR file: cite the changed files.`,
      );
  }

  return warnings.slice(0, MAX_WARNINGS);
}
