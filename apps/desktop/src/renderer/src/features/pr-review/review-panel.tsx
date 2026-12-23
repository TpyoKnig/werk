import type {PrRetryOptions} from '@n8n-werk/protocol/host-api/pr-review';
import type {ReviewFinding} from '@n8n-werk/protocol/host-api/review';
import {
  AlertCircleIcon,
  CheckIcon,
  PlayIcon,
  RefreshCwIcon,
} from 'lucide-react';
import {type ReactNode, useState} from 'react';

import {SpinnerIcon} from '@/components/icons';
import {Button} from '@/components/ui/button';
import {cn} from '@/lib/utils';

import {GuidelinesBox} from './guidelines-box';
import {PLevelChip} from './p-level';
import {
  findingGroups,
  type Guidelines,
  guidelinesBoxMode,
  type ReviewPanelStatus,
} from './pr-review-logic';

/** What the side panel can do about a review that didn't finish. */
export interface ReviewPanelActions {
  /** Something is already on its way (an update, a resume…). */
  busy: boolean;
  /** Starts what didn't finish for the session: here, a review never started. */
  resume(): void;
  /**
   * Starts only the agent review (again, after it ran; the guide and the diagram stay). Without options it uses the
   * saved guidelines; with them, theirs for this run only. Resolves whether it started.
   */
  retryReview(opts?: PrRetryOptions): Promise<boolean>;
  /**
   * The saved guidelines the box starts from: Settings' for every repo, the session's project's for this one. Null
   * while they load: the box isn't offered until then.
   */
  guidelines: Guidelines | null;
  /** Writes the box's guidelines to the settings and the project; rejects, having said why, when it couldn't. */
  saveGuidelines(guidelines: Guidelines): Promise<void>;
}

/**
 * Code review's agent review, at the top of its side: where the review is and its findings by level, each a link to its line. Approving and rejecting stay on the notes under the lines, and Approve
 * all in the toolbar. The findings are the agent's words: shown as text, never as markup. The agent's summary isn't shown.
 */
export function ReviewPanel({
  status,
  number,
  findings,
  editedGuidelines = false,
  actions,
  onPick,
}: {
  status: ReviewPanelStatus;
  number: number;
  findings: ReviewFinding[];
  /** The last run used guidelines edited for it rather than the saved ones. */
  editedGuidelines?: boolean;
  actions?: ReviewPanelActions;
  onPick: (finding: ReviewFinding) => void;
}) {
  const groups = findingGroups(findings);
  const total = groups.reduce((n, g) => n + g.findings.length, 0);
  // Only a review that finished well can say it found nothing; a stopped or failed one may have missed it.
  const empty = total === 0 && status.kind === 'done';

  return (
    <section aria-label="Agent review" className="flex flex-col gap-2">
      <header className="flex items-baseline gap-2">
        <h2 className="text-[13px] font-semibold text-ink">Review</h2>
        {total > 0 && (
          <span className="text-[12px] text-muted-soft tabular-nums">
            {total}
          </span>
        )}
      </header>
      <ReviewControls
        status={status}
        number={number}
        editedGuidelines={editedGuidelines}
        actions={actions}
      >
        {empty && <p className="text-[12px] text-muted-ink">No findings.</p>}
        {total === 0 && status.kind === 'running' && (
          <p className="text-[12px] text-muted-soft">No findings yet.</p>
        )}
        {groups.map(({level, findings: inLevel}) => (
          <div key={level} className="flex flex-col gap-px">
            <div className="flex items-center gap-1.5 pt-1 pb-0.5">
              <PLevelChip level={level} />
              <span className="font-mono text-[11px] text-muted-soft tabular-nums">
                {inLevel.length}
              </span>
            </div>
            <ul className="flex flex-col gap-px">
              {inLevel.map(f => (
                <li key={f.id}>
                  <FindingRow finding={f} onPick={() => onPick(f)} />
                </li>
              ))}
            </ul>
          </div>
        ))}
      </ReviewControls>
    </section>
  );
}

