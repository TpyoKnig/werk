import type {PrReviewSession} from '@n8n-werk/protocol/host-api/pr-review';
import type {Project} from '@n8n-werk/protocol/host-api/types';
import {
  CheckIcon,
  ExternalLinkIcon,
  GitForkIcon,
  GitPullRequestIcon,
  PlayIcon,
  RefreshCwIcon,
} from 'lucide-react';
import {type ReactNode, useCallback, useEffect, useState} from 'react';

import {SpinnerIcon} from '@/components/icons';
import {Button} from '@/components/ui/button';
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from '@/components/ui/dialog';
import {Tabs, TabsList, TabsTrigger} from '@/components/ui/tabs';
import {MODE_TAB} from '@/features/changes/guide-view';
import {DiffViewer} from '@/features/changes/lazy-viewers';
import {useSettings} from '@/features/settings/use-settings';
import {cachedWorktreeStatus} from '@/features/sidebar/use-worktree-status';
import {host} from '@/lib/host';

import {CodeReviewBadge, CodeReviewTab} from './code-review-tab';
import type {DiagramPlace} from './diagram';
import {DiagramBadge, DiagramTab} from './diagram-tab';
import {OverviewTab} from './overview-tab';
import {PrList} from './pr-list';
import {
  canResume,
  checkoutProblem,
  type Guidelines,
  type PrHead,
  type PrTab,
  prTab,
  savedGuidelines,
  slotView,
} from './pr-review-logic';
import {type ShownPr, usePrReview, usePrSessionReview} from './use-pr-review';

/** Settings' switches for what a PR review starts by itself; on until the settings load, as they are by default. */
interface AutoRuns {
  review: boolean;
  diagram: boolean;
}

/**
 * Settings' switches, and the saved guidelines the Code review box starts from: the settings' for every repo, the
 * session's project's for its repo.
 */
function useReviewSettings(project: Project | undefined): {
  auto: AutoRuns;
  /** Null while the settings load, or with the project gone. */
  guidelines: Guidelines | null;
} {
  const settings = useSettings();

  return {
    auto: {
      review: settings?.prAutoReview ?? true,
      diagram: settings?.prAutoDiagram ?? true,
    },
    guidelines: savedGuidelines(settings, project),
  };
}

/** How many files `gh pr view --json files` gives at most. */
const GITHUB_FILES_CAP = 100;

/** The project picked here last, kept while the app runs. */
let lastProject: string | null = null;

/** Whether a project can have PRs to review: its first folder is a git repository on this computer, as far as known. */
const reviewable = (p: Project) =>
  p.sources[0]?.kind === 'folder' &&
  cachedWorktreeStatus(p.id, 'local')?.git !== false;

/**
 * PR Review mode: the project's open PRs on the left and the one picked on the right: its overview (what GitHub says,
 * its description first), its diagram, and to review its code (each file's
 * note, the diff). Picking a PR shows it at once and starts its review session, the diagram's run with it; Code review
 * shows GitHub's files and patches until the PR is fetched, then each diff from git as it loads, while its files are
 * checked out in the background.
 */
