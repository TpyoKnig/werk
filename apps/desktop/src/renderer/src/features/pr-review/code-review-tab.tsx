import type {PrReviewSession} from '@n8n-werk/protocol/host-api/pr-review';
import {P_LEVELS} from '@n8n-werk/protocol/host-api/pr-review';
import type {ReviewFinding} from '@n8n-werk/protocol/host-api/review';
import type {BranchPr} from '@n8n-werk/protocol/host-api/types';
import {CheckCheckIcon, ChevronDownIcon, FileDiffIcon} from 'lucide-react';
import {
  type RefObject,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
} from 'react';

import {SpinnerIcon} from '@/components/icons';
import {Button} from '@/components/ui/button';
import {anchor, findingAnchor} from '@/features/changes/anchors';
import {
  ACTIONS,
  FileCard,
  GroupSeparator,
  IN_GROUP,
  ReviewMenu,
  TOOLBAR_HEIGHT_VAR,
} from '@/features/changes/changes-page';
import {DiffLayoutToggle} from '@/features/changes/diff-layout';
import {findingNotes} from '@/features/changes/finding-notes';
import type {RevealLines} from '@/features/changes/reveal-lines';
import {useDiffLayout} from '@/features/changes/use-diff-layout';
import {useDiffMounts} from '@/features/changes/use-diff-mounts';
import {lineStats} from '@/features/changes/use-file-diffs';
import {useStableCallback} from '@/lib/hooks';
import {host} from '@/lib/host';
import {cn} from '@/lib/utils';

import {FileTreeList} from './file-tree-view';
import {PLevelChip} from './p-level';
import {cardParts, cardView, patchLabels} from './pr-patch';
import {
  codeReviewWait,
  diffTimeouts,
  isPLevel,
  isRejectedReview,
  levelCounts,
  orderedFiles,
  reviewPanelStatus,
  type PLevel,
  type PrHead,
  submitBlock,
  submittable,
  guideView,
  guidelinesBoxMode,
  type ReviewPanelStatus,
  toPostComments,
  undecided,
} from './pr-review-logic';
import {
  ReviewControls,
  ReviewPanel,
  type ReviewPanelActions,
} from './review-panel';
import type {PrSessionReview} from './use-pr-review';

const LEVELS: PLevel[] = ['P0', 'P1', 'P2', 'P3'];
const NO_COMMENTS: [] = [];
const NO_DRAFTS: [] = [];

const FINDING_WORDS = {
  add: 'Approve',
  dismiss: 'Reject',
  added: 'Approved',
  dismissed: 'Rejected',
};

/** The Code review tab's badge: a spinner while the agent review runs, then how many findings it has. */
export function CodeReviewBadge({data}: {data: PrSessionReview}) {
  const {agentReview, findings} = data.review;

  if (agentReview?.status === 'running')
    return <SpinnerIcon size={12} aria-label="Reviewing" />;
  if (!agentReview) return null;
  const counts = levelCounts(findings?.findings ?? []);
  const total = Object.values(counts).reduce((a, b) => a + b, 0);

  return (
    <span
      className="font-mono text-[11px] text-muted-soft tabular-nums"
      title={LEVELS.filter(l => counts[l] > 0)
        .map(l => `${counts[l]} ${P_LEVELS[l].label.toLowerCase()}`)
        .join(', ')}
    >
      {total}
    </span>
  );
}

/**
 * The Code review tab: the agent review down the side (where it is and its findings by level, each a link to
 * its line) above the PR's files as a folder tree, and its diff, file by file in the guide's order with the note on each card, and the agent's findings on their lines to
 * approve (they become pending comments) or reject. Submit posts the review to GitHub for the head shown; comments made
 * on an older head wait for a re-confirm. `focusPath` is a file picked elsewhere, such as in the diagram. Nothing waits
 * on the guide: until it's made, files are in their own order and have no notes.
 *
 * It shows from the click on: GitHub's files and each one's patch, read-only, until the PR is fetched; then each file's
 * diff from git, in the same card, as soon as it loads. Commenting and Submit need git's diff, so they open with the
 * session, once the PR is fetched; findings come once its files are checked out and the agent review starts.
 */
