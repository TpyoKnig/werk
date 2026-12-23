import type {PostPrReviewInput} from '@n8n-werk/protocol/host-api/inputs';
import type {PrReviewSession} from '@n8n-werk/protocol/host-api/pr-review';
import type {
  AgentReviewRun,
  PrSlot,
  PrSlotState,
  ReviewFinding,
  ReviewGuideStep,
  ReviewState,
  SavedReviewComment,
} from '@n8n-werk/protocol/host-api/review';
import type {
  FileDiff,
  PullRequestChoice,
} from '@n8n-werk/protocol/host-api/types';

import {diffHunks, type HunkLines, inHunk} from './diff-hunks';

export type PLevel = 'P0' | 'P1' | 'P2' | 'P3';

const P_ORDER: PLevel[] = ['P0', 'P1', 'P2', 'P3'];

export function isPLevel(severity: string): severity is PLevel {
  return (P_ORDER as string[]).includes(severity);
}

export type PrGroupName = 'Review requested' | 'Yours' | 'All open';

/**
 * The open PRs in the order the picker shows them: asked of you, then yours, then the rest. A PR is in exactly one
 * group (a review request beats being the author), keeps its input order, and empty groups are left out.
 */
export function groupPrs(
  prs: PullRequestChoice[],
): {group: PrGroupName; prs: PullRequestChoice[]}[] {
  const groups: {group: PrGroupName; prs: PullRequestChoice[]}[] = [
    {group: 'Review requested', prs: []},
    {group: 'Yours', prs: []},
    {group: 'All open', prs: []},
  ];

  for (const pr of prs) {
    const index = pr.reviewRequested ? 0 : pr.authoredByMe ? 1 : 2;
    groups[index]?.prs.push(pr);
  }

  return groups.filter(g => g.prs.length > 0);
}

/** The P-level findings nobody has added or dismissed yet, optionally only at one level. Old severities don't count. */
export function undecided(
  findings: ReviewFinding[],
  level?: PLevel,
): ReviewFinding[] {
  return findings.filter(
    f =>
      isPLevel(f.severity) &&
      !f.decision &&
      (level === undefined || f.severity === level),
  );
}

/** How many findings there are at each P level, counting all of them whether or not they have been decided. */
export function levelCounts(findings: ReviewFinding[]): Record<PLevel, number> {
  const counts: Record<PLevel, number> = {P0: 0, P1: 0, P2: 0, P3: 0};

  for (const f of findings) {
    if (isPLevel(f.severity)) counts[f.severity] += 1;
  }

  return counts;
}

/**
 * The P-level findings as Code review's side lists them: grouped by level, most severe first, each group ordered by
 * file, then line. Levels with no findings, and findings with an old severity, are left out.
 */
export function findingGroups(
  findings: ReviewFinding[],
): {level: PLevel; findings: ReviewFinding[]}[] {
  const byPlace = (a: ReviewFinding, b: ReviewFinding) => {
    if (a.path !== b.path) return a.path < b.path ? -1 : 1;

    return a.startLine - b.startLine || a.endLine - b.endLine;
  };

  return P_ORDER.map(level => ({
    level,
    findings: findings.filter(f => f.severity === level).sort(byPlace),
  })).filter(g => g.findings.length > 0);
}

/** Where Code review's agent review is, as its side panel says it. */
export type ReviewPanelStatus =
  | {kind: 'fetching'}
  | {kind: 'checkout'}
  | {kind: 'checkout-failed'}
  | {kind: 'starting'}
  | {kind: 'running'; activity?: string}
  | {kind: 'done'}
  | {kind: 'stopped'; reason?: string}
  | {kind: 'failed'; reason: string}
  | {kind: 'idle'}
  /** Never run, and Settings says not to start it by itself: it waits for Start review. */
  | {kind: 'off'};

/**
 * The agent review's state for the side panel: the PR still being fetched or checked out (the review starts after),
 * then the review starting, running (with what it did last), done, stopped or failed, or never run. With
 * `autoReview` off the host starts no review by itself, so one never run is `off` rather than starting.
 */
export function reviewPanelStatus(
  session: Pick<PrReviewSession, 'stage'> | null,
  review: {
    agentReview: Pick<AgentReviewRun, 'status' | 'error' | 'activity'> | null;
    reviewError: string | null;
  },
  starting: boolean,
  autoReview: boolean,
): ReviewPanelStatus {
  if (!session) return {kind: 'fetching'};
  if (session.stage === 'fetched') return {kind: 'checkout'};
  if (session.stage === 'failed') return {kind: 'checkout-failed'};
  const run = review.agentReview;

  if (run?.status === 'running')
    return {kind: 'running', activity: run.activity?.at(-1)};
  if (run?.status === 'stopped') return {kind: 'stopped', reason: run.error};
  if (review.reviewError) return {kind: 'failed', reason: review.reviewError};
  if (run?.status === 'failed')
    return {kind: 'failed', reason: run.error ?? 'it stopped with an error.'};
  if (run?.status === 'done') return {kind: 'done'};
  if (!run && !autoReview) return {kind: 'off'};

  return starting ? {kind: 'starting'} : {kind: 'idle'};
}