export function PrReviewPage({
  projectId: defaultProjectId,
  projects,
}: {
  /** The project to start on: the current one. */
  projectId: string | null;
  /** The projects that can be picked instead. */
  projects: readonly Project[];
}) {
  const [picked, setPicked] = useState<string | null>(lastProject);
  const projectId =
    (picked && projects.some(p => p.id === picked) ? picked : null) ??
    defaultProjectId ??
    projects.find(reviewable)?.id ??
    null;

  const pick = (id: string) => {
    lastProject = id;
    setPicked(id);
  };

  const choices = projects.filter(p => p.id === projectId || reviewable(p));

  // Whether the project has git at all: without it there are no PRs, and the list says why.
  const [git, setGit] = useState<{projectId: string; git: boolean} | null>(
    null,
  );

  useEffect(() => {
    if (!projectId) return;
    let live = true;
    host
      .getWorktreeStatus(projectId, 'local')
      .then(s => live && setGit({projectId, git: s.git}))
      .catch(() => {});

    return () => {
      live = false;
    };
  }, [projectId]);

  const noRepo = git?.projectId === projectId && !git.git;

  const pr = usePrReview(projectId);
  const {active, shown} = pr;
  const data = usePrSessionReview(
    active,
    shown?.details,
    shown ? {files: shown.patches, loaded: shown.patchesLoaded} : undefined,
  );

  const starting = isStarting(shown, pr.opening, active);

  const {auto, guidelines} = useReviewSettings(
    projects.find(p => p.id === (active?.projectId ?? projectId)),
  );

  // Code review's editor loads once its files are known, while Overview is read, rather than on its first open.
  const hasFiles = data.changes.length > 0;
  useEffect(() => {
    if (hasFiles) DiffViewer.preload();
  }, [hasFiles]);

  const shownNumber = shown?.number ?? null;
  const [tab, setTab] = useState<{number: number | null; tab: PrTab}>({
    number: null,
    tab: 'overview',
  });

  const [focus, setFocus] = useState<{
    number: number | null;
    path: string;
  } | null>(null);

  // A file picked for another PR doesn't carry over.
  const focusPath = focus && focus.number === shownNumber ? focus.path : null;

  // Another PR starts on Overview.
  const shownTab = tab.number === shownNumber ? tab.tab : 'overview';

  const showTab = (next: PrTab) => setTab({number: shownNumber, tab: next});

  // Done, from the header or after Submit: comments not yet sent go with the review, so it asks before dropping them.
  // The question is about the session shown when it was asked; another PR shown meanwhile closes it unanswered.
  const unsent = data.review.comments.length;
  const [askDone, setAskDone] = useState<string | null>(null);
  const shownId = active?.threadId ?? null;
  if (askDone !== null && askDone !== shownId) setAskDone(null);

  // Each session's place in its diagram (view, flow, step), so leaving the Diagram tab and coming back keeps it.
  const [diagramPlaces, setDiagramPlaces] = useState<
    Record<string, DiagramPlace>
  >({});

  const keepDiagramPlace = useCallback(
    (place: DiagramPlace) => {
      if (!shownId) return;
      setDiagramPlaces(m => {
        const old = m[shownId];

        return old &&
          old.key === place.key &&
          old.mode === place.mode &&
          old.flow === place.flow &&
          old.step === place.step
          ? m
          : {...m, [shownId]: place};
      });
    },
    [shownId],
  );

  /** Closes a session; its place in its diagram goes with it. */
  const close = (id: string) => {
    setDiagramPlaces(m => {
      if (!(id in m)) return m;
      const {[id]: _gone, ...rest} = m;

      return rest;
    });

    void pr.close(id);
  };

  const done = () => {
    if (!shownId) return;
    if (unsent > 0) setAskDone(shownId);
    else close(shownId);
  };

  return (
    <div className="flex h-full min-h-0 text-[14px] text-ink">
      <PrList
        projects={choices}
        projectId={projectId}
        onProject={pick}
        noRepo={noRepo}
        prs={pr.prs}
        sessions={pr.sessions}
        activeNumber={shownNumber}
        opening={pr.opening}
        onOpen={n => void pr.open(n)}
        onReload={pr.reloadPrs}
      />
      <div className="flex min-w-0 flex-1 flex-col">
        {shown ? (
          <>
            <Header
              shown={shown}
              session={active}
              pr={pr}
              data={data}
              starting={starting}
              auto={auto}
              onDone={done}
            />
            <DoneDialog
              open={askDone !== null && askDone === shownId}
              onOpenChange={open => !open && setAskDone(null)}
              unsent={unsent}
              onClose={() => askDone && close(askDone)}
            />
            <div className="flex shrink-0 items-center gap-2 px-6 pb-3">
              <Tabs
                value={shownTab}
                onValueChange={v => showTab(prTab(String(v)))}
              >
                <TabsList className="rounded-(--radius-control) border border-hairline bg-floor p-0.5 text-[12px] group-data-horizontal/tabs:h-[30px]">
                  <TabsTrigger value="overview" className={MODE_TAB}>
                    Overview
                  </TabsTrigger>
                  <TabsTrigger value="diagram" className={MODE_TAB}>
                    Diagram
                    <DiagramBadge
                      data={data}
                      headSha={active?.pr.headSha ?? ''}
                    />
                  </TabsTrigger>
                  <TabsTrigger value="code-review" className={MODE_TAB}>
                    Code review
                    <CodeReviewBadge data={data} />
                  </TabsTrigger>
                </TabsList>
              </Tabs>
            </div>
            <TabContent
              tab={shownTab}
              shown={shown}
              session={active}
              starting={starting}
              auto={auto}
              guidelines={guidelines}
              pr={pr}
              data={data}
              focusPath={focusPath}
              diagramPlace={shownId ? diagramPlaces[shownId] : undefined}
              onDiagramPlace={keepDiagramPlace}
              onOpenFile={path => {
                setFocus({number: shownNumber, path});
                showTab('code-review');
              }}
              onDone={done}
            />
          </>
        ) : (
          <Nothing />
        )}
      </div>
    </div>
  );
}

