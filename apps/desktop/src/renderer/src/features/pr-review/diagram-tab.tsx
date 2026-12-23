import type {PrReviewSession} from '@n8n-werk/protocol/host-api/pr-review';
import {PlayIcon, RefreshCwIcon} from 'lucide-react';
import {type ReactNode, useMemo} from 'react';

import {SpinnerIcon} from '@/components/icons';
import {Button} from '@/components/ui/button';

import {DiagramPane, type DiagramPlace} from './diagram';
import {diagramOff, slotView} from './pr-review-logic';
import {Failed, Muted, StaleLabel} from './status';
import type {PrSessionReview} from './use-pr-review';

/** The Diagram tab's badge: a spinner while the diagram is being drawn. */
export function DiagramBadge({
  data,
  headSha,
}: {
  data: PrSessionReview;
  headSha: string;
}) {
  if (slotView(data.review.prSlots?.diagram, headSha).state !== 'working')
    return null;

  return <SpinnerIcon size={12} aria-label="Drawing the diagram" />;
}

/**
 * The Diagram tab: the diagram of what the PR changes, drawn in the background from when the PR is picked. Opening
 * the tab starts nothing. Done, the diagram fills the tab as a map or, switched, as one flow's sequence, and pans and
 * zooms inside its own frame; a node's file opens in Code review.
 */
export function DiagramTab({
  session,
  starting,
  autoDiagram,
  data,
  onRetry,
  retrying,
  busy,
  onShowFile,
  place,
  onPlace,
}: {
  /** Null while the session is being made. */
  session: PrReviewSession | null;
  /** The session is being made or its runs started. */
  starting: boolean;
  /** Settings' Make the diagram automatically: off, a diagram never made waits for Generate diagram. */
  autoDiagram: boolean;
  data: PrSessionReview;
  /** Makes only the diagram again, after it failed; or for the first time, with the switch off. */
  onRetry: () => void;
  /** Retry is on its way. */
  retrying: boolean;
  /** Some action on the session is on its way. */
  busy: boolean;
  /** Shows a file in Code review. */
  onShowFile: (path: string) => void;
  /** Where the reviewer was in this session's diagram, kept by the page while the tab is away. */
  place?: DiagramPlace;
  onPlace?: (place: DiagramPlace) => void;
}) {
  const headSha = session?.pr.headSha ?? '';
  const diagram = slotView(data.review.prSlots?.diagram, headSha);
  const drawn = data.review.prDiagram;
  // Only sources among these get Show in Code review: a path the model named outside the PR has no card to go to.
  const prFiles = useMemo(
    () => new Set(data.changes.map(c => c.path)),
    [data.changes],
  );

  // Nothing will start it: the session's open starts nothing more once the files are checked out.
  if (diagramOff(session, data.review.prSlots?.diagram, autoDiagram))
    return (
      <Empty>
        <Muted>Diagrams aren’t made automatically.</Muted>
        <Button variant="outline" size="sm" disabled={busy} onClick={onRetry}>
          {retrying ? <SpinnerIcon size={14} /> : <PlayIcon />}
          Generate diagram
        </Button>
      </Empty>
    );

  if (!session || (starting && diagram.state === 'idle'))
    return (
      <Empty>
        <SpinnerIcon size={20} />
        <span className="text-[14px] font-medium text-ink">
          Getting the PR ready…
        </span>
        <span className="max-w-[48ch] text-[12px] text-muted-ink">
          The diagram starts once the PR’s files are checked out. Read the
          Overview or start on Code review meanwhile.
        </span>
      </Empty>
    );

  switch (diagram.state) {
    case 'idle':
      return (
        <Empty>
          <Muted>
            The diagram hasn’t started. It starts with the review, or with
            Resume above when it didn’t.
          </Muted>
        </Empty>
      );
    case 'working':
      return (
        <Empty>
          <SpinnerIcon size={20} />
          <span className="text-[14px] font-medium text-ink">
            Drawing the diagram…
          </span>
          <span className="max-w-[48ch] text-[12px] text-muted-ink">
            It runs in the background, so you can keep reading the Overview or
            start on Code review.
          </span>
          {diagram.stale && <StaleLabel />}
        </Empty>
      );
    case 'not-needed':
      return (
        <Empty>
          <Muted>Not needed: {diagram.reason ?? 'no reason given.'}</Muted>
        </Empty>
      );
    case 'failed':
      return (
        <Empty>
          <Failed
            reason={diagram.reason ?? 'It stopped without saying why.'}
            action={
              <Button
                variant="outline"
                size="sm"
                disabled={busy}
                onClick={onRetry}
              >
                {retrying ? <SpinnerIcon size={14} /> : <RefreshCwIcon />}
                Retry
              </Button>
            }
          />
          {diagram.stale && <StaleLabel />}
        </Empty>
      );

    case 'done': {
      // Made before diagrams were kept as data (an older page), or in a shape this build can't draw, which reads as no
      // diagram: drawing it again is the way to see it here.
      if (!drawn)
        return (
          <Empty>
            <Muted>
              The diagram was made, but can’t be shown here. Draw it again to
              see it.
            </Muted>
            <Button
              variant="outline"
              size="sm"
              disabled={busy}
              onClick={onRetry}
            >
              {retrying ? <SpinnerIcon size={14} /> : <RefreshCwIcon />}
              Retry
            </Button>
          </Empty>
        );
      const stale = drawn.sha !== headSha;

      return (
        <div className="flex min-h-[480px] flex-1 flex-col">
          <DiagramPane
            diagram={drawn.diagram}
            sha={drawn.sha}
            prFiles={prFiles}
            onShowFile={onShowFile}
            place={place}
            onPlace={onPlace}
            aside={
              stale && (
                <div className="flex items-center gap-2">
                  <StaleLabel />
                  <Muted>
                    Made for an older head of this PR. Regenerate in the header
                    to draw it again.
                  </Muted>
                </div>
              )
            }
          />
        </div>
      );
    }
  }
}

/** What the tab says while there's no diagram to show, in the middle of it. */
function Empty({children}: {children: ReactNode}) {
  return (
    <div className="flex min-h-[320px] flex-1 flex-col items-center justify-center gap-2 pb-12 text-center">
      {children}
    </div>
  );
}