/** Comments that can go out with the review, and those held back: marked for a recheck, or made on another head. */
export function submittable(
  comments: SavedReviewComment[],
  headSha: string,
): {send: SavedReviewComment[]; held: SavedReviewComment[]} {
  const send: SavedReviewComment[] = [];
  const held: SavedReviewComment[] = [];

  for (const c of comments) {
    (c.recheck || c.sha !== headSha ? held : send).push(c);
  }

  return {send, held};
}

/** What to show for a generated result: its state (`idle` before it ever ran) and whether it was made on an older head. */
export function slotView(
  slot: PrSlot | undefined,
  headSha: string,
): {state: PrSlotState | 'idle'; stale: boolean; reason?: string} {
  if (!slot) return {state: 'idle', stale: false};

  return {
    state: slot.state,
    stale: slot.sha !== headSha,
    reason: slot.reason,
  };
}

/**
 * Whether the Diagram tab says diagrams aren't made by themselves, with Generate diagram: the PR is checked out, its
 * diagram never started, and Settings' switch is off, so nothing will start it.
 */
export function diagramOff(
  session: Pick<PrReviewSession, 'stage'> | null,
  slot: PrSlot | undefined,
  autoDiagram: boolean,
): boolean {
  if (!session || session.stage === 'fetched' || session.stage === 'failed')
    return false;

  return !slot && !autoDiagram;
}

/** The review guidelines as the Code review box and the settings hold them: for every repo, and for this one. */
export interface Guidelines {
  all: string;
  repo: string;
}

/**
 * The saved guidelines the box starts from: the settings' for every repo, the session's project's for its repo. Null
 * until both are known, so the box never starts from (and Save never writes back) empty text that only hadn't loaded.
 */
export function savedGuidelines(
  settings: {prReviewGuidelines: string} | null,
  project: {reviewGuidelines?: string} | undefined,
): Guidelines | null {
  if (!settings || !project) return null;

  return {
    all: settings.prReviewGuidelines,
    repo: project.reviewGuidelines ?? '',
  };
}

/**
 * What the guidelines box would do for the review as it stands: start it (never run, its switch off), run it again (it
 * ended, well or not), or nothing (it's on its way, running, or waiting for the checkout).
 */
export function guidelinesBoxMode(
  status: ReviewPanelStatus,
): 'start' | 'rerun' | null {
  if (status.kind === 'off') return 'start';
  if (
    status.kind === 'done' ||
    status.kind === 'stopped' ||
    status.kind === 'failed'
  )
    return 'rerun';

  return null;
}

/**
 * Whether the box's guidelines differ from the saved ones, so a run would use them for that run only and Save to
 * settings has something to write. Whitespace around the text doesn't count, as the host compares them.
 */
export function guidelinesDirty(box: Guidelines, saved: Guidelines): boolean {
  return (
    box.all.trim() !== saved.all.trim() || box.repo.trim() !== saved.repo.trim()
  );
}

/**
 * Whether Resume has something to start: a run of the session's first open that didn't finish for its head (no guide,
 * an agent review stopped or never started, a diagram cut off or never started), and nothing of it still working.
 * What finished, well or not, has its own Retry; what's stale has Regenerate. A review or diagram whose switch is off
 * in Settings doesn't count: the host's Resume doesn't start it (Start review and Generate diagram do).
 */
export function canResume(
  review: Pick<ReviewState, 'guide' | 'agentReview' | 'prSlots'> & {
    generating?: boolean;
    guideStale?: boolean;
    findingsStale?: boolean;
  },
  headSha: string,
  auto: {review: boolean; diagram: boolean} = {review: true, diagram: true},
): boolean {
  const diagram = review.prSlots?.diagram;
  const run = review.agentReview;
  const working =
    review.generating ||
    run?.status === 'running' ||
    diagram?.state === 'working';

  const stale =
    review.guideStale ||
    review.findingsStale ||
    (!!diagram && diagram.sha !== headSha);

  if (working || stale) return false;

  return (
    !review.guide ||
    (auto.review && (!run || run.status === 'stopped')) ||
    (auto.diagram && (!diagram || diagram.cutOff === true))
  );
}

