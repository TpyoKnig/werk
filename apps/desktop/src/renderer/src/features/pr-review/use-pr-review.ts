import type {
  PrOverview,
  PrPatchFiles,
  PrRetryOptions,
  PrReviewSession,
} from '@n8n-werk/protocol/host-api/pr-review';
import type {
  DiffScope,
  PullRequestChoice,
} from '@n8n-werk/protocol/host-api/types';
import {useCallback, useEffect, useMemo, useRef, useState} from 'react';

import type {FileChange} from '@/features/changes/file-changes';
import type {LoadedDiff} from '@/features/changes/use-file-diffs';
import {type ReviewApi, useReview} from '@/features/changes/use-review';
import {sourceInput} from '@/features/projects/sources';
import {host} from '@/lib/host';
import {ipcErrorMessage} from '@/lib/ipc-error';
import {notify} from '@/lib/notify';

import {type PatchView, patchesFor, patchViews} from './pr-patch';
import {type Guidelines, type PrHead, prHead} from './pr-review-logic';
import {usePrDiffs} from './use-pr-diffs';

/** How often a shown session asks GitHub whether its PR's head moved. */
const CHECK_EVERY_MS = 60_000;

/**
 * The session shown last in each project, kept while the app runs so leaving the page and coming back shows it again.
 * Nothing is opened for it on return: showing it doesn't start any runs.
 */
const shownByProject = new Map<string, string>();

/** The PR shown on the right: from the click on, before its session is made. */
export interface ShownPr {
  number: number;
  /** What's known of it so far: the list's item, then GitHub's details, then the session's. */
  head: PrHead;
  /** GitHub's details and files, read without the worktree; null while they load or when they couldn't. */
  details: PrOverview | null;
  /** Why GitHub's details couldn't be read. */
  detailsError: string | null;
  /** Each file GitHub lists with its patch, and the head it read them at; null while they load or when they couldn't. */
  patches: PrPatchFiles | null;
  /** Whether GitHub's patches came back (or failed to). */
  patchesLoaded: boolean;
  /** Asks GitHub for the details again. */
  reloadDetails(): void;
}

export interface PrReviewApi {
  /** The open PRs of the project, in the host's order; null while loading. */
  prs: PullRequestChoice[] | null;
  /** The project's open review sessions, newest first. */
  sessions: PrReviewSession[];
  /** The PR shown on the right, with or without its session yet; null when none is picked. */
  shown: ShownPr | null;
  /** The shown PR's session; null when none is picked or while it's being made. */
  active: PrReviewSession | null;
  /** The PR being opened, until its session is ready and its runs have started. */
  opening: number | null;
  /** Why the last open failed. */
  openError: string | null;
  /** GitHub's head for the shown PR when it moved past the session's; null when it hasn't (or isn't known yet). */
  newHead: string | null;
  /** Update or Regenerate is on its way. */
  busy:
    | 'update'
    | 'regenerate'
    | 'retry'
    | 'retry-diagram'
    | 'resume'
    | 'close'
    | null;
  open(prNumber: number): Promise<void>;
  /** Fetches the PR's new head into the session; the results made so far stay, stale, until Regenerate. */
  update(): Promise<void>;
  /** Makes the guide, the agent review and the diagram again for the session's head. */
  regenerate(): Promise<void>;
  /** Makes only the diagram again for the session's head, after it failed. */
  retryDiagram(): Promise<void>;
  /**
   * Starts only the agent review for the session's head: again, after it ran (its findings are replaced), or for the
   * first time when Settings keeps it from starting by itself. Without options it uses the saved guidelines; with them,
   * theirs for this run only. Resolves whether it started; why not shows as a notice.
   */
  retryReview(opts?: PrRetryOptions): Promise<boolean>;
  /**
   * Writes guidelines to the settings ("All repos") and to the shown session's project ("This repo"). Rejects, after
   * a notice saying why, when they couldn't be written: nothing is written when the project is gone.
   */
  saveGuidelines(guidelines: Guidelines): Promise<void>;
  /** Starts what didn't finish for the session's head; reopening a session never does it by itself. */
  resume(): Promise<void>;
  /**
   * Done: removes the session, its worktree and everything made for it. `threadId`: the session asked about, which is
   * closed even if another is shown by the time it's confirmed; by default the one shown.
   */
  close(threadId?: string): Promise<void>;
  /** Asks GitHub again for the open PRs. */
  reloadPrs(): void;
}

/**
 * PR Review mode for one project: its open PRs, its review sessions, and the one shown. Opening a PR creates its
 * session (starting its runs) or reopens it (starting nothing: Resume does); the host keeps one session working at a
 * time.
 */