/**
 * Whether the shown PR's session is being made, its files are being checked out, or its runs are starting: what it
 * hasn't made yet is on its way.
 */
function isStarting(
  shown: ShownPr | null,
  opening: number | null,
  session: PrReviewSession | null,
): boolean {
  if (!shown) return false;

  return opening === shown.number || session?.stage === 'fetched';
}

/** The tab shown for the picked PR. */
function TabContent({
  tab,
  shown,
  session,
  starting,
  auto,
  guidelines,
  pr,
  data,
  focusPath,
  diagramPlace,
  onDiagramPlace,
  onOpenFile,
  onDone,
}: {
  tab: PrTab;
  shown: ShownPr;
  /** Null while it's being made. */
  session: PrReviewSession | null;
  starting: boolean;
  auto: AutoRuns;
  /** The saved guidelines, which the Code review box starts from; null while they load. */
  guidelines: Guidelines | null;
  pr: ReturnType<typeof usePrReview>;
  data: ReturnType<typeof usePrSessionReview>;
  focusPath: string | null;
  diagramPlace: DiagramPlace | undefined;
  onDiagramPlace: (place: DiagramPlace) => void;
  /** Shows a file in Code review. */
  onOpenFile: (path: string) => void;
  onDone: () => void;
}) {
  if (tab === 'diagram')
    return (
      // The diagram fills the tab: it pans and zooms inside its own frame rather than growing the page.
      <div className="flex min-h-0 flex-1 flex-col overflow-y-auto px-6 pt-2 pb-6">
        <DiagramTab
          session={session}
          starting={starting}
          autoDiagram={auto.diagram}
          data={data}
          onRetry={() => void pr.retryDiagram()}
          retrying={pr.busy === 'retry-diagram'}
          busy={pr.busy !== null}
          onShowFile={onOpenFile}
          place={diagramPlace}
          onPlace={onDiagramPlace}
        />
      </div>
    );

  if (tab === 'code-review')
    return (
      // Its file list and its diff scroll on their own.
      <CodeReviewTab
        session={session}
        starting={starting}
        autoReview={auto.review}
        head={shown.head}
        data={data}
        focusPath={focusPath}
        newHead={pr.newHead}
        actions={{
          busy: pr.busy !== null,
          resume: () => void pr.resume(),
          retryReview: pr.retryReview,
          guidelines,
          saveGuidelines: pr.saveGuidelines,
        }}
        onDone={onDone}
      />
    );

  return (
    <div className="min-h-0 flex-1 overflow-y-auto px-6 pt-2">
      <div className="mx-auto max-w-[920px]">
        <OverviewTab
          head={shown.head}
          // The worktree's list once it's in: GitHub's stops at 100 files.
          files={
            data.filesLoaded ? data.changes : (shown.details?.files ?? null)
          }
          capped={
            !data.filesLoaded &&
            (shown.details?.files.length ?? 0) >= GITHUB_FILES_CAP
          }
          // The session has the description when GitHub's details couldn't be read.
          error={shown.head.body === undefined ? shown.detailsError : null}
          onRetry={shown.reloadDetails}
        />
      </div>
    </div>
  );
}

/**
 * The picked PR: its number, title and author, its branches, whether it's a draft or from a fork, and what can be done
 * with the session: Update, Resume and Regenerate, each in one place for every tab. It shows from the click on, from the
 * list's item, before the session is made.
 */