export function CodeReviewTab({
  session,
  starting,
  autoReview,
  head,
  data,
  focusPath,
  newHead,
  actions,
  onDone,
}: {
  /** Null while the session is being made. */
  session: PrReviewSession | null;
  /** The session's runs are starting: no review yet means it's on its way. */
  starting: boolean;
  /** Settings' Start the review automatically: off, a review never run waits for Start review. */
  autoReview: boolean;
  head: PrHead;
  data: PrSessionReview;
  focusPath: string | null;
  /** GitHub's head when it moved past the session's: Submit waits for Update. */
  newHead?: string | null;
  /** Resume and Retry for a review that didn't finish, Start review, and the guidelines box. */
  actions?: ReviewPanelActions;
  /** Ends the review, asking first when comments would be lost. */
  onDone: () => void;
}) {
  const {
    review,
    changes,
    diffs,
    filesKnown,
    diffsAsked,
    retryDiff,
    patches,
    patchesLoaded,
  } = data;

  const wait = codeReviewWait(filesKnown, changes);
  const pr = head;
  const headSha = session?.pr.headSha ?? '';
  const late = useLateDiffs(diffsAsked, diffs);
  const findings = useMemo(
    () => review.findings?.findings ?? [],
    [review.findings],
  );

  const counts = levelCounts(findings);
  const [level, setLevel] = useState<PLevel | undefined>(undefined);
  const toApprove = undecided(findings, level);
  const {held} = submittable(review.comments, headSha);
  const heldIds = new Set(held.map(c => c.id));
  const blocked = submitBlock(
    headSha,
    newHead ?? session?.latestHeadSha ?? undefined,
  );

  const [diffLayout, setDiffLayout] = useDiffLayout();
  const mounts = useDiffMounts(diffLayout === 'split');

  const files = orderedFiles(changes, review.guide?.steps);
  const branchPr: BranchPr = {
    number: pr.number,
    title: pr.title,
    url: pr.url,
    state: 'open',
  };

  // Files folded (true) or opened (false) by hand; otherwise a file is open until it's marked viewed.
  const [folds, setFolds] = useState<Map<string, boolean>>(() => new Map());
  const isOpen = (path: string) =>
    folds.has(path)
      ? !folds.get(path)
      : !review.viewed.has(path) || review.drafts.some(d => d.path === path);

  const reconfirm = (id: string) => review.reconfirmComment(id, headSha);

  const scrollerRef = useRef<HTMLDivElement>(null);
  const pageRef = useRef<HTMLDivElement>(null);
  const toolbarRef = useRef<HTMLDivElement>(null);
  const scrollToCard = useCardScroll(scrollerRef, pageRef);

  // Stuck file headers sit under the toolbar, whose height changes when its controls wrap.
  useLayoutEffect(() => {
    const page = pageRef.current;
    const toolbar = toolbarRef.current;
    if (!page || !toolbar) return;

    const sync = () => {
      const height = Math.floor(toolbar.getBoundingClientRect().height);
      if (height > 0) page.style.setProperty(TOOLBAR_HEIGHT_VAR, `${height}px`);
    };

    sync();
    const observer = new ResizeObserver(sync);
    observer.observe(toolbar);

    return () => observer.disconnect();
  }, []);

  // The file picked elsewhere, once its card shows.
  const focusListed =
    wait === null &&
    focusPath !== null &&
    changes.some(c => c.path === focusPath);

  useEffect(() => {
    if (!focusPath || !focusListed) return;
    scrollToCard(focusPath);
  }, [focusPath, focusListed, scrollToCard]);

  const commentNumbers = new Map(review.comments.map((c, i) => [c.id, i + 1]));
  const notes = guideView(review, starting || !session);

  const treeFiles = files.map(({change}) => ({
    path: change.path,
    ...lineStats(change, diffs.get(change.path)),
  }));

  const findingsByPath = new Map<string, number>();
  // A rejected finding isn't one to look at any more.
  for (const f of findings)
    if (isPLevel(f.severity) && f.decision !== 'dismissed')
      findingsByPath.set(f.path, (findingsByPath.get(f.path) ?? 0) + 1);

  // A finding picked in the side: its card opens, its level shows, and the view goes to its note under its lines.
  // The finding picked last: its card's diff unfolds the lines it's on, which may be unchanged ones it folded away.
  const [reveal, setReveal] = useState<(RevealLines & {path: string}) | null>(
    null,
  );

  const pickFinding = (f: ReviewFinding) => {
    if (level !== undefined && f.severity !== level) setLevel(undefined);
    setReveal(prev => ({
      path: f.path,
      startLine: f.startLine,
      endLine: f.endLine,
      seq: (prev?.seq ?? 0) + 1,
    }));

    if (!isOpen(f.path)) setFolds(prev => new Map(prev).set(f.path, false));
    scrollToCard(f.path, f.id);
  };

  const {
    key: sessionKey,
    status: panelStatus,
    editedGuidelines,
  } = reviewSide(session, review, starting, autoReview);

  return (
    <div className="@container/files flex min-h-0 flex-1">
      {/* Only where the tab is wide enough to keep the cards readable beside it (a container query, as the tab's width
          depends on the panes around it, not the window). */}
      <aside
        aria-label="Review and files"
        className="hidden w-[300px] shrink-0 flex-col gap-6 overflow-y-auto border-r border-hairline-soft pt-2 pr-3 pb-12 pl-6 @5xl/files:flex"
      >
        <ReviewPanel
          // Another PR's review: its guidelines box starts closed, from that PR's saved guidelines.
          key={sessionKey}
          status={panelStatus}
          number={pr.number}
          findings={findings}
          editedGuidelines={editedGuidelines}
          actions={actions}
          onPick={pickFinding}
        />
        {!wait && (
          <FileTreeList
            files={treeFiles}
            findings={findingsByPath}
            viewed={review.viewed}
            onPick={scrollToCard}
          />
        )}
      </aside>
      {/* No top padding on the scroller itself: the sticky toolbar would stop that far down and let the diff show
          through above it. */}
      <div
        ref={scrollerRef}
        className="min-h-0 min-w-0 flex-1 overflow-y-auto px-6"
      >
        <div className="mx-auto max-w-[920px] pt-2">
          <div
            ref={pageRef}
            className="min-h-full min-w-0 pb-12 text-[14px] text-ink"
          >
            {/* One muted line: Resume in the header starts it again. */}
            {notes?.kind === 'failed' && (
              <p className="pt-2 pb-2 text-[13px] text-muted-ink">
                The file notes weren’t made: {notes.reason}
              </p>
            )}
            <div
              ref={toolbarRef}
              className="sticky top-0 z-30 @container/toolbar flex min-w-0 flex-wrap items-center gap-2 bg-surface pt-2 pb-4"
            >
              <div
                role="tablist"
                aria-label="Finding level"
                className="flex h-[30px] items-center rounded-(--radius-control) border border-hairline bg-floor p-0.5 text-[12px]"
              >
                <LevelTab
                  selected={level === undefined}
                  onClick={() => setLevel(undefined)}
                  label="All"
                  count={findings.filter(f => isPLevel(f.severity)).length}
                />
                {LEVELS.map(l => (
                  <LevelTab
                    key={l}
                    selected={level === l}
                    onClick={() => setLevel(level === l ? undefined : l)}
                    label={P_LEVELS[l].label}
                    title={P_LEVELS[l].meaning}
                    count={counts[l]}
                  />
                ))}
              </div>
              <div className="ml-auto flex shrink-0 items-center gap-2">
                <DiffLayoutToggle
                  layout={diffLayout}
                  onChange={setDiffLayout}
                />
                <div className={ACTIONS}>
                  {!session ? (
                    <Button
                      variant="ghost"
                      size="sm"
                      className={IN_GROUP}
                      disabled
                      title="Comments and Submit open once the PR is fetched"
                    >
                      Review changes
                      <ChevronDownIcon size={14} />
                    </Button>
                  ) : (
                    <>
                      <Button
                        variant="ghost"
                        size="sm"
                        className={IN_GROUP}
                        disabled={toApprove.length === 0}
                        title={
                          level
                            ? `Approve every undecided “${P_LEVELS[level].label}” finding: each becomes a pending comment`
                            : 'Approve every undecided finding: each becomes a pending comment'
                        }
                        onClick={() =>
                          review.decideFindings(
                            toApprove.map(f => f.id),
                            'added',
                          )
                        }
                      >
                        <CheckCheckIcon size={14} />
                        Approve all ({toApprove.length})
                      </Button>
                      <GroupSeparator />
                      <ReviewMenu
                        key={review.threadId}
                        review={review}
                        grouped
                        running={false}
                        onSend={() => {}}
                        onSelect={c => scrollToCard(c.path)}
                        pr={branchPr}
                        githubOnly
                        reviewedHead={headSha || null}
                        branchView
                        held={held.length}
                        blocked={blocked}
                        toPost={comments => {
                          const {send} = submittable(comments, headSha);

                          return {
                            ...toPostComments(send, diffs),
                            sent: send.map(c => c.id),
                          };
                        }}
                        toPostInBody={comments => {
                          const {send} = submittable(comments, headSha);

                          return {
                            ...toPostComments(send, diffs, {allToBody: true}),
                            sent: send.map(c => c.id),
                          };
                        }}
                        isRejected={isRejectedReview}
                        isHeld={c => heldIds.has(c.id)}
                        onReconfirm={reconfirm}
                        onPostPrReview={input =>
                          host.postPrReview(session.threadId, input)
                        }
                        onDone={onDone}
                      />
                    </>
                  )}
                </div>
              </div>
            </div>

            {/* Beside the side panel, which says the same, it hides. */}
            <div className="@5xl/files:hidden">
              <SessionStatus
                key={sessionKey}
                session={session}
                number={pr.number}
                status={panelStatus}
                editedGuidelines={editedGuidelines}
                actions={actions}
              />
            </div>

            {held.length > 0 && (
              <div className="mb-4 flex items-center gap-3 rounded-(--radius-control) border border-hairline bg-surface-card px-3 py-2 text-[13px]">
                <span className="min-w-0 flex-1 text-muted-ink">
                  {held.length === 1
                    ? '1 comment was made on an older head and needs a re-check.'
                    : `${held.length} comments were made on an older head and need a re-check.`}{' '}
                  Re-confirm them in Review changes to send them with the
                  review.
                </span>
              </div>
            )}

            <div className="flex min-w-0 flex-col gap-4">
              {wait && <CodeReviewWait wait={wait} />}
              {!wait &&
                files.map(({change, note}) => {
                  const path = change.path;
                  // Git's diff once it's in, swapped in place; GitHub's patch, read-only, until then.
                  const view = cardView(diffs.get(path), patches.get(path), {
                    fetched: !!session,
                    patchesLoaded,
                  });

                  const {diff, failed, patch, waiting} = cardParts(
                    view,
                    change,
                  );

                  return (
                    <FileCard
                      key={path}
                      intro={note || undefined}
                      // A diff that failed shows why in the placeholder, with Retry, as one that took too long does.
                      diff={diff}
                      lineLabels={patch ? patchLabels(patch) : undefined}
                      readOnly={!!patch}
                      pending={
                        failed || late.has(path) ? (
                          <DiffLate
                            reason={failed?.error}
                            onRetry={() => retryDiff(path)}
                          />
                        ) : (
                          waiting
                        )
                      }
                      change={change}
                      sideBySide={diffLayout === 'split'}
                      viewed={review.viewed.has(path)}
                      open={isOpen(path)}
                      onToggleOpen={() =>
                        setFolds(prev => new Map(prev).set(path, isOpen(path)))
                      }
                      onToggleViewed={() => {
                        setFolds(prev => {
                          const next = new Map(prev);
                          next.delete(path);

                          return next;
                        });

                        review.toggleViewed(path);
                      }}
                      // On GitHub's patch the lines are only the hunks': comments and findings wait for git's diff.
                      comments={
                        patch
                          ? NO_COMMENTS
                          : review.comments.filter(c => c.path === path)
                      }
                      commentNumbers={commentNumbers}
                      reviewing={review.comments.length > 0}
                      drafts={
                        patch
                          ? NO_DRAFTS
                          : review.drafts.filter(d => d.path === path)
                      }
                      onStartDraft={d => review.startDraft(path, d)}
                      onChangeDraft={review.changeDraft}
                      onCancelDraft={review.cancelDraft}
                      onAddComment={review.addComment}
                      commentEdits={review.commentEdits}
                      onEditComment={review.updateComment}
                      mounts={mounts}
                      // GitHub's patch numbers only its hunks' lines: the finding's lines are the file's, so they wait for git's diff too.
                      reveal={
                        !patch && reveal?.path === path ? reveal : undefined
                      }
                      notes={
                        patch
                          ? undefined
                          : findingNotes(review, path, {
                              only: f =>
                                level === undefined || f.severity === level,
                              pill: f =>
                                isPLevel(f.severity) ? (
                                  <PLevelChip level={f.severity} />
                                ) : undefined,
                              words: FINDING_WORDS,
                            })
                      }
                      onDeleteComment={id => review.removeComment(id)}
                    />
                  );
                })}
            </div>
          </div>
        </div>
      </div>
    </div>
  );
}