export function usePrReview(projectId: string | null): PrReviewApi {
  const [prs, setPrs] = useState<{
    projectId: string | null;
    list: PullRequestChoice[] | null;
  }>({projectId: null, list: null});

  const [prsReload, setPrsReload] = useState(0);

  useEffect(() => {
    if (!projectId) return;
    let live = true;
    host
      .listPullRequests(projectId, 'local')
      .catch(() => [])
      .then(list => live && setPrs({projectId, list}));

    return () => {
      live = false;
    };
  }, [projectId, prsReload]);

  const [sessions, setSessions] = useState<{
    projectId: string | null;
    list: PrReviewSession[];
  }>({projectId: null, list: []});

  useEffect(() => {
    if (!projectId) return;
    let live = true;
    const load = () =>
      host
        .listPrReviews(projectId)
        .catch(() => [])
        .then(list => live && setSessions({projectId, list}));

    void load();
    const off = host.onPrReviewsChanged(e => {
      if (e.projectId === projectId) void load();
    });

    return () => {
      live = false;
      off();
    };
  }, [projectId]);

  const [shownId, setShownId] = useState<string | null>(() =>
    projectId ? (shownByProject.get(projectId) ?? null) : null,
  );

  // Another project shows what was shown there last.
  const [shownFor, setShownFor] = useState(projectId);

  if (shownFor !== projectId) {
    setShownFor(projectId);
    setShownId(projectId ? (shownByProject.get(projectId) ?? null) : null);
  }

  const show = useCallback(
    (threadId: string | null) => {
      if (projectId) {
        if (threadId) shownByProject.set(projectId, threadId);
        else shownByProject.delete(projectId);
      }

      setShownId(threadId);
    },
    [projectId],
  );

  // The session shown now, for an action that finishes after the user moved on.
  const shownNow = useRef(shownId);
  useEffect(() => {
    shownNow.current = shownId;
  }, [shownId]);

  // The session as open returned it, until the list catches up with it.
  const [opened, setOpened] = useState<PrReviewSession | null>(null);
  const listed = sessions.projectId === projectId ? sessions.list : [];

  // The PR clicked last, shown at once; its session follows as soon as the host has made it, which the list hears of
  // before the open returns (that waits for the session's runs to start).
  const [picked, setPicked] = useState<{
    projectId: string;
    number: number;
  } | null>(null);

  const pickedNumber = picked?.projectId === projectId ? picked.number : null;
  const sessionFor = (n: number) =>
    listed.find(s => s.pr.number === n) ??
    (opened?.pr.number === n && opened.projectId === projectId ? opened : null);

  const active =
    pickedNumber !== null
      ? sessionFor(pickedNumber)
      : (shownId &&
          (listed.find(s => s.threadId === shownId) ??
            (opened?.threadId === shownId ? opened : null))) ||
        null;

  const [opening, setOpening] = useState<number | null>(null);
  const [openError, setOpenError] = useState<string | null>(null);
  // Only the PR asked for last is shown when its open finishes.
  const asked = useRef(0);

  const open = async (prNumber: number) => {
    if (!projectId) return;
    const ask = ++asked.current;
    setPicked({projectId, number: prNumber});
    setOpened(null);
    setOpening(prNumber);
    setOpenError(null);

    try {
      const session = await host.openPrReview(projectId, prNumber);
      if (ask !== asked.current) return;
      setOpened(session);
      show(session.threadId);
    } catch (err) {
      if (ask === asked.current) setOpenError(ipcErrorMessage(err));
    } finally {
      if (ask === asked.current) setOpening(null);
    }
  };

  const shownNumber = pickedNumber ?? active?.pr.number ?? null;
  const choice =
    shownNumber === null
      ? null
      : (prs.projectId === projectId ? prs.list : null)?.find(
          p => p.number === shownNumber,
        );

  // GitHub's details of the PR clicked, asked for at the click, alongside the open that makes its session. The host
  // reads GitHub once for both. A session shown without a click has what it needs.
  const [details, setDetails] = useState<{
    key: string;
    overview: PrOverview | null;
    error: string | null;
  } | null>(null);

  const [detailsReload, setDetailsReload] = useState(0);
  const detailsKey =
    projectId && pickedNumber !== null
      ? `${projectId}\0${pickedNumber}\0${detailsReload}`
      : null;

  useEffect(() => {
    if (!projectId || pickedNumber === null || !detailsKey) return;
    let live = true;
    host
      .getPrDetails(projectId, pickedNumber)
      .then(
        overview => ({overview, error: null}),
        (err: unknown) => ({overview: null, error: ipcErrorMessage(err)}),
      )
      .then(r => live && setDetails({key: detailsKey, ...r}));

    return () => {
      live = false;
    };
  }, [projectId, pickedNumber, detailsKey]);

  // GitHub's patch of each file, asked for at the same click: Code review shows them until the local diffs load.
  const [patches, setPatches] = useState<{
    key: string;
    files: PrPatchFiles | null;
  } | null>(null);

  useEffect(() => {
    if (!projectId || pickedNumber === null || !detailsKey) return;
    let live = true;
    host
      .getPrFiles(projectId, pickedNumber)
      .catch(() => null)
      .then(files => live && setPatches({key: detailsKey, files}));

    return () => {
      live = false;
    };
  }, [projectId, pickedNumber, detailsKey]);

  const shownPatches = patches && patches.key === detailsKey ? patches : null;
  const shownDetails = details && details.key === detailsKey ? details : null;
  const shown: ShownPr | null =
    shownNumber === null
      ? null
      : {
          number: shownNumber,
          head: prHead(shownNumber, {
            choice,
            details: shownDetails?.overview,
            session: active?.pr,
          }),
          details: shownDetails?.overview ?? null,
          detailsError: shownDetails?.error ?? null,
          patches: shownPatches?.files ?? null,
          patchesLoaded: shownPatches !== null,
          reloadDetails: () => setDetailsReload(n => n + 1),
        };

  // GitHub's head for the shown PR: asked when it's shown and every minute while it is.
  const [latest, setLatest] = useState<{
    threadId: string;
    sha: string | null;
  } | null>(null);

  const activeId = active?.threadId ?? null;
  useEffect(() => {
    if (!activeId) return;
    let live = true;
    const check = () =>
      host
        .checkPrReview(activeId)
        .then(
          r => live && setLatest({threadId: activeId, sha: r.latestHeadSha}),
        )
        .catch(() => {});

    void check();
    const timer = window.setInterval(check, CHECK_EVERY_MS);

    return () => {
      live = false;
      clearInterval(timer);
    };
  }, [activeId]);

  const headNow =
    latest && latest.threadId === activeId
      ? latest.sha
      : (active?.latestHeadSha ?? null);

  const newHead =
    active && headNow && headNow !== active.pr.headSha ? headNow : null;

  const [busy, setBusy] = useState<PrReviewApi['busy']>(null);

  /** Runs an action on the shown session; what the host refuses (busy, gone) shows as a notice. */
  const act = async (
    kind: NonNullable<PrReviewApi['busy']>,
    run: (s: PrReviewSession) => Promise<void>,
  ): Promise<boolean> => {
    if (!active || busy) return false;
    setBusy(kind);

    try {
      await run(active);

      return true;
    } catch (err) {
      notify(ipcErrorMessage(err), 'error');

      return false;
    } finally {
      setBusy(null);
    }
  };

  const saveGuidelines = async (guidelines: Guidelines) => {
    try {
      const id = active?.projectId;
      const project = id
        ? (await host.getWorkspace()).projects.find(p => p.id === id)
        : undefined;

      // Checked before writing either: a half-saved pair would read as saved in the box.
      if (!project)
        throw new Error(
          'This PR’s project is gone, so its guidelines can’t be saved.',
        );

      // The project first: it's the one that can be refused (a source this computer can't place), and then the
      // settings stay as they were too. The update takes the project whole: its name and sources as they are, and the
      // guidelines ('' removes them).
      await host.updateProject(project.id, {
        name: project.name,
        sources: project.sources.map(sourceInput),
        reviewGuidelines: guidelines.repo.trim(),
      });

      await host.updateSettings({prReviewGuidelines: guidelines.all.trim()});
    } catch (err) {
      notify(ipcErrorMessage(err), 'error');
      throw err;
    }
  };

  return {
    prs: prs.projectId === projectId ? prs.list : null,
    sessions: listed,
    shown,
    active,
    opening,
    openError,
    newHead,
    busy,
    open,
    update: async () => {
      await act('update', async s => {
        const next = await host.updatePrReview(s.threadId);
        setOpened(next);
        setLatest({threadId: s.threadId, sha: next.pr.headSha});
      });
    },
    regenerate: async () => {
      await act('regenerate', s => host.regeneratePrReview(s.threadId));
    },
    retryDiagram: async () => {
      await act('retry-diagram', s => host.retryPrSlot(s.threadId, 'diagram'));
    },
    retryReview: opts =>
      act('retry', s =>
        // No options: the host reads the saved guidelines.
        opts
          ? host.retryPrSlot(s.threadId, 'review', opts)
          : host.retryPrSlot(s.threadId, 'review'),
      ),
    saveGuidelines,
    resume: async () => {
      await act('resume', s => host.resumePrReview(s.threadId));
    },
    close: async threadId => {
      await act('close', async s => {
        const id = threadId ?? s.threadId;
        await host.closePrReview(id);
        if (shownNow.current === id) show(null);

        if (s.threadId === id) {
          setPicked(null);
          setOpened(null);
        }
      });
    },
    reloadPrs: () => setPrsReload(n => n + 1),
  };
}

