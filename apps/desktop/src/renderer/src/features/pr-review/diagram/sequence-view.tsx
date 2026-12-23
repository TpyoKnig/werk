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

import {
  measurer,
  PANEL_INSET,
  useExport,
  useNotesPanel,
  usePanZoom,
} from './canvas';
import {CanvasToolbar, NotesOverlay} from './canvas-parts';
import {FlowControls} from './flow-controls';
import {ASYNC_DASH, LABEL_LINE_H, wrapLabel} from './focus';
import {CHANGE, type Change, ROLE} from './palette';
import {panelSide} from './panel-state';
import {
  BOX_PAD,
  BOX_W,
  BOX_Y,
  HEADER_LABEL_LH,
  HEADER_SUB_LH,
  headerBand,
  headerBoxH,
  headerText,
  LABEL_X,
  LANE_W,
  type SequenceRow,
  sequenceModel,
  type StepKind,
} from './sequence';
import {type FlowState, nextStep, playFlow, prevStep} from './steps';

const LABEL_FONT = '500 12px';
const SUBLABEL_FONT = '400 11px';
const TEXT_FONT = '400 11px';
const BADGE_FONT = '600 10px';
const ICON_SIZE = 16;
/** Room between a row's text and its arrow, and a label's inset from the lifelines it runs between. */
const TEXT_GAP = 4;
const TEXT_INSET = 24;
/** A row's text never wraps narrower than this, even between neighbouring lifelines. */
const TEXT_MIN_W = LANE_W - TEXT_INSET;
/** Nor wider than this, however far apart its lifelines are, so a long note stays readable. */
const TEXT_MAX_W = 2 * LANE_W - TEXT_INSET;
/** The halo behind a line of text, so a lifeline it crosses doesn't strike it through. */
const HALO_X = 4;
/** How each kind of step is drawn: its line's dashes and its arrowhead. */
const KIND: Record<
  StepKind,
  {label: string; dash?: string; head: 'filled' | 'open'}
> = {
  call: {label: 'Call', head: 'filled'},
  async: {label: 'Async', dash: ASYNC_DASH, head: 'open'},
  return: {label: 'Return', dash: '2 3', head: 'open'},
};

const LIFELINE_DASH = '4 4';

/**
 * Flow `flow` of the diagram as a sequence: a lifeline per component on it, in order of first appearance, and a row
 * per step going down (see `sequenceModel`): a solid arrow for a call, dashed for async, dotted pointing back for a
 * return, its label above and its note below, wrapped, never cut. It pans and zooms like the map, with the same
 * toolbar and export. Play, Previous and Next (`flowState`, shared with the map) walk the rows, bringing each into
 * view; hovering a row lights it and its two lifelines; hovering a lifeline's header previews its notes, clicking pins
 * them.
 *
 * Labels, notes and names are model output from untrusted PR content, so they are only ever React text.
 */
export function SequenceView(props: {
  diagram: PrDiagram;
  /** The head SHA the diagram was drawn at. */
  sha: string;
  /** The flow drawn. */
  flow: number;
  /** The picked flow, its step and whether it plays. */
  flowState: FlowState;
  onFlowState: Dispatch<SetStateAction<FlowState>>;
  /** The PR's changed files: only these sources get Show in Code review. */
  prFiles: ReadonlySet<string>;
  onShowFile: (path: string) => void;
}) {
  // Another flow opens afresh: its own view, nothing hovered or pinned.
  return <SequenceCanvas key={props.flow} {...props} />;
}

