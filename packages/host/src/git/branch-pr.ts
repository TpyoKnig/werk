import {execFile, spawn} from 'node:child_process';

import type {PostPrReviewInput} from '@n8n-werk/protocol/host-api/inputs';
import type {
  BranchPr,
  PostPrReviewResult,
  PullRequestChoice,
} from '@n8n-werk/protocol/host-api/types';

/** `gh` asks GitHub, so a slow network mustn't hold the panel. */
const GH_TIMEOUT_MS = 10_000;

/** The panel asks again after every commit and push; GitHub is asked at most this often per branch. */
const CACHE_MS = 60_000;

/** A lookup's answer: the pull request, null when there is none, undefined when it couldn't be told. */
type Lookup = Promise<BranchPr | null | undefined>;

const cache = new Map<string, {at: number; pr: Lookup}>();

const orNull = (lookup: Lookup): Promise<BranchPr | null> =>
  lookup.then(pr => pr ?? null);

/** The last answer GitHub gave per branch, kept through failed lookups so a dropped connection doesn't lose the PR. */
const told = new Map<string, BranchPr | null>();

const orLastTold = async (
  key: string,
  lookup: Lookup,
): Promise<BranchPr | null> => {
  const pr = await lookup;
  if (pr === undefined) return told.get(key) ?? null;
  told.set(key, pr);

  return pr;
};

/**
 * The pull request opened from `branch` in the repository at `root`, the newest when there were several, as the GitHub
 * CLI finds it. Null when there is none. When it can't be told (offline, no `gh`, not signed in, not a GitHub remote),
 * the last answer GitHub did give, else null.
 */
export function branchPr(
  root: string,
  branch: string,
): Promise<BranchPr | null> {
  return orLastTold(localKey(root, branch), lookUpBranchPr(root, branch));
}

/**
 * Like `branchPr`, but undefined when `gh` couldn't tell (offline, timed out, rate limited, not set up), so a reader
 * that showed a PR before can keep it rather than take the failure for "no PR".
 */
export function lookUpBranchPr(root: string, branch: string): Lookup {
  const key = localKey(root, branch);
  const hit = cache.get(key);
  if (hit && Date.now() - hit.at < CACHE_MS) return hit.pr;

  const pr = ghPr(root, branch);
  cache.set(key, {at: Date.now(), pr});

  return pr;
}

const localKey = (root: string, branch: string) => `${root}\0${branch}`;

const gitHubKey = (slug: string, branch: string) => `gh:${slug}\0${branch}`;

/**
 * The pull request last looked up for `branch` (with `branchPr`), however long ago, without asking GitHub again;
 * undefined when it never was. For readers that ride along on the sidebar's lookups rather than adding their own.
 */
export function cachedBranchPr(
  root: string,
  branch: string,
): Promise<BranchPr | null> | undefined {
  const hit = cache.get(localKey(root, branch));

  return hit && orNull(hit.pr);
}

/** Like `cachedBranchPr`, for lookups made with `branchPrFromGitHub`. */
export function cachedBranchPrFromGitHub(
  slug: string,
  branch: string,
): Promise<BranchPr | null> | undefined {
  const hit = cache.get(gitHubKey(slug, branch));

  return hit && orNull(hit.pr);
}

const BASE_GH_FIELDS =
  'number,title,body,url,state,isDraft,author,baseRefName,headRefOid,createdAt,mergedAt,closedAt';

const FULL_GH_FIELDS = `${BASE_GH_FIELDS},reviewDecision,statusCheckRollup`;

function runGhPr(
  root: string,
  branch: string,
  fields: string,
): Promise<{pr: BranchPr | null; stderr: string; failed: boolean}> {
  return new Promise(done =>
    execFile(
      'gh',
      ['pr', 'view', branch, '--json', fields],
      {cwd: root, timeout: GH_TIMEOUT_MS},
      (error, stdout, stderr) =>
        done(
          error
            ? {pr: null, stderr: stderr ?? '', failed: true}
            : {pr: parsePr(stdout), stderr: '', failed: false},
        ),
    ),
  );
}

/** What `gh pr view` says, and exits with an error, when the branch has no pull request. */
const NO_PR = /no (open )?pull requests? found/i;