/** How long a jump to a card keeps it in place while the cards above it load and grow. */
const ANCHOR_MS = 8000;
const USER_SCROLL = ['wheel', 'touchstart', 'pointerdown', 'keydown'] as const;

/**
 * Scrolls to a file's card, or to a finding's note under its lines (`findingId`) once the card's diff shows it, and
 * keeps it there while the content changes height (diffs above it loading), until the user scrolls or clicks in the
 * list, or `ANCHOR_MS` passes. Without it, a jump made on a fresh mount lands short once the diffs above finish
 * loading.
 */
function useCardScroll(
  scroller: RefObject<HTMLElement | null>,
  content: RefObject<HTMLElement | null>,
): (path: string, findingId?: string) => void {
  const stop = useRef<(() => void) | null>(null);

  useEffect(() => () => stop.current?.(), []);

  // One identity for the component's life, so the focus effect that calls it runs only when the focus changes.
  return useStableCallback((path: string, findingId?: string) => {
    stop.current?.();

    const go = () => {
      const note =
        findingId && document.getElementById(findingAnchor(findingId));

      if (note) note.scrollIntoView({block: 'center'});
      else
        document.getElementById(anchor(path))?.scrollIntoView({block: 'start'});
    };

    go();
    const sc = scroller.current;
    const el = content.current;
    if (!sc || !el) return;

    const observer = new ResizeObserver(go);

    let timer = 0;

    const end = () => {
      observer.disconnect();
      clearTimeout(timer);
      for (const type of USER_SCROLL) sc.removeEventListener(type, end);
      if (stop.current === end) stop.current = null;
    };

    observer.observe(el);
    timer = window.setTimeout(end, ANCHOR_MS);
    for (const type of USER_SCROLL)
      sc.addEventListener(type, end, {passive: true});
    stop.current = end;
  }) as (path: string, findingId?: string) => void;
}