function SequenceCanvas({
  diagram,
  sha,
  flow,
  flowState,
  onFlowState: setFlowState,
  prFiles,
  onShowFile,
}: Parameters<typeof SequenceView>[0]) {
  const ids = useId().replace(/[^a-zA-Z0-9]/g, '');
  const svgRef = useRef<SVGSVGElement>(null);
  const {exporting, exportAs} = useExport(svgRef, 'pr-sequence', sha);
  const [hoveredRow, setHoveredRow] = useState<number | null>(null);
  const [hoveredHead, setHoveredHead] = useState<string | null>(null);
  // The header with keyboard focus (a ring) or a click's focus (none).
  const [focused, setFocused] = useState<{id: string; ring: boolean} | null>(
    null,
  );

  const measure = useMemo(
    () => ({
      label: measurer(LABEL_FONT, 0),
      sublabel: measurer(SUBLABEL_FONT, 0),
      text: measurer(TEXT_FONT, 0),
      badge: measurer(BADGE_FONT, 12),
    }),
    [],
  );

  // A row's label and note, wrapped to the room between its lifelines; the label in at most three lines (wider when
  // it must), the note in as many as it takes.
  const wrapRow = useMemo(() => {
    const room = (span: number) =>
      Math.min(TEXT_MAX_W, Math.max(TEXT_MIN_W, span - TEXT_INSET));

    return (row: {label: string; note: string; span: number}) => ({
      label: row.label
        ? wrapLabel(row.label, room(row.span), measure.text)
        : [],
      note: row.note
        ? wrapLabel(row.note, room(row.span), measure.text, Infinity)
        : [],
    });
  }, [measure]);

  const components = useMemo(
    () => new Map(diagram.components.map(c => [c.id, c])),
    [diagram],
  );

  // Each header's label and sublabel, wrapped whole; every box as tall as the tallest, so they line up.
  const headers = useMemo(() => {
    const ids = new Set(
      diagram.flows[flow]?.steps.flatMap(s => [s.from, s.to]) ?? [],
    );

    const text = new Map(
      [...ids].flatMap(id => {
        const c = components.get(id);

        return c
          ? [[id, headerText(c, measure.label, measure.sublabel)] as const]
          : [];
      }),
    );

    const boxH = Math.max(0, ...[...text.values()].map(headerBoxH));

    return {text, boxH};
  }, [diagram, flow, components, measure]);

  const boxH = headers.boxH;

  const model = useMemo(
    () =>
      sequenceModel(
        diagram,
        flow,
        row => {
          const t = wrapRow(row);

          return {
            above: t.label.length * LABEL_LINE_H + TEXT_GAP,
            below: t.note.length * LABEL_LINE_H + TEXT_GAP,
          };
        },
        headerBand(boxH),
      ),
    [diagram, flow, wrapRow, boxH],
  );

  const text = useMemo(
    () =>
      model.rows.map(r =>
        wrapRow({label: r.label, note: r.note, span: r.x1 - r.x0}),
      ),
    [model, wrapRow],
  );

  const xOf = useMemo(
    () => new Map(model.lifelines.map(l => [l.id, l.x])),
    [model],
  );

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
  } = usePanZoom(model, {focusY: 0});

  // The notes panel opens on the side where it covers its lifeline's header the least.
  const panel = useNotesPanel(id => {
    const v = viewNow.current;
    const x = xOf.get(id);
    const {w} = box();
    if (!v || x === undefined || !w) return undefined;

    return panelSide(
      {x: v.x + (x - BOX_W / 2) * v.k, w: BOX_W * v.k},
      w,
      PANEL_INSET,
    );
  }, frame);

  const {shownId, pinned, side, previewSoon, pin, unpin} = panel;

  const stepCount = model.rows.length;
  const step = flowState.flow === flow ? flowState.step : -1;
  const active = !exporting ? model.rows[step] : undefined;
  const hovered =
    !exporting && hoveredRow !== null ? model.rows[hoveredRow] : undefined;

  // The lifelines lit: the hovered row's, the active row's and the hovered or shown header.
  const lit = new Set<string>();

  if (!exporting) {
    for (const r of [active, hovered]) if (r) lit.add(r.from).add(r.to);
    if (hoveredHead) lit.add(hoveredHead);
    if (shownId) lit.add(shownId);
  }

  // Each step brings its row into view, between its lifelines; Play never walks off screen.
  useEffect(() => {
    const r = model.rows[step];
    if (!r) return;
    reveal({
      x: r.x0 - TEXT_INSET,
      y: r.top,
      w: r.x1 - r.x0 + 2 * TEXT_INSET,
      h: r.h,
    });
  }, [model, step, reveal]);

  // Pinning a header's notes keeps the header in sight beside the panel.
  useEffect(() => {
    const x = pinned ? xOf.get(pinned) : undefined;
    if (x === undefined) return;
    reveal(
      {x: x - BOX_W / 2, y: BOX_Y, w: BOX_W, h: boxH},
      side === 'left' ? {left: PANEL_INSET} : {right: PANEL_INSET},
    );
  }, [xOf, pinned, side, reveal, boxH]);

  const closePanel = () => {
    unpin();
    frame.current?.focus({preventScroll: true});
  };

  const onHeadFocus = (id: string, e: FocusEvent<SVGGElement>) => {
    const keyboard = e.currentTarget.matches(':focus-visible');
    setFocused({id, ring: keyboard});
    if (!keyboard) return;
    const x = xOf.get(id);
    if (x !== undefined)
      reveal({x: x - BOX_W / 2, y: BOX_Y, w: BOX_W, h: boxH});
  };

  const setStep = (to: (s: FlowState) => number) =>
    setFlowState(s => ({...s, step: to(s), playing: false}));

  const changes = new Set<Change>([
    ...model.lifelines.flatMap(l => {
      const c = components.get(l.id);

      return c ? [c.change] : [];
    }),
    ...model.rows.map(r => r.change),
  ]);

  const kinds = new Set(model.rows.map(r => r.kind));
  if (model.returns.length) kinds.add('return');
  const flowName = diagram.flows[flow]?.name;

  return (
    <div
      className="relative size-full overflow-hidden bg-canvas"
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
        aria-label={`Sequence of ${flowName ?? 'the flow'}. Arrow keys pan, plus and minus zoom, 0 fits, Tab moves through the lifelines.`}
        aria-roledescription="sequence diagram"
        className="size-full touch-none outline-none select-none focus-visible:ring-2 focus-visible:ring-focus-ring focus-visible:ring-inset"
        style={{cursor: dragging ? 'grabbing' : 'grab'}}
        {...frameProps}
        onKeyDown={onFrameKeyDown}
        onClick={unpin}
      >
        <svg
          ref={svgRef}
          className="block size-full"
          data-width={model.width}
          data-height={model.height}
        >
          <defs>
            {(Object.keys(CHANGE) as Change[]).flatMap(c =>
              (['filled', 'open'] as const).map(head => (
                <marker
                  key={`${c}-${head}`}
                  id={`${ids}-${c}-${head}`}
                  viewBox="0 0 10 10"
                  refX="9.5"
                  refY="5"
                  markerWidth="9"
                  markerHeight="9"
                  markerUnits="userSpaceOnUse"
                  orient="auto-start-reverse"
                >
                  {head === 'filled' ? (
                    <path d="M0 0L10 5L0 10z" style={{fill: CHANGE[c].ink}} />
                  ) : (
                    <path
                      d="M1 1L9.5 5L1 9"
                      style={{
                        fill: 'none',
                        stroke: CHANGE[c].ink,
                        strokeWidth: 1.5,
                        strokeLinejoin: 'round',
                        strokeLinecap: 'round',
                      }}
                    />
                  )}
                </marker>
              )),
            )}
          </defs>
          {view && (
            <g
              data-viewport=""
              transform={`translate(${view.x} ${view.y}) scale(${view.k})`}
            >
              {/* Row bands under everything: the active row's and the hovered one's fill; each one's hover area. */}
              {model.rows.map(r => (
                // oxlint-disable-next-line jsx-a11y/click-events-have-key-events, jsx-a11y/no-static-element-interactions -- a shortcut for the pointer; Previous, Next and the Flows list reach every row by keyboard
                <rect
                  key={r.i}
                  x={0}
                  y={r.top}
                  width={model.width}
                  height={r.h}
                  rx="6"
                  style={{
                    fill: bandFill(r === active, r === hovered),
                  }}
                  onPointerEnter={() => setHoveredRow(r.i)}
                  onPointerLeave={() =>
                    setHoveredRow(h => (h === r.i ? null : h))
                  }
                  onClick={e => {
                    e.stopPropagation();
                    setStep(() => r.i);
                  }}
                />
              ))}

              {model.lifelines.map(l => {
                const on = lit.has(l.id);

                return (
                  <line
                    key={l.id}
                    x1={l.x}
                    x2={l.x}
                    y1={BOX_Y + boxH}
                    y2={model.height - 8}
                    pointerEvents="none"
                    style={{
                      stroke: on
                        ? 'var(--color-muted)'
                        : 'var(--color-hairline-strong)',
                      strokeWidth: on ? 1.5 : 1,
                      strokeDasharray: LIFELINE_DASH,
                    }}
                  />
                );
              })}

              {model.rows.map((r, j) => (
                <Row
                  key={r.i}
                  row={r}
                  lines={text[j]!}
                  ids={ids}
                  xFrom={xOf.get(r.from)!}
                  xTo={xOf.get(r.to)!}
                  strong={r === active || r === hovered}
                  band={bandFill(r === active, r === hovered)}
                  measure={measure.text}
                />
              ))}

              {/* The calls coming back that the flow left out: muted, unlabelled, not steps. */}
              {model.returns.map((r, k) => {
                const xf = xOf.get(r.from)!;
                const xt = xOf.get(r.to)!;
                const dir = Math.sign(xt - xf) || 1;

                return (
                  <line
                    key={`r${k}`}
                    x1={xf}
                    y1={r.y}
                    x2={xt - dir}
                    y2={r.y}
                    pointerEvents="none"
                    markerEnd={`url(#${ids}-context-open)`}
                    style={{
                      stroke: CHANGE.context.ink,
                      strokeOpacity: 0.6,
                      strokeWidth: 1.25,
                      strokeDasharray: KIND.return.dash,
                      strokeLinecap: 'round',
                    }}
                  />
                );
              })}

              {model.lifelines.map(l => {
                const c = components.get(l.id);
                if (!c) return null;
                const change = CHANGE[c.change];
                const context = c.change === 'context';
                const role = ROLE[c.role];
                const Icon = role.icon;
                const t = headers.text.get(c.id) ?? {
                  label: [c.label],
                  sublabel: [],
                };

                const badgeW = context ? 0 : measure.badge(change.label);
                // The text's block, centred in the box: the label's lines, then the sublabel's.
                const textTop =
                  (boxH -
                    t.label.length * HEADER_LABEL_LH -
                    t.sublabel.length * HEADER_SUB_LH) /
                  2;

                const subTop = textTop + t.label.length * HEADER_LABEL_LH;

                return (
                  <g
                    key={l.id}
                    // oxlint-disable-next-line jsx-a11y/prefer-tag-over-role -- an SVG group can't be a <button>
                    role="button"
                    tabIndex={0}
                    aria-label={`${c.label}, ${change.label.toLowerCase()} ${role.label}`}
                    aria-haspopup="dialog"
                    aria-expanded={pinned === c.id}
                    transform={`translate(${l.x - BOX_W / 2} ${BOX_Y})`}
                    className="cursor-pointer outline-none"
                    onPointerEnter={() => {
                      setHoveredHead(c.id);
                      previewSoon(c.id);
                    }}
                    onPointerLeave={() => {
                      setHoveredHead(h => (h === c.id ? null : h));
                      previewSoon(null);
                    }}
                    onFocus={e => onHeadFocus(c.id, e)}
                    onBlur={() => setFocused(f => (f?.id === c.id ? null : f))}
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
                        width={BOX_W + 8}
                        height={boxH + 8}
                        rx="11"
                        style={{
                          fill: 'none',
                          stroke: 'var(--color-focus-ring)',
                          strokeWidth: 2,
                        }}
                      />
                    )}
                    <rect
                      width={BOX_W}
                      height={boxH}
                      rx="8"
                      style={{
                        fill: change.fill,
                        stroke: change.stroke,
                        strokeWidth: lit.has(c.id) ? 2.25 : 1.25,
                        strokeDasharray: change.dash,
                      }}
                    />
                    <Icon
                      x={BOX_PAD}
                      y={(boxH - ICON_SIZE) / 2}
                      width={ICON_SIZE}
                      height={ICON_SIZE}
                      aria-hidden="true"
                      style={{
                        color: context ? 'var(--color-muted)' : change.ink,
                      }}
                    />
                    <text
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
                      {t.label.map((line, k) => (
                        <tspan
                          key={k}
                          x={LABEL_X}
                          y={textTop + HEADER_LABEL_LH * (k + 0.5)}
                          dominantBaseline="central"
                        >
                          {line}
                        </tspan>
                      ))}
                    </text>
                    {t.sublabel.length > 0 && (
                      <text style={{fill: 'var(--color-muted)', fontSize: 11}}>
                        {t.sublabel.map((line, k) => (
                          <tspan
                            key={k}
                            x={LABEL_X}
                            y={subTop + HEADER_SUB_LH * (k + 0.5)}
                            dominantBaseline="central"
                          >
                            {line}
                          </tspan>
                        ))}
                      </text>
                    )}
                    {!context && (
                      <g transform={`translate(${BOX_W - badgeW - 10} -8)`}>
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
            </g>
          )}
        </svg>
      </div>

      {flowName && (
        <p className="pointer-events-none absolute top-3 left-3 max-w-[40%] rounded-[var(--radius-control)] bg-canvas/90 px-1.5 py-1 text-[12px] font-medium break-words text-ink">
          {flowName}
        </p>
      )}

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
          <SequenceLegend changes={changes} kinds={kinds} />
        </div>
        {stepCount > 0 && (
          <div className="pointer-events-auto min-w-0">
            <FlowControls
              count={stepCount}
              index={step}
              note={model.rows[step]?.note}
              playing={flowState.flow === flow && flowState.playing}
              onPlay={() => setFlowState(s => playFlow(s, stepCount))}
              onPause={() => setFlowState(s => ({...s, playing: false}))}
              onPrev={() => setStep(s => prevStep(s.step, stepCount))}
              onNext={() => setStep(s => nextStep(s.step, stepCount))}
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
  );
}

/** A row's band: the selected fill for the active row, a faint one for the hovered row, else clear (still hoverable). */
function bandFill(active: boolean, hovered: boolean): string {
  if (active) return 'var(--color-selected)';
  if (hovered) return 'color-mix(in oklch, var(--color-ink) 4%, transparent)';

  return 'transparent';
}

/** One step's arrow, its label above and its note below, each line on a halo of the canvas colour. */
function Row({
  row,
  lines,
  ids,
  xFrom,
  xTo,
  strong,
  band,
  measure,
}: {
  row: SequenceRow;
  lines: {label: string[]; note: string[]};
  ids: string;
  xFrom: number;
  xTo: number;
  strong: boolean;
  /** The row's band fill, laid over the halos too so they don't show as boxes on it. */
  band: string;
  measure: (t: string) => number;
}) {
  const kind = KIND[row.kind];
  const change = CHANGE[row.change];
  const mid = (row.x0 + row.x1) / 2;
  // The arrow stops just short of the lifeline it points at, so its head sits on the line.
  const dir = Math.sign(xTo - xFrom) || 1;
  const labelTop = row.y - TEXT_GAP - lines.label.length * LABEL_LINE_H;
  const noteTop = row.y + TEXT_GAP;

  const block = (
    text: string[],
    top: number,
    style: {fill: string; fontWeight?: number},
  ) =>
    text.map((line, k) => {
      const w = measure(line) + 2 * HALO_X;
      const y = top + LABEL_LINE_H * k;

      return (
        <g key={k}>
          <rect
            x={mid - w / 2}
            y={y}
            width={w}
            height={LABEL_LINE_H}
            style={{fill: 'var(--color-canvas)'}}
          />
          <rect
            x={mid - w / 2}
            y={y}
            width={w}
            height={LABEL_LINE_H}
            style={{fill: band}}
          />
          <text
            x={mid}
            y={y + LABEL_LINE_H / 2}
            textAnchor="middle"
            dominantBaseline="central"
            style={{fontSize: 11, ...style}}
          >
            {line}
          </text>
        </g>
      );
    });

  return (
    <g pointerEvents="none">
      <text
        x={8}
        y={row.y}
        dominantBaseline="central"
        style={{
          fill: strong ? 'var(--color-ink)' : 'var(--color-muted)',
          fontSize: 10,
          fontWeight: 600,
        }}
      >
        {row.i + 1}
      </text>
      <line
        x1={xFrom}
        y1={row.y}
        x2={xTo - dir}
        y2={row.y}
        markerEnd={`url(#${ids}-${row.change}-${kind.head})`}
        style={{
          stroke: change.ink,
          strokeOpacity: row.change === 'context' ? 0.7 : 1,
          strokeWidth: strong ? 2 : 1.25,
          strokeDasharray: kind.dash,
          strokeLinecap: row.kind === 'return' ? 'round' : undefined,
        }}
      />
      {block(lines.label, labelTop, {
        fill: 'var(--color-body)',
        fontWeight: strong ? 500 : 400,
      })}
      {block(lines.note, noteTop, {fill: 'var(--color-muted)'})}
    </g>
  );
}

/** What the colours and lines mean: the kinds of change on the flow and the kinds of step. */
function SequenceLegend({
  changes,
  kinds,
}: {
  changes: ReadonlySet<Change>;
  kinds: ReadonlySet<StepKind>;
}) {
  return (
    <ul
      aria-label="Legend"
      className="flex flex-wrap items-center gap-x-3 gap-y-1 rounded-[var(--radius-control)] border border-hairline bg-surface/90 px-2.5 py-1.5 text-[11px] text-muted-ink backdrop-blur"
    >
      {(['added', 'changed', 'removed', 'context'] as const)
        .filter(c => changes.has(c))
        .map(c => (
          <li key={c} className="flex items-center gap-1.5">
            <svg width="12" height="12" aria-hidden="true">
              <rect
                x="1"
                y="1"
                width="10"
                height="10"
                rx="3"
                style={{
                  fill: CHANGE[c].fill,
                  stroke: CHANGE[c].stroke,
                  strokeDasharray: CHANGE[c].dash ? '3 2' : undefined,
                }}
              />
            </svg>
            {CHANGE[c].label}
          </li>
        ))}
      {(['call', 'async', 'return'] as const)
        .filter(k => kinds.has(k))
        .map(k => (
          <li key={k} className="flex items-center gap-1.5">
            <svg width="22" height="12" aria-hidden="true">
              <line
                x1="1"
                y1="6"
                x2="16"
                y2="6"
                style={{
                  stroke: 'var(--color-muted)',
                  strokeWidth: 1.5,
                  strokeDasharray: KIND[k].dash,
                }}
              />
              {KIND[k].head === 'filled' ? (
                <path
                  d="M15 2L21 6L15 10z"
                  style={{fill: 'var(--color-muted)'}}
                />
              ) : (
                <path
                  d="M15 2L21 6L15 10"
                  style={{
                    fill: 'none',
                    stroke: 'var(--color-muted)',
                    strokeWidth: 1.5,
                  }}
                />
              )}
            </svg>
            {KIND[k].label}
          </li>
        ))}
    </ul>
  );
}
