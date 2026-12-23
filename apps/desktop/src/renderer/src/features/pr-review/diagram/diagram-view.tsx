import type {PrDiagram} from '@n8n-werk/protocol/host-api/pr-diagram';
import {
  type Dispatch,
  type FocusEvent,
  type SetStateAction,
  useEffect,
  useId,
  useMemo,
  useRef,
  useState,
} from 'react';

import {SpinnerIcon} from '@/components/icons';
import {useReducedMotion} from '@/lib/accessibility';
import {useLatest} from '@/lib/hooks';
import {ipcErrorMessage} from '@/lib/ipc-error';

import {
  measurer,
  PANEL_INSET,
  useExport,
  useNotesPanel,
  usePanZoom,
} from './canvas';
import {CanvasToolbar, NotesOverlay} from './canvas-parts';
import {diagramKey} from './diagram-key';
import {FlowControls} from './flow-controls';
import {
  bundlesOf,
  type DrawnPath,
  LABEL_LINE_H,
  linkDash,
  neighbourhood,
  placeLabels,
  shownHighlight,
  labelRequests,
  strengthOf,
} from './focus';
import type {DiagramLayout, Point} from './layout';
import {Legend} from './legend';
import {BOUNDARY, CHANGE, ROLE} from './palette';
import {panelSide} from './panel-state';
import {
  flowLit,
  type FlowState,
  nextStep,
  playFlow,
  prevStep,
  stepAt,
} from './steps';
import {ellipsize, mainBandY, unionBox} from './view-math';

/** Box labels: 12px, medium. The layout sizes boxes with the same font, plus room for the icon and padding. */
const LABEL_FONT = '500 12px';
const SUBLABEL_FONT = '400 11px';
const LINK_LABEL_FONT = '400 11px';
const BADGE_FONT = '600 10px';
const BOUNDARY_FONT = '600 11px';
/** A link label's first line starts this far below its box's top (half its vertical padding). */
const LABEL_PAD_TOP = 2.5;
/** A box's insides, matching the layout's ICON (16 + 8) and PAD (12 a side). */
const BOX_PAD = 12;
const ICON_SIZE = 16;
const LABEL_X = BOX_PAD + ICON_SIZE + 8;

/**
 * A PR diagram, laid out and drawn: drag to pan, pinch or ⌘/ctrl + wheel to zoom (a plain wheel or two-finger scroll
 * pans), + / − / Fit, and the keyboard (+, −, 0, arrows, Tab through nodes, Enter to pin details, Esc to close them).
 * Hovering a component dims all but it and its neighbours and, after a moment, previews its details; clicking it pins
 * them. The picked flow (`flowState`, kept by the Diagram tab) lights up, and its controls walk it.
 *
 * Layout code (elk, ~1.6 MB) loads on first use. Labels, notes, flow names and paths are model output from untrusted
 * PR content, so they are only ever React text.
 */
export function DiagramView({
  diagram,
  sha,
  prFiles,
  onShowFile,
  flowState,
  onFlowState,
}: {
  diagram: PrDiagram;
  /** The head SHA the diagram was drawn at. */
  sha: string;
  /** The PR's changed files: only these sources get Show in Code review. */
  prFiles: ReadonlySet<string>;
  /** Switches to Code review and scrolls to the file's card. */
  onShowFile: (path: string) => void;
  /** The picked flow, its step and whether it plays. */
  flowState: FlowState;
  onFlowState: Dispatch<SetStateAction<FlowState>>;
}) {
  const key = useMemo(() => diagramKey(sha, diagram), [sha, diagram]);

  const latest = useLatest(diagram);
  const [laid, setLaid] = useState<{
    key: string;
    layout?: DiagramLayout;
    error?: string;
  } | null>(null);

  useEffect(() => {
    // Dropped if the diagram or SHA changed while it ran.
    let live = true;
    const d = latest.current;

    void (async () => {
      try {
        const [{layoutDiagram}] = await Promise.all([
          import('./layout'),
          document.fonts?.ready,
        ]);

        const layout = await layoutDiagram(d, measurer(LABEL_FONT, 0));
        if (live) setLaid({key, layout});
      } catch (err) {
        if (live) setLaid({key, error: ipcErrorMessage(err)});
      }
    })();

    return () => {
      live = false;
    };
  }, [key, latest]);

  const current = laid?.key === key ? laid : null;

  if (current?.layout)
    return (
      <DiagramCanvas
        key={key}
        diagram={diagram}
        layout={current.layout}
        sha={sha}
        prFiles={prFiles}
        onShowFile={onShowFile}
        flowState={flowState}
        onFlowState={onFlowState}
      />
    );

  return (
    <div className="flex size-full flex-col items-center justify-center gap-2 bg-canvas text-[13px] text-muted-ink">
      {current?.error ? (
        <>
          <span className="font-medium text-ink">
            Couldn't lay out the diagram
          </span>
          <span className="max-w-[48ch] text-center text-[12px]">
            {current.error}
          </span>
        </>
      ) : (
        <>
          <SpinnerIcon size={18} />
          Laying out the diagram…
        </>
      )}
    </div>
  );
}