/**
 * Why the checkout banner shows, with Retry: the checkout failed (saying why), or the session is still `fetched` with
 * no checkout running on the host, so it was cut off without saying so. Null while it runs or once it's done.
 */
export function checkoutProblem(
  session: Pick<PrReviewSession, 'stage' | 'checkoutError' | 'checkingOut'>,
): string | null {
  if (session.stage === 'failed') return session.checkoutError ?? 'it failed.';
  if (session.stage === 'fetched' && session.checkingOut === false)
    return 'the checkout stopped before it finished.';

  return null;
}

/** Why Submit can't go ahead, or null when it can. */
export function submitBlock(
  headSha: string,
  latestHeadSha: string | undefined,
): string | null {
  return latestHeadSha !== undefined && latestHeadSha !== headSha
    ? 'This PR has new commits: Update first'
    : null;
}

type PostComment = PostPrReviewInput['comments'][number];

/**
 * The review's comments as GitHub takes them. GitHub refuses a comment on lines its diff doesn't show, and with it the
 * whole review, so a comment whose lines aren't all in one hunk of the PR's diff (on its side) goes into the review's
 * body instead, as `**path:line** text`. `body` is just those, for after the summary; empty when there are none.
 */
export function toPostComments(
  comments: Pick<
    SavedReviewComment,
    'path' | 'side' | 'startLine' | 'endLine' | 'text'
  >[],
  diffs: Map<string, FileDiff | {error: string}>,
  /** Every comment into the body: for when GitHub refused the review over a comment's lines anyway. */
  {allToBody = false}: {allToBody?: boolean} = {},
): {comments: PostComment[]; body: string} {
  const hunks = new Map<string, HunkLines | null>();

  const hunksOf = (path: string) => {
    if (!hunks.has(path)) {
      const d = diffs.get(path);
      hunks.set(
        path,
        d && !('error' in d) && !d.binary
          ? diffHunks(d.original, d.modified)
          : null,
      );
    }

    return hunks.get(path) ?? null;
  };

  const inline: PostComment[] = [];
  const off: string[] = [];

  for (const c of comments) {
    const h = allToBody ? null : hunksOf(c.path);

    if (h && inHunk(h[c.side], c.startLine, c.endLine)) {
      const side = c.side === 'old' ? 'LEFT' : 'RIGHT';
      inline.push({
        path: c.path,
        line: c.endLine,
        side,
        // A range starts on the same side it ends.
        ...(c.startLine < c.endLine && {startLine: c.startLine}),
        body: c.text,
      });
    } else {
      const lines =
        c.startLine < c.endLine
          ? `${c.startLine}-${c.endLine}`
          : `${c.endLine}`;

      off.push(
        `**${c.path}:${lines}${c.side === 'old' ? ' (removed)' : ''}** ${c.text}`,
      );
    }
  }

  return {comments: inline, body: off.join('\n\n')};
}

/** The guide's files in reading order: the core steps, then the supporting ones, each file once. */
export function guideFiles(
  steps: ReviewGuideStep[],
): {path: string; note: string}[] {
  const seen = new Set<string>();

  return [
    ...steps.filter(s => !s.supporting),
    ...steps.filter(s => s.supporting),
  ].flatMap(s =>
    s.files.filter(f => !seen.has(f.path) && (seen.add(f.path), true)),
  );
}

/**
 * The PR's changed files as Code review lists and shows them, each with its note: the guide's order, then any file the
 * guide doesn't name (or all of them, in their own order, before there's a guide).
 */
export function orderedFiles<C extends {path: string}>(
  changes: C[],
  steps: ReviewGuideStep[] | undefined,
): {change: C; note: string}[] {
  const byPath = new Map(changes.map(c => [c.path, c]));
  const guided = (steps ? guideFiles(steps) : []).flatMap(f => {
    const change = byPath.get(f.path);

    return change ? [{change, note: f.note}] : [];
  });

  const named = new Set(guided.map(f => f.change.path));

  return [
    ...guided,
    ...changes
      .filter(c => !named.has(c.path))
      .map(change => ({change, note: ''})),
  ];
}

/**
 * Where Code review's file notes (the guide) are: being written while the guide is made (or the session is still
 * starting its runs, `waiting`), why they weren't made when the guide failed, and null otherwise: made, or nothing
 * making them. Nothing waits on them; Resume in the header starts a failed guide again.
 */