/** The files whose diff is still missing well after it was asked for (see `diffTimeouts`); checked again when the next is due. */
function useLateDiffs(
  asked: ReadonlyMap<string, number>,
  diffs: ReadonlyMap<string, unknown>,
): Set<string> {
  const [now, setNow] = useState(() => Date.now());
  const {late, next} = diffTimeouts(asked, diffs, now);

  useEffect(() => {
    if (next === null) return;
    const timer = window.setTimeout(
      () => setNow(Date.now()),
      Math.max(0, next - Date.now()),
    );

    return () => clearTimeout(timer);
  }, [next]);

  return late;
}

/** A file's card when its diff took too long, or failed (`reason`). */
function DiffLate({reason, onRetry}: {reason?: string; onRetry: () => void}) {
  return (
    <span className="flex flex-col items-center gap-2">
      <span className="text-error-ink">Couldn’t load this diff.</span>
      {reason && <span className="max-w-[60ch]">{reason}</span>}
      <Button variant="outline" size="sm" onClick={onRetry}>
        Retry
      </Button>
    </span>
  );
}

/** Code review before it can show cards: the PR's files still loading, or no files at all. */
function CodeReviewWait({
  wait,
}: {
  wait: NonNullable<ReturnType<typeof codeReviewWait>>;
}) {
  const text =
    wait.kind === 'files'
      ? 'Loading the PR’s files…'
      : 'This PR changes no files.';

  return (
    <div className="flex flex-col items-center gap-2 rounded-(--radius-card) border border-dashed border-hairline py-16 text-center text-muted-ink">
      {wait.kind === 'none' ? (
        <FileDiffIcon size={24} strokeWidth={1.5} />
      ) : (
        <SpinnerIcon size={20} />
      )}
      <span className="text-[14px] font-medium text-ink">{text}</span>
    </div>
  );
}