/** A failed `gh` run's answer: none when it said there's no PR, otherwise it couldn't tell. */
export const failedAnswer = (stderr: string) =>
  NO_PR.test(stderr) ? null : undefined;

async function ghPr(root: string, branch: string): Lookup {
  const full = await runGhPr(root, branch, FULL_GH_FIELDS);
  if (!full.failed) return full.pr;

  // Restricted tokens or older GitHub servers can reject optional review/check fields; keep the PR itself.
  if (/statusCheckRollup|reviewDecision|not accessible/i.test(full.stderr)) {
    const base = await runGhPr(root, branch, BASE_GH_FIELDS);

    return base.failed ? failedAnswer(base.stderr) : base.pr;
  }

  return failedAnswer(full.stderr);
}

/**
 * The newest pull request opened from `branch` in a `owner/repo` on GitHub, looked up via the REST API with the
 * account's GitHub token (used for cloud threads where `gh` isn't signed in on the host).
 */
export function branchPrFromGitHub(
  slug: string,
  branch: string,
  token: string,
): Promise<BranchPr | null> {
  return orLastTold(
    gitHubKey(slug, branch),
    lookUpBranchPrFromGitHub(slug, branch, token),
  );
}

/** Like `branchPrFromGitHub`, but undefined when GitHub couldn't be asked, as `lookUpBranchPr` is. */
export function lookUpBranchPrFromGitHub(
  slug: string,
  branch: string,
  token: string,
): Lookup {
  const key = gitHubKey(slug, branch);
  const hit = cache.get(key);
  if (hit && Date.now() - hit.at < CACHE_MS) return hit.pr;

  const pr = fetchGitHubPr(slug, branch, token).then(result => {
    if (result.failed) cache.delete(key);

    return result.failed ? undefined : result.pr;
  });

  cache.set(key, {at: Date.now(), pr});

  return pr;
}

async function fetchGitHubPr(
  slug: string,
  branch: string,
  token: string,
): Promise<{pr: BranchPr | null; failed: boolean}> {
  const [owner, repo] = slug.split('/');
  if (!owner || !repo) return {pr: null, failed: false};
  const url =
    `https://api.github.com/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}/pulls` +
    `?state=all&head=${encodeURIComponent(`${owner}:${branch}`)}&per_page=10&sort=updated&direction=desc`;

  try {
    const res = await fetch(url, {
      headers: {
        Accept: 'application/vnd.github+json',
        Authorization: `Bearer ${token}`,
        'User-Agent': 'n8n-werk',
      },
      signal: AbortSignal.timeout(GH_TIMEOUT_MS),
    });

    if (!res.ok) return {pr: null, failed: true};
    const list = (await res.json()) as {
      number?: unknown;
      title?: unknown;
      body?: unknown;
      html_url?: unknown;
      state?: unknown;
      draft?: unknown;
      created_at?: unknown;
      merged_at?: unknown;
      closed_at?: unknown;
      head?: {sha?: unknown};
    }[];

    // Prefer an open PR over a recently commented-on closed/merged PR, matching `gh pr view`.
    const first = Array.isArray(list)
      ? (list.find(p => p.state === 'open') ?? list[0])
      : undefined;

    if (
      !first ||
      typeof first.number !== 'number' ||
      typeof first.title !== 'string' ||
      typeof first.html_url !== 'string' ||
      !first.html_url.startsWith('https://')
    )
      return {pr: null, failed: false};

    let state: BranchPr['state'] = first.draft ? 'draft' : 'open';
    if (first.merged_at) state = 'merged';
    else if (first.state === 'closed') state = 'closed';

    const headSha =
      typeof first.head?.sha === 'string' && first.head.sha
        ? first.head.sha
        : undefined;

    const closedAt =
      state === 'merged' || state === 'closed'
        ? parseTimestamp(first.merged_at ?? first.closed_at)
        : undefined;

    return {
      pr: {
        ...(state === 'open' || state === 'draft'
          ? await cloudSignals(owner, repo, first.number, token)
          : {}),
        number: first.number,
        title: first.title,
        url: first.html_url,
        state,
        ...(headSha && {headSha}),
        ...(closedAt != null && {closedAt}),
        ...prCreatedAt(first.created_at),
        ...prBody(first.body),
      },
      failed: false,
    };
  } catch {
    return {pr: null, failed: true};
  }
}