function FindingRow({
  finding: f,
  onPick,
}: {
  finding: ReviewFinding;
  onPick: () => void;
}) {
  const line =
    f.startLine === f.endLine
      ? `${f.startLine}`
      : `${f.startLine}–${f.endLine}`;

  return (
    <button
      type="button"
      title={`${f.title}\n${f.path}:${line}`}
      onClick={onPick}
      className="flex w-full cursor-pointer flex-col gap-0.5 rounded-(--radius-control) px-2 py-1.5 text-left transition-colors hover:bg-floor-hover"
    >
      <span
        className={cn(
          'line-clamp-2 text-[12px] leading-snug',
          !f.decision && 'text-ink',
          f.decision === 'added' && 'text-muted-ink',
          f.decision === 'dismissed' && 'text-muted-soft line-through',
        )}
      >
        {f.title}
      </span>
      <span className="flex min-w-0 items-center gap-1.5 text-[11px]">
        {/* The path gives way before the line, which is what the row points at. */}
        <span className="flex min-w-0 font-mono text-muted-soft">
          <span className="min-w-0 truncate">{shortPath(f.path)}</span>
          <span className="shrink-0">:{line}</span>
        </span>
        {f.decision && (
          <span
            className={cn(
              'ml-auto flex shrink-0 items-center gap-0.5',
              f.decision === 'added' ? 'text-success-ink' : 'text-muted-soft',
            )}
          >
            {f.decision === 'added' && <CheckIcon size={11} />}
            {f.decision === 'added' ? 'Approved' : 'Rejected'}
          </span>
        )}
      </span>
    </button>
  );
}

/**
 * Where the review is, with what can be done about it: the status line and its buttons, "Ran with edited guidelines"
 * after such a run, and the guidelines box once opened. The side panel shows it, with the findings as `children`, and
 * Code review above its cards where the side is hidden. Its parent keys it by session, so the box closes, and forgets
 * its text, on another PR. A finished review's Run again with guidelines, and its box, come after the findings.
 */
export function ReviewControls({
  status,
  number,
  editedGuidelines = false,
  actions,
  children,
}: {
  status: ReviewPanelStatus;
  number: number;
  /** The last run used guidelines edited for it rather than the saved ones. */
  editedGuidelines?: boolean;
  actions?: ReviewPanelActions;
  children?: ReactNode;
}) {
  const [boxOpen, setBoxOpen] = useState(false);
  const mode = guidelinesBoxMode(status);
  const saved = actions?.guidelines;
  const atEnd = status.kind === 'done';

  const box = actions && saved && mode && boxOpen && (
    <GuidelinesBox
      saved={saved}
      mode={mode}
      busy={actions.busy}
      onRun={async guidelines => {
        if (await actions.retryReview({guidelines})) setBoxOpen(false);
      }}
      onSave={actions.saveGuidelines}
      onCancel={() => setBoxOpen(false)}
    />
  );

  return (
    <>
      <StatusLine
        status={status}
        number={number}
        actions={actions}
        boxOpen={boxOpen}
        onOpenBox={() => setBoxOpen(true)}
      />
      {editedGuidelines && mode === 'rerun' && (
        <p className="text-[11px] text-muted-soft">
          Ran with edited guidelines
        </p>
      )}
      {!atEnd && box}
      {children}
      {atEnd &&
        (boxOpen
          ? box
          : saved && (
              <div>
                <Button
                  variant="outline"
                  size="sm"
                  disabled={actions.busy}
                  onClick={() => setBoxOpen(true)}
                >
                  Run again with guidelines…
                </Button>
              </div>
            ))}
    </>
  );
}

/**
 * One line on where the review is, with Run again or Retry when it didn’t finish, Resume when it never started, and
 * Start review when Settings keeps it from starting by itself. A review that stopped, failed or never started can
 * also be run with guidelines edited for that run, in the box under the line (a finished one's comes after its
 * findings, see `ReviewControls`).
 */