/** Where the session is: the PR being fetched, its files being checked out (or failing to be), then its agent review. */
function SessionStatus({
  session,
  number,
  status,
  editedGuidelines,
  actions,
}: {
  session: PrReviewSession | null;
  number: number;
  status: ReviewPanelStatus;
  editedGuidelines: boolean;
  actions?: ReviewPanelActions;
}) {
  if (!session)
    return (
      <p className="mb-4 flex items-center gap-2 text-[13px] text-muted-ink">
        <SpinnerIcon size={12} />
        Fetching #{number}…
      </p>
    );

  if (session.stage === 'fetched')
    return (
      <p className="mb-4 flex items-center gap-2 text-[13px] text-muted-ink">
        <SpinnerIcon size={12} />
        The agent is analysing this PR in the background.
      </p>
    );

  // Why, with Retry, is in the header.
  if (session.stage === 'failed')
    return (
      <p className="mb-4 text-[13px] text-muted-ink">
        The agent review starts once #{number} is checked out.
      </p>
    );

  // What can be done about the review, as the side panel has it: Start review, Run again, the guidelines box, Resume.
  if (guidelinesBoxMode(status) || status.kind === 'idle')
    return (
      <div className="mb-4 flex flex-col items-start gap-2">
        <ReviewControls
          status={status}
          number={number}
          editedGuidelines={editedGuidelines}
          actions={actions}
        />
      </div>
    );

  return <ReviewStatus status={status} number={number} />;
}

