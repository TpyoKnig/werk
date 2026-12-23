import type {PrDiagram} from '@n8n-werk/protocol/host-api/pr-diagram';
import {
  type ReactNode,
  useEffect,
  useId,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
} from 'react';

import {Tabs, TabsList, TabsTrigger} from '@/components/ui/tabs';
import {MODE_TAB} from '@/features/changes/guide-view';
import {cn} from '@/lib/utils';

import {diagramKey} from './diagram-key';
import {DiagramView} from './diagram-view';
import {FlowsList} from './flows-list';
import {SequenceView} from './sequence-view';
import {
  type DiagramMode,
  type DiagramPlace,
  firstFlowShown,
  type FlowState,
  pickFlow,
  restoredPlace,
  tickFlow,
} from './steps';

const STEP_MS = 2500;
const NO_FLOWS = 'No flows to show as a sequence';
/** Below this canvas width the Flows list starts collapsed. */
const WIDE_CANVAS = 1100;
/** The Flows list's width (w-60). */
const FLOWS_W = 240;

/**
 * A PR diagram as a map or as the sequence of one flow, switched above it, with the Flows list beside either. The
 * picked flow, its step and Play are shared, so switching keeps them; the sequence shows the picked flow, picking the
 * first when none is. `aside` sits beside the switch. `place` (reported through `onPlace` as it changes) brings a
 * reviewer back where they were when the pane mounts again for the same diagram, stopped.
 */
export function DiagramPane(props: {
  diagram: PrDiagram;
  /** The head SHA the diagram was drawn at. */
  sha: string;
  /** The PR's changed files: only these sources get Show in Code review. */
  prFiles: ReadonlySet<string>;
  onShowFile: (path: string) => void;
  aside?: ReactNode;
  place?: DiagramPlace;
  onPlace?: (place: DiagramPlace) => void;
}) {
  // Another diagram starts afresh: no flow picked, on the map.
  const key = useMemo(
    () => diagramKey(props.sha, props.diagram),
    [props.sha, props.diagram],
  );

  return <Pane key={key} placeKey={key} {...props} />;
}

function Pane({
  diagram,
  sha,
  prFiles,
  onShowFile,
  aside,
  place,
  onPlace,
  placeKey,
}: Parameters<typeof DiagramPane>[0] & {placeKey: string}) {
  const flows = diagram.flows.length;
  // Coming back to the same diagram: where the reviewer left it, if that flow is still there.
  const [opened] = useState(() => restoredPlace(place, placeKey, flows));
  const [mode, setMode] = useState<DiagramMode>(opened.mode);
  const noFlowsId = useId();
  const [flowState, setFlowState] = useState<FlowState>(opened.flowState);

  // The page keeps the place, so leaving the tab (Show in Code review, Overview) and coming back finds it.
  useEffect(() => {
    onPlace?.({
      key: placeKey,
      mode,
      flow: flowState.flow,
      step: flowState.step,
    });
  }, [onPlace, placeKey, mode, flowState.flow, flowState.step]);

  const sequence = mode === 'sequence' && flows > 0;
  const stepCount =
    flowState.flow === null
      ? 0
      : (diagram.flows[flowState.flow]?.steps.length ?? 0);

  // Play advances every few seconds and stops on the last step. A new flow stops it, which ends this timer.
  useEffect(() => {
    if (!flowState.playing) return;
    const timer = setInterval(
      () => setFlowState(s => tickFlow(s, stepCount)),
      STEP_MS,
    );

    return () => clearInterval(timer);
  }, [flowState.playing, flowState.flow, stepCount]);

  const rootRef = useRef<HTMLDivElement>(null);
  // Whether the canvas is wide enough to keep the Flows list open beside it; null until measured, before paint.
  const [wide, setWide] = useState<boolean | null>(null);

  useLayoutEffect(() => {
    const w = rootRef.current?.getBoundingClientRect().width ?? 0;
    setWide(w - FLOWS_W >= WIDE_CANVAS);
  }, []);

  const showMode = (m: DiagramMode) => {
    setMode(m);
    if (m === 'sequence') setFlowState(s => firstFlowShown(s, flows));
  };

  const shownFlow = sequence ? (flowState.flow ?? 0) : null;

  return (
    <div className="flex size-full flex-col gap-2">
      <div className="flex shrink-0 flex-wrap items-center gap-2">
        <Tabs
          value={sequence ? 'sequence' : 'map'}
          onValueChange={v => showMode(v as DiagramMode)}
        >
          {/* Same height, corner radius, and recessed track as the page's other segmented controls. */}
          <TabsList
            aria-label="Diagram view"
            className="rounded-(--radius-control) border border-hairline bg-floor p-0.5 text-[12px] group-data-horizontal/tabs:h-[30px]"
          >
            <TabsTrigger value="map" className={MODE_TAB}>
              Map
            </TabsTrigger>
            <span className="flex h-full">
              <TabsTrigger
                value="sequence"
                disabled={flows === 0}
                aria-describedby={flows === 0 ? noFlowsId : undefined}
                className={MODE_TAB}
              >
                Sequence
              </TabsTrigger>
            </span>
          </TabsList>
        </Tabs>
        {flows === 0 && (
          <span id={noFlowsId} className="text-[12px] text-muted-ink">
            {NO_FLOWS}
          </span>
        )}
        {aside}
      </div>
      <div
        ref={rootRef}
        className="flex min-h-0 flex-1 overflow-hidden bg-canvas"
      >
        {/* Drawn once the Flows list's state is known, so the canvas opens fitted to the room the list leaves it. The
            map stays mounted behind the sequence, so coming back finds its layout and view as they were. */}
        {wide !== null && (
          <div className={cn('min-w-0 flex-1', sequence && 'hidden')}>
            <DiagramView
              diagram={diagram}
              sha={sha}
              prFiles={prFiles}
              onShowFile={onShowFile}
              flowState={flowState}
              onFlowState={setFlowState}
            />
          </div>
        )}
        {wide !== null && shownFlow !== null && (
          <div className="min-w-0 flex-1">
            <SequenceView
              diagram={diagram}
              sha={sha}
              flow={shownFlow}
              flowState={flowState}
              onFlowState={setFlowState}
              prFiles={prFiles}
              onShowFile={onShowFile}
            />
          </div>
        )}
        {flows > 0 && wide !== null && (
          <FlowsList
            defaultOpen={wide}
            flows={diagram.flows}
            active={flowState.flow}
            step={flowState.step}
            onPick={f =>
              // The sequence always shows a flow: picking the shown one again keeps it.
              setFlowState(s => (sequence && f === s.flow ? s : pickFlow(s, f)))
            }
            onStep={i => setFlowState(s => ({...s, step: i, playing: false}))}
          />
        )}
      </div>
    </div>
  );
}