/** A session's review, with the PR's changed files and their diffs from its base, as Code review shows them. */
export interface PrSessionReview {
  review: ReviewApi;
  /** The PR's changed files: the session's once they load, GitHub's until then; empty while neither is known. */
  changes: FileChange[];
  /** Whether `changes` has loaded for the session's head: empty and loaded means the PR changes no files. */
  filesLoaded: boolean;
  /** Whether `changes` is known, from the session or from GitHub. */
  filesKnown: boolean;
  /** Each file's diff, there as soon as it loads: a file not in it yet is still loading. */
  diffs: Map<string, LoadedDiff>;
  /** When each file still loading was asked for. */
  diffsAsked: Map<string, number>;
  /** Asks for a file's diff again. */
  retryDiff(path: string): void;
  /** Each file's diff from GitHub's patch, shown until its local diff loads. */
  patches: Map<string, PatchView>;
  /** Whether GitHub's patches are in: a file without one then has none to show. */
  patchesLoaded: boolean;
  scope: DiffScope;
}

const NO_CHANGES: FileChange[] = [];

const fileChange = (f: {
  path: string;
  additions: number;
  deletions: number;
}): FileChange => ({
  path: f.path,
  additions: f.additions,
  deletions: f.deletions,
  hunks: [],
  written: false,
});