function Header({
  shown,
  session,
  pr,
  data,
  starting,
  auto,
  onDone,
}: {
  shown: ShownPr;
  /** Null while it's being made. */
  session: PrReviewSession | null;
  pr: ReturnType<typeof usePrReview>;
  data: ReturnType<typeof usePrSessionReview>;
  /** The session is being made or its runs are starting. */
  starting: boolean;
  auto: AutoRuns;
  /** Closes the review, asking first when comments would be lost. */
  onDone: () => void;
}) {
  const details: PrHead = shown.head;

  return (
    <header className="flex shrink-0 flex-col gap-2 px-6 pt-4 pb-3">
      <div className="flex items-start gap-3">
        <div className="flex min-w-0 flex-1 flex-col gap-1">
          <h1 className="flex min-w-0 items-baseline gap-2 text-[18px] font-semibold">
            <span className="shrink-0 text-muted-soft tabular-nums">
              #{details.number}
            </span>
            <span className="min-w-0 truncate" title={details.title}>
              {details.title}
            </span>
          </h1>
          <div className="flex flex-wrap items-center gap-x-3 gap-y-1 text-[13px] text-muted-ink">
            {details.author && <span>@{details.author}</span>}
            {details.headRefName && (
              <span className="font-mono text-[12px]">
                {details.headRefName} → {details.baseRefName}
              </span>
            )}
            {details.isDraft && (
              <span className="inline-flex items-center rounded-full border border-hairline px-1.5 text-[11px]">
                Draft
              </span>
            )}
            {details.isFork && (
              <span
                className="inline-flex items-center gap-1 rounded-full border border-hairline px-1.5 text-[11px] text-warning-ink"
                title="From a fork: none of its code runs here, and its review can't run commands."
              >
                <GitForkIcon size={11} />
                Fork
              </span>
            )}
            {details.url && (
              <a
                href={details.url}
                target="_blank"
                rel="noreferrer"
                className="inline-flex items-center gap-1 hover:text-ink"
              >
                GitHub
                <ExternalLinkIcon size={12} />
              </a>
            )}
            {!session && pr.opening === shown.number && (
              <span className="inline-flex items-center gap-1.5 text-[12px]">
                <SpinnerIcon size={12} />
                Fetching #{shown.number}…
              </span>
            )}
            {session?.stage === 'fetched' && (
              <span className="inline-flex items-center gap-1.5 text-[12px]">
                <SpinnerIcon size={12} />
                Analysing in the background…
              </span>
            )}
          </div>
        </div>
        <Button
          variant="outline"
          size="sm"
          disabled={pr.busy !== null || !session}
          onClick={onDone}
          title={
            session?.stage === 'fetched'
              ? 'Close this review: its checkout stops, and its worktree and everything made for it go'
              : 'Close this review: its worktree and everything made for it go'
          }
        >
          {pr.busy === 'close' ? <SpinnerIcon size={14} /> : <CheckIcon />}
          Done
        </Button>
      </div>
      <SessionBanners
        session={session}
        pr={pr}
        data={data}
        starting={starting}
        auto={auto}
      />
    </header>
  );
}

/**
 * What needs doing about the session, above every tab: it couldn't be opened, GitHub has new commits (Update), some of
 * it didn't finish (Resume), or some of it is stale (Regenerate).
 */
function SessionBanners({
  session,
  pr,
  data,
  starting,
  auto,
}: {
  /** Null while it's being made. */
  session: PrReviewSession | null;
  pr: ReturnType<typeof usePrReview>;
  data: ReturnType<typeof usePrSessionReview>;
  /** The session is being made or its runs are starting. */
  starting: boolean;
  /** What Resume may start: the host leaves out what Settings switched off. */
  auto: AutoRuns;
}) {
  const {review} = data;
  const headSha = session?.pr.headSha ?? '';
  const diagram = slotView(review.prSlots?.diagram, headSha);
  const stale = review.guideStale || review.findingsStale || diagram.stale;
  // The runs Regenerate would start again are still going; the host refuses it until they finish.
  const working =
    review.generating ||
    review.agentReview?.status === 'running' ||
    diagram.state === 'working';

  return (
    <>
      {pr.openError && pr.opening === null && !session && (
        <Banner text={pr.openError} />
      )}
      <NewCommits session={session} pr={pr} />
      <CheckoutFailed session={session} pr={pr} />
      {session &&
        !starting &&
        (session.stage ?? 'ready') === 'ready' &&
        canResume(review, headSha, auto) && (
          <Banner
            text="Some of this review didn’t finish. Nothing restarts by itself."
            action={
              <Button
                variant="outline"
                size="sm"
                disabled={pr.busy !== null}
                onClick={() => void pr.resume()}
              >
                {pr.busy === 'resume' ? (
                  <SpinnerIcon size={14} />
                ) : (
                  <PlayIcon />
                )}
                Resume
              </Button>
            }
          />
        )}
      {stale && (
        <Banner
          text={
            working
              ? 'Stale: made for an older head of this PR. Regenerate once the runs finish.'
              : 'Stale: made for an older head of this PR.'
          }
          action={
            <Button
              variant="outline"
              size="sm"
              disabled={pr.busy !== null || working}
              onClick={() => void pr.regenerate()}
            >
              {pr.busy === 'regenerate' ? (
                <SpinnerIcon size={14} />
              ) : (
                <RefreshCwIcon />
              )}
              Regenerate
            </Button>
          }
        />
      )}
    </>
  );
}