export function guideView(
  review: {
    guide: unknown;
    generating: boolean;
    /** Why the last guide failed. */
    guideError?: string | null;
  },
  waiting: boolean,
): {kind: 'writing'} | {kind: 'failed'; reason: string} | null {
  if (review.generating || (!review.guide && waiting)) return {kind: 'writing'};
  if (!review.guide && review.guideError)
    return {kind: 'failed', reason: review.guideError};

  return null;
}

/** PR Review's tabs. */
export type PrTab = 'overview' | 'diagram' | 'code-review';

/**
 * A tab by its value: Architecture, the Diagram tab's old name, opens Diagram; one from before the three tabs
 * (Understand) or unknown opens on Overview.
 */
export function prTab(value: string): PrTab {
  if (value === 'architecture') return 'diagram';

  return value === 'diagram' || value === 'code-review' ? value : 'overview';
}

/**
 * Whether GitHub refused the review as a whole over what it holds (HTTP 422), most likely a comment on a line its diff
 * doesn't show; posting the comments in the body instead gets it through.
 */
export function isRejectedReview(message: string): boolean {
  return /\b422\b|unprocessable|could not be resolved|must be part of the diff|line could not|pull_request_review_thread/i.test(
    message,
  );
}

/**
 * What Code review shows in place of file cards: the PR's files not known yet, or a PR that changes no files. Null once
 * the files are known, from the session's worktree or from GitHub before it's ready: each card then shows its diff the
 * moment it loads, and a fixed-height placeholder until then, so the cards near the view are the ones that mount an
 * editor and nothing jumps when the diffs land.
 */
export function codeReviewWait(
  filesKnown: boolean,
  changes: readonly {path: string}[],
): {kind: 'files'} | {kind: 'none'} | null {
  if (!filesKnown) return {kind: 'files'};
  if (changes.length === 0) return {kind: 'none'};

  return null;
}

/** How long a file's diff may take, from when it was asked for, before its card says it couldn't load it. */
export const DIFF_TIMEOUT_MS = 15_000;

/**
 * The files whose diff was asked for at `asked` (by path) and still isn't in `diffs` after {@link DIFF_TIMEOUT_MS},
 * and when the next one will be: null when none is waiting.
 */
export function diffTimeouts(
  asked: ReadonlyMap<string, number>,
  diffs: ReadonlyMap<string, unknown>,
  now: number,
  timeoutMs = DIFF_TIMEOUT_MS,
): {late: Set<string>; next: number | null} {
  const late = new Set<string>();
  let next: number | null = null;

  for (const [path, at] of asked) {
    if (diffs.has(path)) continue;
    const due = at + timeoutMs;
    if (due <= now) late.add(path);
    else if (next === null || due < next) next = due;
  }

  return {late, next};
}

/** The paths not in `diffs` yet and not asked for, in order, split into requests of `size` files. */
export function diffBatches(
  paths: readonly string[],
  diffs: ReadonlyMap<string, unknown>,
  asked: ReadonlySet<string>,
  size: number,
): string[][] {
  const todo = paths.filter(p => !diffs.has(p) && !asked.has(p));
  const out: string[][] = [];
  for (let i = 0; i < todo.length; i += size) out.push(todo.slice(i, i + size));

  return out;
}

/** What PR Review shows of a PR at the top of the page and in Overview. */
export interface PrHead {
  number: number;
  title: string;
  author: string;
  url: string;
  headRefName: string;
  baseRefName: string;
  /** Unknown until GitHub has been asked: the list of open PRs doesn't say. */
  isFork?: boolean;
  isDraft?: boolean;
  /** The description; unknown until GitHub has been asked or the session is ready. */
  body?: string;
}

/**
 * The PR shown, from what's known of it soonest first: the list's item at the click, GitHub's details a moment later,
 * the session once it's made. The session's PR is the head being reviewed, so it wins over the others.
 */
export function prHead(
  number: number,
  sources: {
    choice?: PullRequestChoice | null;
    details?: Partial<PrHead> | null;
    session?: Omit<PrHead, 'isDraft'> | null;
  },
): PrHead {
  const {choice, details, session} = sources;
  const listed: Partial<PrHead> = choice
    ? {
        title: choice.title,
        author: choice.author,
        url: choice.url,
        headRefName: choice.branch,
        baseRefName: choice.base,
        isDraft: choice.isDraft,
      }
    : {};

  const merged = {...listed, ...details, ...session};

  return {
    number,
    title: merged.title ?? `PR #${number}`,
    author: merged.author ?? '',
    url: merged.url ?? '',
    headRefName: merged.headRefName ?? '',
    baseRefName: merged.baseRefName ?? '',
    isFork: merged.isFork,
    isDraft: details?.isDraft ?? listed.isDraft,
    body: session?.body ?? details?.body,
  };
}