/**
 * The review state of a PR review session: its guide, findings, results and comments, kept by the host with the
 * session's thread. The diff is always the PR's base to its head, as the host's runs see it, so their fingerprints
 * match and a result made for an older head shows as stale. Before the session is ready, `github` (GitHub's details of
 * the PR) gives the files, so Code review lists them at once.
 */
export function usePrSessionReview(
  session: PrReviewSession | null,
  github?: PrOverview | null,
  /** GitHub's patches, when they're in (see `ShownPr`). */
  githubPatches?: {files: PrPatchFiles | null; loaded: boolean},
): PrSessionReview {
  const threadId = session?.threadId ?? null;
  const base = session ? `origin/${session.pr.baseRefName}` : null;
  const headSha = session?.pr.headSha ?? '';

  const scope = useMemo<DiffScope>(
    () => ({stage: 'branch', base: base ?? 'HEAD'}),
    [base],
  );

  const [files, setFiles] = useState<{
    key: string;
    changes: FileChange[];
  } | null>(null);

  const key = threadId && base ? `${threadId}\n${base}\n${headSha}` : null;

  useEffect(() => {
    if (!threadId || !base || !key) return;
    let live = true;
    host
      .getBranchLog(threadId, base)
      .then(log =>
        (log?.files ?? []).map(f =>
          fileChange({
            path: f.path,
            additions: f.lines?.additions ?? 0,
            deletions: f.lines?.deletions ?? 0,
          }),
        ),
      )
      .catch(() => NO_CHANGES)
      .then(changes => live && setFiles({key, changes}));

    return () => {
      live = false;
    };
  }, [threadId, base, key]);

  const filesLoaded = !!files && files.key === key;
  const githubFiles = github?.files;
  // Only patches of the head shown: the session's, or GitHub's before there is one.
  const patchFiles = patchesFor(
    githubPatches?.files,
    session?.pr.headSha ?? github?.headSha,
  );

  // The patches' list goes past the details' hundred files, to GitHub's 3000.
  const fromGitHub = useMemo(
    () =>
      patchFiles?.length
        ? patchFiles.map(f =>
            fileChange({
              path: f.filename,
              additions: f.additions,
              deletions: f.deletions,
            }),
          )
        : (githubFiles?.map(fileChange) ?? null),
    [githubFiles, patchFiles],
  );

  const patches = useMemo(() => patchViews(patchFiles), [patchFiles]);

  const changes = filesLoaded ? files.changes : (fromGitHub ?? NO_CHANGES);

  // The head moving (Update) loads every diff again.
  const version = useMemo(
    () => Number.parseInt(headSha.slice(0, 8), 16) || 0,
    [headSha],
  );

  const paths = useMemo(() => changes.map(c => c.path), [changes]);
  // Diffs need the session's worktree; until it's there the cards wait with GitHub's files. Once it is, they load for
  // GitHub's files at once, without waiting for the branch log, which the session's starting runs slow down.
  const {
    diffs,
    asked: diffsAsked,
    retry: retryDiff,
  } = usePrDiffs(threadId, paths, version, scope);

  const review = useReview(
    threadId,
    diffs,
    filesLoaded ? paths : NO_PATHS,
    scope,
    headSha || undefined,
  );

  return {
    review,
    changes,
    filesLoaded,
    filesKnown: filesLoaded || fromGitHub !== null,
    diffs,
    diffsAsked,
    retryDiff,
    patches,
    patchesLoaded: githubPatches?.loaded ?? false,
    scope,
  };
}

const NO_PATHS: string[] = [];
