import type {PrDiagram} from '@n8n-werk/protocol/host-api/pr-diagram';

import type {Lit} from './focus';

export interface ActiveStep extends Lit {
  note: string;
}

/** The ends of the link a step runs along: a return answers its call, along the link the other way. */
function linkEnds(s: {
  from: string;
  to: string;
  kind?: string;
}): [string, string] {
  return s.kind === 'return' ? [s.to, s.from] : [s.from, s.to];
}

/** Every link from `from` to `to`, by index id. */
function linksBetween(d: PrDiagram, from: string, to: string): string[] {
  const ids: string[] = [];

  d.links.forEach((l, j) => {
    if (l.from === from && l.to === to) ids.push(String(j));
  });

  return ids;
}

/**
 * What step `i` of flow `flow` lights up: every link it runs along (from its `from` to its `to`; for a return, the
 * call's links the other way), and both ends. Null when there is no such flow or step.
 */
export function stepAt(
  d: PrDiagram,
  flow: number | null,
  i: number,
): ActiveStep | null {
  const step = flow === null ? undefined : d.flows[flow]?.steps[i];
  if (!step) return null;

  return {
    nodes: new Set([step.from, step.to]),
    edges: new Set(linksBetween(d, ...linkEnds(step))),
    note: step.note,
  };
}

/** Everything on flow `flow`: its steps' links and their ends. Null when there is no such flow. */
export function flowLit(d: PrDiagram, flow: number | null): Lit | null {
  const f = flow === null ? undefined : d.flows[flow];
  if (!f) return null;
  const nodes = new Set<string>();
  const edges = new Set<string>();

  for (const s of f.steps) {
    nodes.add(s.from);
    nodes.add(s.to);
    for (const id of linksBetween(d, ...linkEnds(s))) edges.add(id);
  }

  return {nodes, edges};
}

/** The picked flow, the step shown (-1 before the first) and whether it plays. */
export interface FlowState {
  flow: number | null;
  step: number;
  playing: boolean;
}

/** None picked: how the diagram opens. */
export const NO_FLOW: FlowState = {flow: null, step: -1, playing: false};

/**
 * Picks flow `flow`, before its first step and stopped. Picking the picked one again, or `null`, clears the pick.
 */
export function pickFlow(s: FlowState, flow: number | null): FlowState {
  if (flow === null || flow === s.flow) return NO_FLOW;

  return {flow, step: -1, playing: false};
}

/** The next step, staying on the last. */
export function nextStep(i: number, count: number): number {
  return Math.max(0, Math.min(count - 1, i + 1));
}

/** The previous step, staying on the first. */
export function prevStep(i: number, count: number): number {
  return Math.max(0, Math.min(count - 1, i - 1));
}

/** What the sequence shows: the picked flow, else the first of `flows` (picked, so the Flows list shows it). */
export function firstFlowShown(s: FlowState, flows: number): FlowState {
  return s.flow === null && flows > 0 ? pickFlow(s, 0) : s;
}

/** Play on a flow of `count` steps: from the first (again, after the last), else the next; playing while there's more. */
export function playFlow(s: FlowState, count: number): FlowState {
  if (count === 0) return s;

  return {
    ...s,
    step: s.step < 0 || s.step >= count - 1 ? 0 : nextStep(s.step, count),
    playing: count > 1,
  };
}

/** One beat of Play: the next step, stopping on the last. */
export function tickFlow(s: FlowState, count: number): FlowState {
  const step = nextStep(s.step, count);

  return {...s, step, playing: step < count - 1};
}

/** The diagram's two views. */
export type DiagramMode = 'map' | 'sequence';

/** Where a reviewer is in a diagram: its view and the picked flow and step, for the diagram `key` stands for. */
export interface DiagramPlace {
  key: string;
  mode: DiagramMode;
  flow: number | null;
  step: number;
}

/**
 * The view and flow state a pane for diagram `key` (with `flows` flows) opens at: `place`, stopped, when it is that
 * diagram's and its flow is still there; else the map with no flow picked.
 */
export function restoredPlace(
  place: DiagramPlace | undefined,
  key: string,
  flows: number,
): {mode: DiagramMode; flowState: FlowState} {
  if (
    !place ||
    place.key !== key ||
    (place.flow !== null && place.flow >= flows)
  )
    return {mode: 'map', flowState: NO_FLOW};

  return {
    mode: place.mode,
    flowState: {flow: place.flow, step: place.step, playing: false},
  };
}