/**
 * The agent review as both of its places show it (the side panel, or above the cards): where it is, whether its last
 * run used edited guidelines, and the session it's for, which keys them so the guidelines box starts afresh per PR.
 */
function reviewSide(
  session: PrReviewSession | null,
  review: PrSessionReview['review'],
  starting: boolean,
  autoReview: boolean,
): {key: string; status: ReviewPanelStatus; editedGuidelines: boolean} {
  return {
    key: session?.threadId ?? '',
    status: reviewPanelStatus(session, review, starting, autoReview),
    editedGuidelines: review.agentReview?.editedGuidelines === true,
  };
}

/** The agent review on its way: starting or running; the side panel's line says the rest. */
function ReviewStatus({
  status,
  number,
}: {
  status: ReviewPanelStatus;
  number: number;
}) {
  if (status.kind !== 'running' && status.kind !== 'starting') return null;

  return (
    <p className="mb-4 flex items-center gap-2 text-[13px] text-muted-ink">
      <SpinnerIcon size={12} />
      {status.kind === 'running'
        ? `Reviewing #${number}…`
        : `Starting the review of #${number}…`}{' '}
      Findings show on their lines as they come in.
    </p>
  );
}

function LevelTab({
  selected,
  onClick,
  label,
  title,
  count,
}: {
  selected: boolean;
  onClick: () => void;
  label: string;
  title?: string;
  count: number;
}) {
  return (
    <button
      type="button"
      role="tab"
      aria-selected={selected}
      title={title}
      onClick={onClick}
      className={cn(
        'flex h-full cursor-pointer items-center gap-1 rounded-[calc(var(--radius-control)-2px)] px-2 transition-colors',
        selected
          ? 'bg-surface font-medium text-ink shadow-(--shadow-card-edge) dark:bg-surface-strong'
          : 'text-muted-ink hover:bg-floor-hover hover:text-ink',
      )}
    >
      <span>{label}</span>
      <span className="font-mono text-[11px] text-muted-soft tabular-nums">
        {count}
      </span>
    </button>
  );
}