function DiagramCanvas({
  diagram,
  layout,
  sha,
  prFiles,
  onShowFile,
  flowState,
  onFlowState: setFlowState,
}: {
  diagram: PrDiagram;
  layout: DiagramLayout;
  sha: string;
  prFiles: ReadonlySet<string>;
  onShowFile: (path: string) => void;
  flowState: FlowState;
  onFlowState: Dispatch<SetStateAction<FlowState>>;
}) {
  const ids = useId().replace(/[^a-zA-Z0-9]/g, '');
  const svgRef = useRef<SVGSVGElement>(null);
  const reduced = useReducedMotion();

  // A big diagram opens readable on its main band rather than fitted small; Fit fits it whole.
  const focusY = useMemo(() => mainBandY(diagram, layout), [diagram, layout]);
  const {
    frame,
    toolbarRef,
    bottomRef,
    view,
    viewNow,
    dragging,
    box,
    zoomBy,
    fit,
    reveal,
    onFrameKeyDown,
    frameProps,
  } = usePanZoom(layout, {focusY});

  // While an export copies the drawing: no dimming, every link label, no transitions mid-way.
  const {exporting, exportAs} = useExport(svgRef, 'pr-diagram', sha);
  const [hovered, setHovered] = useState<string | null>(null);
  const [focused, setFocused] = useState<{id: string; ring: boolean} | null>(
    null,
  );

  const [hoveredEdge, setHoveredEdge] = useState<string | null>(null);
  // A path whose label is under the pointer: lit, but its label stays put (see `LabelState.hoveredLabel`).
  const [hoveredLabel, setHoveredLabel] = useState<string | null>(null);
  // The notes panel: previewed on hover, pinned on click (see `panelReducer`).
  // It opens on the side where it covers its part the least: the right, unless the part sits under it there.
  const panel = useNotesPanel(id => {
    const v = viewNow.current;
    const b = layout.nodes.find(n => n.id === id);
    const {w} = box();
    if (!v || !b || !w) return undefined;

    return panelSide({x: v.x + b.x * v.k, w: b.w * v.k}, w, PANEL_INSET);
  }, frame);

  const {shownId, pinned, side, previewSoon, pin, unpin} = panel;

  const stepCount =
    flowState.flow === null
      ? 0
      : (diagram.flows[flowState.flow]?.steps.length ?? 0);

  const components = useMemo(
    () => new Map(diagram.components.map(c => [c.id, c])),
    [diagram],
  );

  const boundaryOf = useMemo(
    () => new Map(diagram.boundaries.map(b => [b.id, b])),
    [diagram],
  );

  const step = stepAt(diagram, flowState.flow, flowState.step);
  const flow = useMemo(
    () => flowLit(diagram, flowState.flow),
    [diagram, flowState.flow],
  );

  const pointed = hovered ?? focused?.id ?? null;
  const lit = useMemo(
    () => (pointed ? neighbourhood(diagram, pointed) : null),
    [diagram, pointed],
  );

  // The hovered part's neighbourhood, else the flow's step, else the whole flow.
  // A hovered label lights its path and the path's ends, as hovering the line does; where labels go doesn't change.
  const labelLit = useMemo(() => {
    if (!hoveredLabel) return null;
    const members = layout.links.filter(
      m => (m.bundle ?? m.id) === hoveredLabel,
    );

    return {
      nodes: new Set(members.flatMap(m => [m.from, m.to])),
      edges: new Set(members.map(m => m.id)),
    };
  }, [layout, hoveredLabel]);

  const highlight = shownHighlight({
    exporting,
    lit: lit ?? labelLit,
    step: step ?? flow,
  });

  // While a step shows (and nothing is hovered), the rest of its flow stays at medium strength.
  const flowRest = !exporting && !lit && !labelLit && step ? flow : null;
  const strength = (id: string, kind: 'nodes' | 'edges') =>
    strengthOf(id, highlight, flowRest?.[kind] ?? null, kind);

  const measure = useMemo(
    () => ({
      label: measurer(LABEL_FONT, 0),
      sublabel: measurer(SUBLABEL_FONT, 0),
      // A link label's text alone; its box adds its padding (see `labelBox`).
      linkText: measurer(LINK_LABEL_FONT, 0),
      badge: measurer(BADGE_FONT, 12),
      boundary: measurer(BOUNDARY_FONT, 12),
    }),
    [],
  );

  // One line each: what doesn't fit ends in an ellipsis, the whole text shows on hover.
  const boxText = useMemo(
    () =>
      new Map(
        layout.nodes.map(b => {
          const c = components.get(b.id);
          const room = b.w - LABEL_X - BOX_PAD;

          return [
            b.id,
            {
              label: c ? ellipsize(c.label, room, measure.label) : '',
              sublabel: c?.sublabel
                ? ellipsize(c.sublabel, room, measure.sublabel)
                : undefined,
            },
          ];
        }),
      ),
    [layout, components, measure],
  );

  // Picking a flow brings all of it into view, and each step its two ends: Play never animates off screen. Like keyboard
  // focus, this moves the view whatever the user did; `revealBox` leaves it alone when they're in sight already.
  useEffect(() => {
    const lit =
      stepAt(diagram, flowState.flow, flowState.step) ??
      flowLit(diagram, flowState.flow);

    const target = lit && unionBox(layout.nodes, lit.nodes);
    if (target) reveal(target);
  }, [diagram, layout, flowState.flow, flowState.step, reveal]);

  // Pinning a part's details keeps the part in sight beside the panel, on the panel's side.
  useEffect(() => {
    const target = pinned && layout.nodes.find(n => n.id === pinned);
    if (target)
      reveal(
        target,
        side === 'left' ? {left: PANEL_INSET} : {right: PANEL_INSET},
      );
  }, [layout, pinned, side, reveal]);

  const closePanel = () => {
    unpin();
    frame.current?.focus({preventScroll: true});
  };

  // Tabbing onto a node out of sight brings it into view. A click focuses the node too, but it's already in sight
  // under the pointer, so only keyboard focus (:focus-visible) moves the view.
  const onNodeFocus = (id: string, e: FocusEvent<SVGGElement>) => {
    const keyboard = e.currentTarget.matches(':focus-visible');
    setFocused({id, ring: keyboard});
    if (!keyboard) return;
    const n = layout.nodes.find(b => b.id === id);
    if (n) reveal(n);
  };

  const play = () => setFlowState(s => playFlow(s, stepCount));

  // One path per bundle: links between the same two parts in the same direction are drawn, hovered and lit as one.
  const paths = useMemo(
    () => bundlesOf(layout.links, diagram.links),
    [layout, diagram],
  );

  const pathOfLink = useMemo(
    () => new Map(paths.flatMap(p => p.members.map(m => [m, p] as const))),
    [paths],
  );

  const linkPaths = useMemo(
    () => new Map(paths.map(p => [p.id, pathOf([...p.points])])),
    [paths],
  );

  const drawnPath = useMemo(() => new Map(paths.map(p => [p.id, p])), [paths]);

  const anyIn = (p: DrawnPath, set: Set<string> | undefined | null) =>
    p.members.some(m => set?.has(m) ?? false);

  /** A path is as strong as its strongest member. */
  const pathStrength = (p: DrawnPath) =>
    Math.max(...p.members.map(m => strength(m, 'edges')));

  const k = view?.k ?? 1;

  // Link labels that show, placed along their links clear of boxes, other labels and other paths (see
  // `placeLabels`). Never cut: each member's label wraps to its room in at most three lines (wider when it must).
  // Hovered and flow labels always show; zoom-only ones show where there's room. An export draws every one.
  const labelItems = labelRequests(
    paths,
    {exporting, k, hoveredEdge, lit, flow, hoveredLabel},
    measure.linkText,
  );

  const labelLines = new Map(labelItems.map(i => [i.id, i.lines]));
  // Labels that had to cover a box go last, so they're drawn on top with their halo.
  const drawnLabels = [...placeLabels(labelItems, layout.nodes, paths)].sort(
    ([, a], [, b]) => Number(a.covers) - Number(b.covers),
  );

  return (
    <div className="flex size-full overflow-hidden bg-canvas">
      <div
        className="relative min-w-0 flex-1 overflow-hidden"
        onKeyDown={e => {
          if (e.key === 'Escape' && shownId) {
            e.stopPropagation();
            closePanel();
          }
        }}
      >
        <div
          ref={frame}
          // oxlint-disable-next-line jsx-a11y/no-noninteractive-tabindex -- the frame takes keys to pan and zoom
          tabIndex={0}
          role="application"
          aria-label="PR diagram. Arrow keys pan, plus and minus zoom, 0 fits, Tab moves through the parts."
          aria-roledescription="diagram"
          className="size-full touch-none outline-none select-none focus-visible:ring-2 focus-visible:ring-focus-ring focus-visible:ring-inset"
          style={{cursor: dragging ? 'grabbing' : 'grab'}}
          {...frameProps}
          onKeyDown={onFrameKeyDown}
          onClick={unpin}
        >
          <svg
            ref={svgRef}
            className="block size-full"
            data-width={layout.width}
            data-height={layout.height}
            aria-hidden={false}
          >
            <defs>
              {(Object.keys(CHANGE) as (keyof typeof CHANGE)[]).map(c => (
                <marker
                  key={c}
                  id={`${ids}-${c}`}
                  viewBox="0 0 10 10"
                  refX="9"
                  refY="5"
                  markerWidth="8"
                  markerHeight="8"
                  markerUnits="userSpaceOnUse"
                  orient="auto-start-reverse"
                >
                  <path d="M0 0L10 5L0 10z" style={{fill: CHANGE[c].ink}} />
                </marker>
              ))}
            </defs>
            {view && (
              <g
                data-viewport=""
                transform={`translate(${view.x} ${view.y}) scale(${view.k})`}
              >
                {layout.boundaries.map(b => (
                  <rect
                    key={b.id}
                    x={b.x}
                    y={b.y}
                    width={b.w}
                    height={b.h}
                    rx="10"
                    style={{
                      fill: 'color-mix(in oklch, var(--color-ink) 3%, transparent)',
                      stroke: 'var(--color-hairline-strong)',
                      strokeWidth: 1,
                      strokeDasharray:
                        BOUNDARY[boundaryOf.get(b.id)?.kind ?? 'app'].dash,
                    }}
                  />
                ))}

                {paths.map(p => {
                  const on = anyIn(p, highlight?.edges);
                  const d = linkPaths.get(p.id);

                  return (
                    <g
                      key={p.id}
                      style={{
                        opacity: pathStrength(p),
                        transition: exporting ? 'none' : 'opacity 150ms',
                      }}
                      onPointerEnter={() => setHoveredEdge(p.id)}
                      onPointerLeave={() =>
                        setHoveredEdge(h => (h === p.id ? null : h))
                      }
                    >
                      <title>{p.labels.join('\n')}</title>
                      <path
                        d={d}
                        markerEnd={`url(#${ids}-${p.change})`}
                        style={{
                          fill: 'none',
                          stroke: CHANGE[p.change].ink,
                          strokeOpacity: p.change === 'context' ? 0.7 : 1,
                          strokeWidth: on ? 2 : 1.25,
                          strokeDasharray: linkDash(p),
                          strokeLinejoin: 'round',
                        }}
                      />
                      <path
                        d={d}
                        data-export="skip"
                        style={{
                          fill: 'none',
                          stroke: 'transparent',
                          strokeWidth: 12,
                        }}
                      />
                    </g>
                  );
                })}

                {layout.nodes.map(b => {
                  const c = components.get(b.id);
                  if (!c) return null;
                  const change = CHANGE[c.change];
                  const context = c.change === 'context';
                  const role = ROLE[c.role];
                  const Icon = role.icon;
                  const text = boxText.get(c.id);
                  const strong =
                    !exporting &&
                    (shownId === c.id || (step?.nodes.has(c.id) && !lit));

                  const badgeW = context ? 0 : measure.badge(change.label);
                  const labelY = c.sublabel ? b.h / 2 - 8 : b.h / 2;

                  return (
                    <g
                      key={c.id}
                      // oxlint-disable-next-line jsx-a11y/prefer-tag-over-role -- an SVG group can't be a <button>
                      role="button"
                      tabIndex={0}
                      aria-label={`${c.label}, ${change.label.toLowerCase()} ${role.label}`}
                      aria-haspopup="dialog"
                      aria-expanded={pinned === c.id}
                      transform={`translate(${b.x} ${b.y})`}
                      className="cursor-pointer outline-none"
                      style={{
                        opacity: strength(c.id, 'nodes'),
                        transition: exporting ? 'none' : 'opacity 150ms',
                      }}
                      onPointerEnter={() => {
                        setHovered(c.id);
                        previewSoon(c.id);
                      }}
                      onPointerLeave={() => {
                        setHovered(h => (h === c.id ? null : h));
                        previewSoon(null);
                      }}
                      onFocus={e => onNodeFocus(c.id, e)}
                      onBlur={() =>
                        setFocused(f => (f?.id === c.id ? null : f))
                      }
                      onClick={e => {
                        e.stopPropagation();
                        pin(c.id);
                      }}
                      onKeyDown={e => {
                        if (e.key !== 'Enter' && e.key !== ' ') return;
                        e.preventDefault();
                        e.stopPropagation();
                        pin(c.id);
                      }}
                    >
                      <title>
                        {c.sublabel ? `${c.label}\n${c.sublabel}` : c.label}
                      </title>
                      {focused?.id === c.id && focused.ring && (
                        <rect
                          data-export="skip"
                          x={-4}
                          y={-4}
                          width={b.w + 8}
                          height={b.h + 8}
                          rx="11"
                          style={{
                            fill: 'none',
                            stroke: 'var(--color-focus-ring)',
                            strokeWidth: 2,
                          }}
                        />
                      )}
                      <rect
                        width={b.w}
                        height={b.h}
                        rx="8"
                        style={{
                          fill: change.fill,
                          stroke: change.stroke,
                          strokeWidth: strong ? 2.25 : 1.25,
                          strokeDasharray: change.dash,
                        }}
                      />
                      <Icon
                        x={BOX_PAD}
                        y={(b.h - ICON_SIZE) / 2}
                        width={ICON_SIZE}
                        height={ICON_SIZE}
                        aria-hidden="true"
                        style={{
                          color: context ? 'var(--color-muted)' : change.ink,
                        }}
                      />
                      <text
                        x={LABEL_X}
                        y={labelY}
                        dominantBaseline="central"
                        style={{
                          fill: context
                            ? 'var(--color-body)'
                            : 'var(--color-ink)',
                          fontSize: 12,
                          fontWeight: 500,
                          textDecoration:
                            c.change === 'removed' ? 'line-through' : undefined,
                        }}
                      >
                        {text?.label}
                      </text>
                      {text?.sublabel && (
                        <text
                          x={LABEL_X}
                          y={b.h / 2 + 9}
                          dominantBaseline="central"
                          style={{fill: 'var(--color-muted)', fontSize: 11}}
                        >
                          {text.sublabel}
                        </text>
                      )}
                      {!context && (
                        <g transform={`translate(${b.w - badgeW - 10} -8)`}>
                          {/* Solid under the badge's soft fill, so the box's border doesn't show through. */}
                          <rect
                            width={badgeW}
                            height={16}
                            rx="8"
                            style={{fill: 'var(--color-canvas)'}}
                          />
                          <rect
                            width={badgeW}
                            height={16}
                            rx="8"
                            style={{
                              fill: change.fill,
                              stroke: change.stroke,
                              strokeWidth: 1,
                            }}
                          />
                          <text
                            x={badgeW / 2}
                            y={8}
                            textAnchor="middle"
                            dominantBaseline="central"
                            style={{
                              fill: change.ink,
                              fontSize: 10,
                              fontWeight: 600,
                            }}
                          >
                            {change.label}
                          </text>
                        </g>
                      )}
                    </g>
                  );
                })}

                {/* Boundary labels on a solid tag above the links, so a link passing under one never strikes it
                    through. */}
                {layout.boundaries.map(b => {
                  const boundary = boundaryOf.get(b.id);
                  if (!boundary) return null;
                  // Cut to the box's width, less the tag's inset either side; the whole label is in the tooltip.
                  const text = ellipsize(
                    boundary.label,
                    b.w - 16,
                    measure.boundary,
                  );

                  const w = measure.boundary(text);

                  return (
                    // Hit-testable, so the tooltip shows; it only covers its own tag.
                    <g key={b.id}>
                      <title>{`${boundary.label} (${BOUNDARY[boundary.kind].label})`}</title>
                      <rect
                        x={b.x + 8}
                        y={b.y + 6}
                        width={w}
                        height={20}
                        rx="4"
                        style={{fill: 'var(--color-canvas)'}}
                      />
                      <text
                        x={b.x + 14}
                        y={b.y + 16}
                        dominantBaseline="central"
                        style={{
                          fill: 'var(--color-muted)',
                          fontSize: 11,
                          fontWeight: 600,
                          letterSpacing: '0.02em',
                        }}
                      >
                        {text}
                      </text>
                    </g>
                  );
                })}

                {/* Link labels above everything, on the canvas colour: for the link under the pointer, the
                    hovered part's links and the picked flow's, every one once zoomed in, and all in an export. */}
                {drawnLabels.map(([id, r]) => {
                  const p = drawnPath.get(id);
                  const lines = labelLines.get(id) ?? [];

                  return (
                    // Hoverable like its line, with the whole text as its tooltip; a drag on it still pans.
                    <g
                      key={id}
                      style={{opacity: p ? pathStrength(p) : 1}}
                      onPointerEnter={() => setHoveredLabel(id)}
                      onPointerLeave={() =>
                        setHoveredLabel(h => (h === id ? null : h))
                      }
                    >
                      <title>{p?.labels.join('\n')}</title>
                      <rect
                        x={r.x}
                        y={r.y}
                        width={r.w}
                        height={r.h}
                        rx="4"
                        style={{fill: 'var(--color-canvas)'}}
                      />
                      <text
                        x={r.x + r.w / 2}
                        textAnchor="middle"
                        dominantBaseline="central"
                        style={{fill: 'var(--color-body)', fontSize: 11}}
                      >
                        {lines.map((line, i) => (
                          <tspan
                            key={i}
                            x={r.x + r.w / 2}
                            y={r.y + LABEL_PAD_TOP + LABEL_LINE_H * (i + 0.5)}
                          >
                            {line}
                          </tspan>
                        ))}
                      </text>
                    </g>
                  );
                })}

                {/* A dot travelling the active step's links; none for reduced motion. */}
                {!reduced &&
                  !exporting &&
                  step &&
                  [
                    ...new Set(
                      [...step.edges].flatMap(id => {
                        const p = pathOfLink.get(id);

                        return p ? [p] : [];
                      }),
                    ),
                  ].map(p => {
                    const d = linkPaths.get(p.id);
                    if (!d) return null;

                    return (
                      <circle
                        key={`${flowState.flow}:${flowState.step}:${p.id}`}
                        data-export="skip"
                        r="4.5"
                        pointerEvents="none"
                        style={{
                          fill: CHANGE[p.change].ink,
                          stroke: 'var(--color-surface)',
                          strokeWidth: 1.5,
                        }}
                      >
                        <animateMotion
                          dur="1.6s"
                          repeatCount="indefinite"
                          path={d}
                        />
                      </circle>
                    );
                  })}
              </g>
            )}
          </svg>
        </div>

        <CanvasToolbar
          ref={toolbarRef}
          onZoom={zoomBy}
          onFit={fit}
          onExport={kind => void exportAs(kind)}
        />

        <div
          ref={bottomRef}
          className="pointer-events-none absolute inset-x-3 bottom-3 flex items-end justify-between gap-3"
        >
          <div className="pointer-events-auto">
            <Legend diagram={diagram} />
          </div>
          {flowState.flow !== null && stepCount > 0 && (
            <div className="pointer-events-auto min-w-0">
              <FlowControls
                count={stepCount}
                index={flowState.step}
                note={step?.note}
                playing={flowState.playing}
                onPlay={play}
                onPause={() => setFlowState(s => ({...s, playing: false}))}
                onPrev={() =>
                  setFlowState(s => ({
                    ...s,
                    step: prevStep(s.step, stepCount),
                    playing: false,
                  }))
                }
                onNext={() =>
                  setFlowState(s => ({
                    ...s,
                    step: nextStep(s.step, stepCount),
                    playing: false,
                  }))
                }
              />
            </div>
          )}
        </div>

        <NotesOverlay
          diagram={diagram}
          panel={panel}
          side={side}
          prFiles={prFiles}
          onClose={closePanel}
          onShowFile={onShowFile}
        />
      </div>
    </div>
  );
}

function pathOf(points: Point[]): string {
  return points.map((p, i) => `${i ? 'L' : 'M'}${p.x} ${p.y}`).join('');
}