/** The REST list omits review and check decisions. Keep the PR if the token can't read them. */
async function cloudSignals(
  owner: string,
  repo: string,
  number: number,
  token: string,
) {
  try {
    const res = await fetch('https://api.github.com/graphql', {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${token}`,
        'Content-Type': 'application/json',
        'User-Agent': 'n8n-werk',
      },
      signal: AbortSignal.timeout(GH_TIMEOUT_MS),
      body: JSON.stringify({
        query: `query($owner:String!, $repo:String!, $number:Int!) {
          repository(owner:$owner, name:$repo) { pullRequest(number:$number) {
            reviewDecision commits(last:1) { nodes { commit { statusCheckRollup { state } } } }
          } }
        }`,
        variables: {owner, repo, number},
      }),
    });

    if (!res.ok) return {};

    interface Signals {
      reviewDecision?: string | null;
      commits?: {nodes?: {commit?: {statusCheckRollup?: {state: string}}}[]};
    }

    const {data} = (await res.json()) as {
      data?: {repository?: {pullRequest?: Signals}};
    };

    const pr = data?.repository?.pullRequest;
    const rollup = pr?.commits?.nodes?.[0]?.commit?.statusCheckRollup;

    return {
      review: reviewState(pr?.reviewDecision),
      checks: rollup ? checkState([rollup]) : undefined,
    };
  } catch {
    return {};
  }
}

function reviewState(decision: unknown): BranchPr['review'] {
  if (decision === 'APPROVED') return 'approved';
  if (decision === 'CHANGES_REQUESTED') return 'changes';
  if (decision === 'REVIEW_REQUIRED') return 'awaiting';

  return undefined;
}

interface RollupEntry {
  name?: unknown;
  workflowName?: unknown;
  context?: unknown;
  state?: unknown;
  conclusion?: unknown;
  status?: unknown;
  startedAt?: unknown;
  completedAt?: unknown;
  createdAt?: unknown;
}

function checkKey(check: RollupEntry): string | null {
  if (typeof check.name === 'string' && check.name) {
    const workflow =
      typeof check.workflowName === 'string' ? check.workflowName : '';

    return `run:${workflow}\0${check.name}`;
  }

  if (typeof check.context === 'string' && check.context)
    return `status:${check.context}`;

  return null;
}

function checkTime(check: RollupEntry): number | undefined {
  let latest: number | undefined;

  for (const raw of [check.completedAt, check.startedAt, check.createdAt]) {
    const ts = parseTimestamp(raw);
    if (ts != null && ts > 0 && (latest == null || ts > latest)) latest = ts;
  }

  return latest;
}

/**
 * `gh pr view --json statusCheckRollup` lists every check run on the head commit, including replaced attempts after a
 * re-run. Keep only the latest entry per check name/context, matching `gh pr checks`.
 */
function latestChecks(checks: RollupEntry[]): RollupEntry[] {
  const byKey = new Map<
    string,
    {check: RollupEntry; time: number | undefined}
  >();

  const unnamed: RollupEntry[] = [];

  for (const check of checks) {
    if (!check || typeof check !== 'object') continue;
    const key = checkKey(check);

    if (!key) {
      unnamed.push(check);
      continue;
    }

    const time = checkTime(check);
    const prev = byKey.get(key);
    if (!prev || prev.time == null || time == null || time >= prev.time)
      byKey.set(key, {check, time});
  }

  return [...unnamed, ...Array.from(byKey.values(), entry => entry.check)];
}

const FAILED = new Set([
  'FAILURE',
  'ERROR',
  'TIMED_OUT',
  'ACTION_REQUIRED',
  'CANCELLED',
  'STARTUP_FAILURE',
]);

const SKIPPED = new Set(['SKIPPED', 'NEUTRAL', 'STALE']);

/** How many failed checks a PR names in its tooltip. */
const FAILED_NAMES = 3;

/** The overall CI state, how the latest run of each check ended, and the first failed checks' names. */
function checkSummary(
  checks: unknown,
): Pick<BranchPr, 'checks' | 'checkCounts' | 'failedChecks'> {
  if (!Array.isArray(checks) || !checks.length) return {};
  const counts = {failed: 0, pending: 0, passed: 0, skipped: 0};
  const failedChecks: string[] = [];

  for (const check of latestChecks(checks as RollupEntry[])) {
    const state = String(check.state || check.conclusion || check.status || '');

    if (FAILED.has(state)) {
      counts.failed++;
      const name = checkName(check);
      if (name && failedChecks.length < FAILED_NAMES) failedChecks.push(name);
    } else if (state === 'SUCCESS') counts.passed++;
    else if (SKIPPED.has(state)) counts.skipped++;
    else counts.pending++;
  }

  let state: BranchPr['checks'] = 'success';
  if (counts.failed) state = 'failure';
  else if (counts.pending) state = 'pending';

  return {
    checks: state,
    checkCounts: counts,
    ...(failedChecks.length && {failedChecks}),
  };
}

function checkName(check: RollupEntry): string | null {
  if (typeof check.name === 'string' && check.name) return check.name;
  if (typeof check.context === 'string' && check.context) return check.context;

  return null;
}

// gh pr view expands the rollup into individual CheckRuns and legacy StatusContexts.
function checkState(checks: unknown): BranchPr['checks'] {
  return checkSummary(checks).checks;
}

export function parsePr(json: string): BranchPr | null {
  try {
    const raw = JSON.parse(json) as {
      number?: unknown;
      title?: unknown;
      body?: unknown;
      url?: unknown;
      state?: unknown;
      isDraft?: unknown;
      reviewDecision?: unknown;
      statusCheckRollup?: unknown;
      author?: {login?: unknown};
      baseRefName?: unknown;
      headRefOid?: unknown;
      createdAt?: unknown;
      mergedAt?: unknown;
      closedAt?: unknown;
    };

    if (
      typeof raw.number !== 'number' ||
      typeof raw.title !== 'string' ||
      typeof raw.url !== 'string' ||
      !raw.url.startsWith('https://')
    )
      return null;

    let state: BranchPr['state'] = raw.isDraft ? 'draft' : 'open';
    if (raw.state === 'MERGED') state = 'merged';
    else if (raw.state === 'CLOSED') state = 'closed';

    const headSha =
      typeof raw.headRefOid === 'string' && raw.headRefOid
        ? raw.headRefOid
        : undefined;

    const closedAt =
      state === 'merged' || state === 'closed'
        ? parseTimestamp(raw.mergedAt ?? raw.closedAt)
        : undefined;

    const active = state === 'open' || state === 'draft';
    const review = active ? reviewState(raw.reviewDecision) : undefined;
    const checks = active ? checkSummary(raw.statusCheckRollup) : {};

    const author =
      typeof raw.author?.login === 'string' && raw.author.login
        ? raw.author.login
        : undefined;

    const baseRefName =
      typeof raw.baseRefName === 'string' && raw.baseRefName
        ? raw.baseRefName
        : undefined;

    return {
      ...(review && {review}),
      ...checks,
      number: raw.number,
      title: raw.title,
      url: raw.url,
      state,
      ...(author && {author}),
      ...(baseRefName && {baseRefName}),
      ...(headSha && {headSha}),
      ...(closedAt != null && {closedAt}),
      ...prCreatedAt(raw.createdAt),
      ...prBody(raw.body),
    };
  } catch {
    return null;
  }
}

function prCreatedAt(value: unknown): {createdAt?: number} {
  const createdAt = parseTimestamp(value);

  return createdAt === undefined ? {} : {createdAt};
}

/** The PR's description as a field to spread in; nothing when it has none, as GitHub gives empty or null then. */
function prBody(body: unknown): {body?: string} {
  return typeof body === 'string' && body.trim() ? {body} : {};
}

function runGh(
  root: string,
  args: string[],
  stdin?: string,
): Promise<{ok: boolean; stdout: string; stderr: string}> {
  return new Promise(done => {
    const child = spawn('gh', args, {
      cwd: root,
      stdio: ['pipe', 'pipe', 'pipe'],
    });

    let stdout = '';
    let stderr = '';
    let finished = false;

    const finish = (ok: boolean) => {
      if (finished) return;
      finished = true;
      clearTimeout(timer);
      done({ok, stdout, stderr});
    };

    const timer = setTimeout(() => {
      child.kill();
      finish(false);
    }, GH_TIMEOUT_MS);

    child.stdout.on('data', chunk => {
      stdout += String(chunk);
    });

    child.stderr.on('data', chunk => {
      stderr += String(chunk);
    });

    child.on('error', err => {
      stderr += err.message;
      finish(false);
    });

    child.on('close', code => finish(code === 0));

    if (stdin !== undefined) child.stdin.end(stdin);
    else child.stdin.end();
  });
}

let cachedViewer: Promise<string | null> | null = null;

function ghViewer(root: string): Promise<string | null> {
  if (!cachedViewer) {
    cachedViewer = runGh(root, ['api', 'user', '--jq', '.login']).then(r =>
      r.ok ? r.stdout.trim() || null : null,
    );
  }

  return cachedViewer;
}

const PR_LIST_FIELDS =
  'number,title,url,author,headRefName,baseRefName,additions,deletions,updatedAt,isDraft,reviewRequests';

const prListCache = new Map<
  string,
  {at: number; list: Promise<PullRequestChoice[]>}
>();

interface RawPrListItem {
  number?: unknown;
  title?: unknown;
  url?: unknown;
  author?: {login?: unknown};
  headRefName?: unknown;
  baseRefName?: unknown;
  additions?: unknown;
  deletions?: unknown;
  updatedAt?: unknown;
  isDraft?: unknown;
  reviewRequests?: unknown;
}

function parsePrList(
  json: string,
  viewer: string | null,
  forceReviewRequested = false,
): PullRequestChoice[] {
  try {
    const arr = JSON.parse(json) as RawPrListItem[];
    if (!Array.isArray(arr)) return [];
    const out: PullRequestChoice[] = [];

    for (const item of arr) {
      if (
        typeof item.number !== 'number' ||
        typeof item.title !== 'string' ||
        typeof item.url !== 'string' ||
        typeof item.headRefName !== 'string' ||
        typeof item.baseRefName !== 'string'
      )
        continue;
      const author =
        typeof item.author?.login === 'string' ? item.author.login : '';

      const reqs = Array.isArray(item.reviewRequests)
        ? item.reviewRequests
        : [];

      const requestedByLogin =
        Boolean(viewer) &&
        reqs.some(
          (r: unknown) =>
            r &&
            typeof r === 'object' &&
            'login' in r &&
            (r as {login?: unknown}).login === viewer,
        );

      out.push({
        number: item.number,
        title: item.title,
        url: item.url,
        author,
        branch: item.headRefName,
        base: item.baseRefName,
        additions: typeof item.additions === 'number' ? item.additions : 0,
        deletions: typeof item.deletions === 'number' ? item.deletions : 0,
        updatedAt: parseTimestamp(item.updatedAt) ?? 0,
        isDraft: Boolean(item.isDraft),
        reviewRequested: forceReviewRequested || requestedByLogin,
        authoredByMe: Boolean(viewer && author === viewer),
      });
    }

    return out;
  } catch {
    return [];
  }
}

/**
 * Lists open pull requests for `root` using `gh`, prioritizing review-requested PRs first, then the user's own PRs,
 * then recently updated open PRs. Returns empty when `gh` isn't available or the repository isn't on GitHub.
 */
export function listPullRequests(root: string): Promise<PullRequestChoice[]> {
  const hit = prListCache.get(root);
  if (hit && Date.now() - hit.at < CACHE_MS) return hit.list;

  const list = (async () => {
    const [viewer, rrRes, openRes] = await Promise.all([
      ghViewer(root),
      runGh(root, [
        'pr',
        'list',
        '--state',
        'open',
        '--search',
        'review-requested:@me',
        '--limit',
        '25',
        '--json',
        PR_LIST_FIELDS,
      ]),
      runGh(root, [
        'pr',
        'list',
        '--state',
        'open',
        '--limit',
        '50',
        '--json',
        PR_LIST_FIELDS,
      ]),
    ]);

    const byNum = new Map<number, PullRequestChoice>();

    if (openRes.ok) {
      for (const pr of parsePrList(openRes.stdout, viewer, false))
        byNum.set(pr.number, pr);
    }

    if (rrRes.ok) {
      for (const pr of parsePrList(rrRes.stdout, viewer, true)) {
        const existing = byNum.get(pr.number);
        byNum.set(
          pr.number,
          existing ? {...existing, reviewRequested: true} : pr,
        );
      }
    }

    const rank = (p: PullRequestChoice) =>
      p.reviewRequested ? 0 : p.authoredByMe ? 1 : 2;

    return [...byNum.values()].sort(
      (a, b) => rank(a) - rank(b) || b.updatedAt - a.updatedAt,
    );
  })();

  prListCache.set(root, {at: Date.now(), list});

  return list;
}

/** Reads minimal PR metadata needed to create a worktree for `prNumber`. */
export async function inspectPullRequest(
  root: string,
  prNumber: number,
): Promise<{headRefName: string; baseRefName: string; title: string} | null> {
  const res = await runGh(root, [
    'pr',
    'view',
    String(prNumber),
    '--json',
    'headRefName,baseRefName,title',
  ]);

  if (!res.ok) return null;

  try {
    const raw = JSON.parse(res.stdout) as {
      headRefName?: unknown;
      baseRefName?: unknown;
      title?: unknown;
    };

    if (typeof raw.headRefName !== 'string' || !raw.headRefName) return null;

    return {
      headRefName: raw.headRefName,
      baseRefName:
        typeof raw.baseRefName === 'string' && raw.baseRefName
          ? raw.baseRefName
          : '',
      title: typeof raw.title === 'string' ? raw.title : `PR #${prNumber}`,
    };
  } catch {
    return null;
  }
}

/**
 * Posts a GitHub pull request review (summary + inline comments) using `gh api`.
 */
export async function postPullRequestReview(
  root: string,
  input: PostPrReviewInput,
): Promise<PostPrReviewResult> {
  const slugRes = await runGh(root, [
    'repo',
    'view',
    '--json',
    'nameWithOwner',
    '--jq',
    '.nameWithOwner',
  ]);

  if (!slugRes.ok || !slugRes.stdout.trim()) {
    throw new Error(
      'Could not determine the GitHub repository. Make sure `gh` is installed and signed in.',
    );
  }

  const slug = slugRes.stdout.trim();
  const payload = {
    event: input.event,
    ...(input.body.trim() && {body: input.body}),
    ...(input.comments.length > 0 && {
      comments: input.comments.map(c => ({
        path: c.path,
        line: c.line,
        side: c.side,
        body: c.body,
      })),
    }),
  };

  const res = await runGh(
    root,
    [
      'api',
      '--method',
      'POST',
      '-H',
      'Accept: application/vnd.github+json',
      `repos/${slug}/pulls/${input.prNumber}/reviews`,
      '--input',
      '-',
    ],
    JSON.stringify(payload),
  );

  if (!res.ok) {
    const detail = res.stderr.trim() || res.stdout.trim() || 'gh api failed.';
    throw new Error(`Could not post review to GitHub: ${detail}`);
  }

  try {
    const parsed = JSON.parse(res.stdout) as {html_url?: unknown};

    return {
      ...(typeof parsed.html_url === 'string' && {url: parsed.html_url}),
    };
  } catch {
    return {};
  }
}

function parseTimestamp(value: unknown): number | undefined {
  if (typeof value !== 'string' || !value) return undefined;
  const ms = Date.parse(value);

  return Number.isFinite(ms) ? ms : undefined;
}

export interface PrCheckoutContext {
  /** Current HEAD commit SHA of the branch, when readable. */
  headSha?: string | null;
  /** Committer timestamp of HEAD in Unix ms, when readable. */
  headCommitAt?: number | null;
  /** Unix ms when the worktree was created, if this is a worktree. */
  worktreeCreatedAt?: number | null;
}

/**
 * Whether a pull request looked up by branch name actually belongs to this checkout, rather than an older merged or
 * closed PR from a previously deleted branch of the same name, or a PR that ended before new commits were made here.
 */
export function prMatchesCheckout(
  pr: BranchPr,
  ctx: PrCheckoutContext,
): boolean {
  if (pr.state === 'open' || pr.state === 'draft') return true;

  const endedAt = pr.closedAt;

  if (
    endedAt != null &&
    ctx.worktreeCreatedAt != null &&
    endedAt < ctx.worktreeCreatedAt
  ) {
    return false;
  }

  if (pr.headSha && ctx.headSha && ctx.headSha === pr.headSha) return true;

  if (
    endedAt != null &&
    ctx.headCommitAt != null &&
    ctx.headCommitAt > endedAt
  ) {
    return false;
  }

  return true;
}