/**
 * GitHub has commits past the session's head: Update fetches them (Submit waits for it). Not while the session's files
 * are being checked out: the host refuses Update then.
 */
function NewCommits({
  session,
  pr,
}: {
  session: PrReviewSession | null;
  pr: ReturnType<typeof usePrReview>;
}) {
  if (!pr.newHead || session?.stage === 'fetched') return null;

  return (
    <Banner
      text="New commits on this PR."
      action={
        <Button
          variant="outline"
          size="sm"
          disabled={pr.busy !== null}
          onClick={() => void pr.update()}
        >
          {pr.busy === 'update' ? <SpinnerIcon size={14} /> : <RefreshCwIcon />}
          Update
        </Button>
      }
    />
  );
}

/** The session's files couldn't be checked out: why, and Retry, which checks them out again (Resume, on the host). */
function CheckoutFailed({
  session,
  pr,
}: {
  session: PrReviewSession | null;
  pr: ReturnType<typeof usePrReview>;
}) {
  const why = session && checkoutProblem(session);
  if (!session || !why) return null;

  return (
    <Banner
      text={`Couldn’t check out #${session.pr.number}: ${why} The diff and comments work; the agent review, the file notes and the diagram wait for it.`}
      action={
        <Button
          variant="outline"
          size="sm"
          disabled={pr.busy !== null}
          onClick={() => void pr.resume()}
        >
          {pr.busy === 'resume' ? <SpinnerIcon size={14} /> : <RefreshCwIcon />}
          Retry
        </Button>
      }
    />
  );
}

/** Asks before Done drops comments that weren't sent. */
function DoneDialog({
  open,
  onOpenChange,
  unsent,
  onClose,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  unsent: number;
  onClose: () => void;
}) {
  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="sm:max-w-md">
        <DialogHeader>
          <DialogTitle>Close this review?</DialogTitle>
          <DialogDescription>
            Discard {unsent} unsubmitted comment{unsent === 1 ? '' : 's'} and
            close this review?
          </DialogDescription>
        </DialogHeader>
        <DialogFooter>
          <Button variant="outline" onClick={() => onOpenChange(false)}>
            Cancel
          </Button>
          <Button
            variant="destructive"
            onClick={() => {
              onOpenChange(false);
              onClose();
            }}
          >
            Discard and close
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}

function Banner({text, action}: {text: string; action?: ReactNode}) {
  return (
    <div className="flex items-center gap-3 rounded-(--radius-control) border border-hairline bg-surface-card px-3 py-2 text-[13px]">
      <span className="min-w-0 flex-1 text-muted-ink">{text}</span>
      {action}
    </div>
  );
}

/** The right side before a PR is picked. */
function Nothing() {
  return (
    <div className="flex flex-1 flex-col items-center justify-center gap-2 px-6 text-center text-muted-ink">
      <GitPullRequestIcon size={20} strokeWidth={1.5} />
      <span className="text-[14px] font-medium text-ink">
        Pick a pull request
      </span>
      <span className="max-w-[48ch] text-[12px]">
        It opens in a worktree of its own, and file notes, a review and a
        diagram of it start in the background.
      </span>
    </div>
  );
}