function StatusLine({
  status,
  number,
  actions,
  boxOpen,
  onOpenBox,
}: {
  status: ReviewPanelStatus;
  number: number;
  actions?: ReviewPanelActions;
  boxOpen: boolean;
  onOpenBox: () => void;
}) {
  // The box, once open, takes the place of the line's buttons.
  const buttons = boxOpen ? undefined : actions;
  // Offered once the saved guidelines are known, so the box never starts from text that only hadn't loaded.
  const withGuidelines = (label: string) =>
    buttons?.guidelines && (
      <Button
        variant="outline"
        size="sm"
        disabled={buttons.busy}
        onClick={onOpenBox}
      >
        {label}
      </Button>
    );

  switch (status.kind) {
    case 'fetching':
      return <Busy>Fetching #{number}…</Busy>;
    case 'checkout':
      return <Busy>Waiting for the checkout</Busy>;
    case 'checkout-failed':
      return (
        <Line>
          Starts once #{number} is checked out. Retry is in the header.
        </Line>
      );
    case 'starting':
      return <Busy>Starting the review…</Busy>;
    case 'running':
      return (
        <div className="flex min-w-0 flex-col gap-0.5">
          <Busy>Reviewing…</Busy>
          {status.activity && (
            <span
              className="truncate pl-[22px] font-mono text-[11px] text-muted-soft"
              title={status.activity}
            >
              {status.activity}
            </span>
          )}
        </div>
      );
    case 'done':
      return (
        <div className="flex flex-col items-start gap-1">
          <p className="flex items-center gap-2 text-[12px] text-muted-ink">
            <CheckIcon size={14} className="shrink-0 text-success-ink" />
            Done
          </p>
        </div>
      );
    case 'stopped':
      return (
        <Problem
          text={`Stopped${status.reason ? `: ${status.reason}` : ''}`}
          action={
            buttons && (
              <Button
                variant="outline"
                size="sm"
                disabled={buttons.busy}
                title="Starts the review again; its findings so far are replaced"
                onClick={() => void buttons.retryReview()}
              >
                <RefreshCwIcon />
                Run again
              </Button>
            )
          }
          more={withGuidelines('Run again with guidelines…')}
        />
      );
    case 'failed':
      return (
        <Problem
          text={`Failed: ${status.reason}`}
          action={
            buttons && (
              <Button
                variant="outline"
                size="sm"
                disabled={buttons.busy}
                title="Starts the review again; its findings so far are replaced"
                onClick={() => void buttons.retryReview()}
              >
                <RefreshCwIcon />
                Retry
              </Button>
            )
          }
          more={withGuidelines('Run again with guidelines…')}
        />
      );
    case 'off':
      return (
        <div className="flex flex-col items-start gap-2">
          <Line>Not started.</Line>
          {buttons && (
            <div className="flex flex-wrap items-center gap-3">
              <Button
                variant="outline"
                size="sm"
                disabled={buttons.busy}
                title="Reviews the PR with your saved guidelines"
                onClick={() => void buttons.retryReview()}
              >
                <PlayIcon />
                Start review
              </Button>
              {withGuidelines('With guidelines…')}
            </div>
          )}
        </div>
      );
    case 'idle':
      return (
        <div className="flex flex-wrap items-center gap-2">
          <Line>#{number} hasn’t been reviewed yet.</Line>
          {actions && (
            <Button
              variant="outline"
              size="sm"
              disabled={actions.busy}
              onClick={actions.resume}
            >
              <PlayIcon />
              Resume
            </Button>
          )}
        </div>
      );
  }
}

function Busy({children}: {children: ReactNode}) {
  return (
    <p className="flex items-center gap-2 text-[12px] text-muted-ink">
      <SpinnerIcon size={14} />
      {children}
    </p>
  );
}

function Line({children}: {children: ReactNode}) {
  return <p className="text-[12px] text-muted-ink">{children}</p>;
}

function Problem({
  text,
  action,
  more,
}: {
  text: string;
  action?: ReactNode;
  /** Under the action: Run again with guidelines. */
  more?: ReactNode;
}) {
  return (
    <div className="flex flex-col items-start gap-2">
      <p className="flex min-w-0 items-start gap-2 text-[12px] text-error-ink">
        <AlertCircleIcon size={14} className="mt-px shrink-0" />
        <span className="min-w-0 break-words">{text}</span>
      </p>
      {(action || more) && (
        <div className="flex flex-wrap items-center gap-3">
          {action}
          {more}
        </div>
      )}
    </div>
  );
}

/** A path's file name with its folder (`sim/index.ts`): enough to tell files of the same name apart. */
const shortPath = (path: string) => path.split('/').slice(-2).join('/');
