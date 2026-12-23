import type {McpService} from '@n8n-werk/mcp';
import type {InvokeArgs, InvokeResult} from '@n8n-werk/protocol/host-api/ipc';
import type {
  BranchPr,
  IssueLinkSource,
  LinearIssue,
  LinearStatus,
  Placement,
  ProjectIssues,
  ProjectTicketPlan,
} from '@n8n-werk/protocol/host-api/types';

import type {AppContext} from '../app-context';
import {ProjectNotFoundError} from '../dispatcher';
import {
  cachedBranchPr,
  cachedBranchPrFromGitHub,
  prMatchesCheckout,
} from '../git/branch-pr';
import {mapLimit} from '../map-limit';
import {isHiddenThread} from '../pr-review/hidden-thread';
import type {StoredWorktree} from '../sources';
import type {ThreadMeta} from '../stores/workspace/types';
import {
  asRecord,
  asString,
  extractArray,
  extractLabels,
  mcpConnectionState,
  parseJsonLoose,
} from '../todos/adapters';
import {placementOf, projectGitHubSlug} from '../worktrees/worktree-service';
import {couldReplace, issueIdsIn, nextLink, parseIssueRef} from './issue-link';
import {
  orderTickets,
  revisionJson,
  ticketDetail,
  type TicketDetail,
} from './ticket-plan';

/** The user's teams change rarely. */
const TEAMS_MS = 10 * 60_000;
/** An issue's status moves while the user works on it; cached 2 min to keep background polling light. */
const ISSUE_MS = 120_000;
/** Confirmed non-existent IDs (like `loop-515720`) are cached longer so we don't re-query Linear every poll. */
const MISSING_ISSUE_MS = 30 * 60_000;
/** Only scan first-message event logs on cold start for threads active within the last 14 days. */
const MESSAGE_SCAN_WINDOW_MS = 14 * 24 * 60 * 60_000;
/** Recent/assigned issues list for the picker. */
const RECENT_MS = 60_000;
/** A team's workflow statuses change rarely. */
const STATUSES_MS = 10 * 60_000;
/** Linear calls at once: enough to overlap the waits, few enough not to be rate limited. */
const CONCURRENCY = 4;
/** Cap candidate lookups per source so a pasted log with many false matches can't flood Linear. */
const MAX_CANDIDATES = 5;
/** Auto-detected link sources (verified against Linear before persisting, and cleared if Linear confirms not found). */
const AUTO_SOURCES: ReadonlySet<IssueLinkSource> = new Set([
  'branch',
  'pr',
  'message',
]);

const NOT_FOUND = /\bnot found\b|\bdoes not exist\b/i;

function isNotFoundError(msg: string | undefined): boolean {
  return Boolean(msg && NOT_FOUND.test(msg) && !/\btool\b/i.test(msg));
}

/** What's shown when Linear can't be asked: nothing, and no error. */
const disconnected = (): ProjectIssues => ({
  issues: {},
  statuses: {},
  connected: false,
});

type IssueContext = Pick<
  AppContext,
  'store' | 'threads' | 'mcpService' | 'todos' | 'broadcastWorkspace'
>;

type PlanContext = Pick<IssueContext, 'store' | 'mcpService' | 'todos'>;

function linearReader(ctx: PlanContext) {
  const server = () => ctx.todos?.linearServer() ?? 'linear';

  /**
   * The MCP service when the Linear server is connected, by the rule Todos uses. Asking one that's absent, signed out
   * or failing would restart it on every poll and still get nothing.
   */
  function linear(): McpService | undefined {
    const mcp = ctx.mcpService;
    if (!mcp || mcpConnectionState(mcp, server()) !== 'connected')
      return undefined;

    return mcp;
  }

  async function call(
    mcp: McpService,
    tool: string,
    args: Record<string, unknown>,
  ): Promise<unknown> {
    const res = await mcp.callToolRaw(server(), tool, args);
    // Cached background reads catch failures in Expiring; interactive group reads surface them.
    if (res.needsAuth)
      throw new Error('Sign in to Linear to load issues and projects.');
    if (!res.ok)
      throw new Error(
        `Linear ${tool} failed: ${res.error || 'Check your connection.'}`,
      );
    const parsed = parseJsonLoose(res.text, res.structuredContent);
    if (parsed == null)
      throw new Error('Could not read the response from Linear.');

    return parsed;
  }

  async function* projectPages(mcp: McpService, id: string) {
    const seen = new Set<string>();
    let cursor: string | undefined;

    do {
      const page = await call(mcp, 'list_issues', {
        project: id,
        limit: 100,
        ...(cursor && {cursor}),
      });

      const data = asRecord(page);
      const rows = Array.isArray(page)
        ? page
        : (data?.issues ?? data?.nodes ?? data?.items);

      if (!Array.isArray(rows)) throw new Error('Invalid Linear issue list.');
      yield rows;
      if (!data?.hasNextPage) break;
      cursor = asString(data.cursor);
      if (!cursor || seen.has(cursor))
        throw new Error('Linear returned an invalid page cursor.');
      seen.add(cursor);
    } while (cursor);
  }

  return {linear, call, projectPages, server};
}

export interface IssueService {
  groupLinearIssues(
    ...args: InvokeArgs<'groupLinearIssues'>
  ): Promise<InvokeResult<'groupLinearIssues'>>;
  getProjectIssues(
    projectId: string,
    placement?: Placement,
    include?: readonly string[],
  ): Promise<ProjectIssues>;
  setThreadIssue(threadId: string, issue: string | null): void;
  listRecentIssues(query?: string): Promise<LinearIssue[]>;
}

/** Values kept for a while; a load that fails (gives undefined) isn't kept, so the next ask tries again. */
class Expiring<T> {
  private readonly entries = new Map<
    string,
    {at: number; ms: number; value: Promise<T | undefined>}
  >();

  constructor(
    private readonly ms: number,
    private readonly now: () => number,
    private readonly ttl?: (value: T) => number,
  ) {}

  get(key: string, load: () => Promise<T | undefined>): Promise<T | undefined> {
    const hit = this.entries.get(key);
    if (hit && this.now() - hit.at < hit.ms) return hit.value;

    const entry = {
      at: this.now(),
      ms: this.ms,
      value: load().catch(() => undefined),
    };

    this.entries.set(key, entry);
    void entry.value.then(v => {
      if (this.entries.get(key) !== entry) return;
      if (v === undefined) this.entries.delete(key);
      else if (this.ttl) entry.ms = this.ttl(v);
    });

    return entry.value;
  }
}

/**
 * Links threads to Linear issues and reads those issues, through the Linear MCP connection the Todos feature uses. It
 * only reads Linear. Links found automatically are saved when a project's issues are asked for (see
 * `getProjectIssues`); the renderer asks about once a minute while the window is focused.
 */
export function issueService(
  ctx: IssueContext,
  now: () => number = Date.now,
): IssueService {
  const teams = new Expiring<ReadonlySet<string>>(TEAMS_MS, now);
  const issues = new Expiring<LinearIssue | null>(ISSUE_MS, now, v =>
    v === null ? MISSING_ISSUE_MS : ISSUE_MS,
  );

  const statuses = new Expiring<LinearStatus[]>(STATUSES_MS, now);
  const recent = new Expiring<LinearIssue[]>(RECENT_MS, now);
  /** Candidate issue IDs in the first message of threads already read, so each is read once per run of the host. */
  const firstMessageIds = new Map<string, readonly string[]>();

  const {linear, call, projectPages, server} = linearReader(ctx);

  /** The keys of the user's teams, like `CET`; undefined when Linear couldn't be asked. */
  const teamKeys = (mcp: McpService) =>
    teams.get('me', async () => {
      const user = asRecord(await call(mcp, 'get_user', {query: 'me'}));
      if (!user) return undefined;

      return new Set(
        extractArray(user, ['teams'])
          .map(t => asString(asRecord(t)?.key)?.toUpperCase())
          .filter((k): k is string => Boolean(k)),
      );
    });

  const issue = (mcp: McpService, id: string) =>
    issues.get(id, async () => {
      const res = await mcp.callToolRaw(server(), 'get_issue', {id});

      if (!res.ok) {
        const msg = res.error || res.text;

        return !res.needsAuth && isNotFoundError(msg) ? null : undefined;
      }

      const raw = parseJsonLoose(res.text, res.structuredContent);

      return raw === undefined ? null : parseIssue(raw, id);
    });

  const teamStatuses = (mcp: McpService, team: string) =>
    statuses.get(team, async () => {
      const raw = await call(mcp, 'list_issue_statuses', {team});

      return parseStatuses(raw);
    });

  /** Candidate issue IDs in the thread's first message, read from its events once per run of the host. */
  async function firstMessageCandidates(
    t: ThreadMeta,
    keys: ReadonlySet<string>,
  ): Promise<readonly string[]> {
    const cached = firstMessageIds.get(t.id);
    if (cached) return cached;

    if (t.updatedAt > 0 && now() - t.updatedAt > MESSAGE_SCAN_WINDOW_MS) {
      firstMessageIds.set(t.id, []);

      return [];
    }

    const events = await ctx.threads.peekEvents(t.id).catch(() => []);
    const first = events.find(e => e.type === 'turn.started');
    // A thread whose first turn hasn't started yet is read again next time.
    if (first?.type !== 'turn.started') return [];

    const ids = issueIdsIn(first.text, keys);
    firstMessageIds.set(t.id, ids);

    return ids;
  }

  /** First candidate ID that Linear confirms exists. */
  async function firstValidIssue(
    mcp: McpService,
    ids: readonly string[],
  ): Promise<string | undefined> {
    for (const id of ids.slice(0, MAX_CANDIDATES)) {
      if (await issue(mcp, id)) return id;
    }

    return undefined;
  }

  /** The cached pull request of a worktree's branch; GitHub isn't asked here, the sidebar's PR lookups fill the cache. */
  async function worktreePr(
    w: StoredWorktree,
    slug: string | null,
  ): Promise<BranchPr | null> {
    const repo = w.repos[0];
    if (!repo?.branch || repo.branch === repo.baseBranch) return null;

    const pr = await cachedPr(w, repo.repoRoot, repo.branch, slug)?.catch(
      () => null,
    );

    // A PR that ended before the worktree was made belongs to an older branch of the same name.
    return pr && prMatchesCheckout(pr, {worktreeCreatedAt: w.createdAt})
      ? pr
      : null;
  }

  /** The first verified issue ID each source finds for the thread now, looking only where a find could change its link. */
  async function candidates(
    mcp: McpService,
    t: ThreadMeta,
    current: ThreadMeta['issue'],
    w: StoredWorktree | undefined,
    slug: string | null,
    keys: ReadonlySet<string>,
  ): Promise<Partial<Record<IssueLinkSource, string>>> {
    const found: Partial<Record<IssueLinkSource, string>> = {};
    const repo = w?.repos[0];

    if (w && repo?.branch && couldReplace(current, 'branch')) {
      found.branch = await firstValidIssue(mcp, issueIdsIn(repo.branch, keys));
    }

    if (w && !found.branch && couldReplace(current, 'pr')) {
      const pr = await worktreePr(w, slug);

      if (pr) {
        found.pr = await firstValidIssue(
          mcp,
          issueIdsIn(`${pr.title}\n${pr.body ?? ''}`, keys),
        );
      }
    }

    if (!found.branch && !found.pr && couldReplace(current, 'message')) {
      found.message = await firstValidIssue(
        mcp,
        await firstMessageCandidates(t, keys),
      );
    }

    return found;
  }

  /** Saves the links the project's threads should have now; whether any changed. */
  async function reconcile(
    mcp: McpService,
    threads: readonly ThreadMeta[],
    worktrees: readonly StoredWorktree[],
    slug: string | null,
    keys: ReadonlySet<string>,
  ): Promise<boolean> {
    const changed = await mapLimit(threads, CONCURRENCY, async t => {
      const w = t.worktreeId
        ? worktrees.find(x => x.id === t.worktreeId)
        : undefined;

      const initial = ctx.store.thread(t.id)?.issue;
      const autoId =
        initial?.id && AUTO_SOURCES.has(initial.source)
          ? initial.id
          : undefined;

      // Clear stale auto-detected links when Linear confirms the issue doesn't exist (keep on transient errors).
      const staleAuto =
        autoId !== undefined && (await issue(mcp, autoId)) === null;

      const base = staleAuto ? undefined : initial;

      const found = await candidates(mcp, t, base, w, slug, keys);
      // The user may have set or removed the link while the sources were read; decide from the link as it is now.
      const latest = ctx.store.thread(t.id)?.issue;

      if (latest !== initial) {
        const next = nextLink(latest, found);
        if (next === latest || !next) return false;
        ctx.store.updateThread(t.id, {issue: next});

        return true;
      }

      const next = nextLink(base, found);
      if (next === initial) return false;
      ctx.store.updateThread(t.id, {issue: next});

      return true;
    });

    return changed.some(Boolean);
  }

  const getProjectIssues: IssueService['getProjectIssues'] = async (
    projectId,
    placement = 'local',
    include = [],
  ) => {
    const p = ctx.store.project(projectId);
    if (!p) throw new ProjectNotFoundError();

    const mcp = linear();
    if (!mcp) return disconnected();
    const keys = await teamKeys(mcp);
    if (!keys) return disconnected();

    const own = () =>
      ctx.store.threads.filter(
        t =>
          t.projectId === projectId &&
          t.placement === placement &&
          !isHiddenThread(t) &&
          !t.archivedAt,
      );

    if (
      await reconcile(mcp, own(), p.worktrees ?? [], projectGitHubSlug(p), keys)
    )
      ctx.broadcastWorkspace();

    // Archived threads aren't read on every poll; the renderer names the one whose Issue tab is open.
    const ids = [
      ...new Set([
        ...own().flatMap(t => (t.issue?.id ? [t.issue.id] : [])),
        ...include.flatMap(ref => parseIssueRef(ref) ?? []),
      ]),
    ];

    // Keyed by the ID asked for: an issue moved to another team answers to its old ID with a new one.
    const fetched = (
      await mapLimit(
        ids,
        CONCURRENCY,
        async id => [id, await issue(mcp, id)] as const,
      )
    ).filter((e): e is readonly [string, LinearIssue] => Boolean(e[1]));

    const teamList = [...new Set(fetched.map(([, i]) => i.team.key))];
    const lists = await mapLimit(teamList, CONCURRENCY, team =>
      teamStatuses(mcp, team),
    );

    return {
      issues: Object.fromEntries(fetched),
      statuses: Object.fromEntries(
        teamList.flatMap((team, i) => (lists[i] ? [[team, lists[i]]] : [])),
      ),
      connected: true,
    };
  };

  const setThreadIssue: IssueService['setThreadIssue'] = (threadId, input) => {
    if (!ctx.store.thread(threadId)) throw new Error('Thread not found.');
    const id = input === null ? null : parseIssueRef(input);

    if (input !== null && !id)
      throw new Error(
        'Give a Linear issue ID, like ENG-123, or a link to the issue.',
      );

    ctx.store.updateThread(threadId, {
      issue: {id, source: 'user', ...(id ? {provider: 'linear'} : {})},
    });

    ctx.broadcastWorkspace();
  };

  const listRecentIssues: IssueService['listRecentIssues'] = async (
    query?: string,
  ) => {
    const mcp = linear();
    if (!mcp) return [];

    const q = query?.trim() ?? '';
    const cacheKey = q ? `q:${q.toLowerCase()}` : 'me';

    return (
      (await recent.get(cacheKey, async () => {
        const args: Record<string, unknown> = q
          ? {query: q, limit: 20}
          : {assignee: 'me', limit: 20};

        const raw = await call(mcp, 'list_issues', args);

        return parseIssues(raw);
      })) ?? []
    );
  };

  const groupLinearIssues: IssueService['groupLinearIssues'] = async (
    projectId,
    input,
  ) => {
    if (!ctx.store.project(projectId)) throw new ProjectNotFoundError();
    const mcp = linear();
    if (!mcp)
      throw new Error(
        'Connect to Linear and sign in to load issues and projects.',
      );

    if (input.query !== undefined) {
      const args = input.query ? {query: input.query, limit: 20} : {limit: 20};
      const [tickets, projects] = await Promise.all([
        call(mcp, 'list_issues', args),
        call(mcp, 'list_projects', {
          ...args,
          fields: ['id', 'name', 'summary'],
        }),
      ]);

      return {
        issues: parseIssues(tickets),
        projects: extractArray(projects, ['projects', 'nodes', 'items']).map(
          parseProject,
        ),
      };
    }

    const selected = await mapLimit(
      [...new Set(input.issueIds)],
      CONCURRENCY,
      async id => {
        const ticket = parseIssue(await call(mcp, 'get_issue', {id}), id);
        if (!ticket) throw new Error(`Could not read Linear issue ${id}.`);

        return ticket;
      },
    );

    const linked = await mapLimit(
      [...new Set(input.linearProjectIds)],
      CONCURRENCY,
      async id => {
        const project = parseProject(
          await call(mcp, 'get_project', {query: id}),
        );

        const tickets: LinearIssue[] = [];
        for await (const rows of projectPages(mcp, id))
          tickets.push(...parseIssues(rows));

        return {project: {...project, id}, tickets};
      },
    );
    // Keep the full get_issue result when a project also lists that issue.

    const all = new Map(selected.map(ticket => [ticket.id, ticket]));

    for (const {tickets} of linked) {
      for (const ticket of tickets) {
        if (!all.has(ticket.id)) all.set(ticket.id, ticket);
      }
    }

    return {
      issues: [...all.values()],
      projects: linked.map(({project, tickets}) => ({
        ...project,
        issueIds: [...new Set(tickets.map(t => t.id))],
      })),
    };
  };

  return {
    getProjectIssues,
    setThreadIssue,
    listRecentIssues,
    groupLinearIssues,
  };
}

const MAX_PROJECTS = 8;
const MAX_TICKETS = 50;
const MAX_EXTERNAL_BLOCKERS = 25;

export interface LinearSnapshot {
  projects: (ProjectTicketPlan['projects'][number] & {
    summary?: string;
    issueIds: string[];
  })[];
  details: TicketDetail[];
  extraIssues: LinearIssue[];
  aliases: [string, string][];
  statuses: [string, string][];
  /** Projects whose issue listing failed: their `issueIds` are not the full list. */
  unlisted: string[];
  /** Linked projects whose own row could not be read, with the tickets their listing gave. */
  unread: {id: string; issueIds: string[]}[];
  warnings: string[];
  complete: boolean;
}

export function snapshotComplete(snapshot: LinearSnapshot): boolean {
  return snapshot.complete;
}

function planGroup(
  ctx: Pick<PlanContext, 'store'>,
  projectId: string,
  groupId: string,
) {
  const workspace = ctx.store.project(projectId);
  if (!workspace) throw new ProjectNotFoundError();
  const group = workspace.groups?.find(g => g.id === groupId);
  if (!group && groupId !== 'default')
    throw new Error('Project not found in this workspace.');

  return group;
}

/** Deliberately bypass background caches and thread reconciliation on launch. */
export async function ticketPlan(
  ctx: PlanContext,
  projectId: string,
  groupId: string,
  selectedIds?: string[],
): Promise<ProjectTicketPlan> {
  const snapshot = await fetchLinearSnapshot(
    ctx,
    projectId,
    groupId,
    selectedIds,
  );

  return planFromSnapshot(ctx, projectId, groupId, snapshot);
}

export async function validateProjectTicket(
  ctx: PlanContext,
  projectId: string,
  groupId: string,
  id: string,
): Promise<LinearIssue> {
  const snapshot = await fetchLinearSnapshot(ctx, projectId, groupId, [id]);
  const ticket = planFromSnapshot(
    ctx,
    projectId,
    groupId,
    snapshot,
  ).tickets.find(t => t.issue.id === id);

  if (!ticket)
    throw new Error(
      'Could not verify this ticket in Linear. Refresh and try again.',
    );
  if (ticket.state !== 'ready')
    throw new Error('Ticket is not ready. ' + ticket.reason);

  return ticket.issue;
}

export async function fetchLinearSnapshot(
  ctx: PlanContext,
  projectId: string,
  groupId: string,
  selectedIds?: string[],
): Promise<LinearSnapshot> {
  const group = planGroup(ctx, projectId, groupId);
  const snapshot: LinearSnapshot = {
    projects: [],
    details: [],
    extraIssues: [],
    aliases: [],
    statuses: [],
    unlisted: [],
    unread: [],
    warnings: [],
    complete: true,
  };

  if (!group?.issueIds.length && !group?.linearProjectIds.length)
    return snapshot;
  const {warnings} = snapshot;

  // Intentional planning limits aren't a failed refresh of the Linear tab.
  function failed(message: string) {
    snapshot.complete = false;
    warnings.push(message);
  }

  const {linear, call, projectPages} = linearReader(ctx);
  const mcp = linear();

  if (!mcp) {
    failed('Connect to Linear and sign in to load this plan.');

    return snapshot;
  }

  const projectIds = [...new Set(group.linearProjectIds)];
  if (projectIds.length > MAX_PROJECTS)
    warnings.push(
      `Only the first ${MAX_PROJECTS} Linear projects were checked.`,
    );
  const linked = await mapLimit(projectIds, CONCURRENCY, async id => {
    const project = await call(mcp, 'get_project', {query: id})
      .then(raw => {
        const row = asRecord(raw);
        const description = [
          asString(row?.summary) ?? asString(row?.goal),
          asString(row?.description),
        ]
          .filter(Boolean)
          .join('\n\n');

        return {...parseProject(raw), id, ...(description && {description})};
      })
      .catch(() => {
        failed(`Could not read Linear project ${id}.`);
      });

    const issues: LinearIssue[] = [];

    try {
      for await (const rows of projectPages(mcp, id)) {
        const parsed = parseIssues(rows);
        if (parsed.length !== rows.length)
          failed(`Some issues in ${id} could not be read.`);
        issues.push(...parsed);
      }
    } catch {
      snapshot.unlisted.push(id);
      failed(`Could not list issues for ${id}.`);
    }

    return {id, project, issues};
  });

  const listed = new Map(linked.flatMap(p => p.issues).map(i => [i.id, i]));
  const direct = [...new Set(group.issueIds)];
  const ids = [
    ...new Set([
      ...direct,
      ...linked.slice(0, MAX_PROJECTS).flatMap(p => p.issues.map(i => i.id)),
    ]),
  ];

  // Verify membership against the live lists. Fetch details only for the approved tickets and their blockers.
  if (selectedIds) {
    const member = (id: string) => direct.includes(id) || listed.has(id);
    // A direct link Linear moved to another team is shown, and so selected, by its new ID.
    const moved = new Map<string, string>();

    if (!selectedIds.every(member))
      await mapLimit(
        direct.filter(id => !selectedIds.includes(id)),
        CONCURRENCY,
        async id => {
          const now = await call(mcp, 'get_issue', {id})
            .then(raw => parseIssue(raw, '')?.id)
            .catch(() => undefined);

          if (now && selectedIds.includes(now) && !member(now))
            moved.set(now, id);
        },
      );

    const members = selectedIds.flatMap(id =>
      member(id) ? id : (moved.get(id) ?? []),
    );

    ids.splice(0, ids.length, ...members);
  }

  if (ids.length > MAX_TICKETS)
    warnings.push(`Only the first ${MAX_TICKETS} tickets were checked.`);
  const details = new Map<string, TicketDetail>();
  const aliases = new Map<string, string>();
  const statuses = new Map<string, string>();

  const readIssue = async (id: string) => {
    const raw = asRecord(
      await call(mcp, 'get_issue', {id, includeRelations: true}),
    );

    const issue = parseIssue(raw, '');
    if (!raw || !issue || parseIssueRef(issue.id) !== issue.id)
      throw new Error('Invalid issue');
    // parseIssue defaults a missing type to unstarted for display. Never infer readiness from that.
    issue.status = issueStatus(raw, 'unknown');
    statuses.set(id, issue.status.type);
    statuses.set(issue.id, issue.status.type);

    if (issue.status.type === 'unknown') snapshot.complete = false;

    return ticketDetail(issue, raw);
  };

  // Direct links beyond the planning budget still need their own display rows.
  const records = await mapLimit(
    ids.slice(0, Math.max(MAX_TICKETS, direct.length)),
    CONCURRENCY,
    async id => {
      try {
        return await readIssue(id);
      } catch {
        failed(`Could not read details for ${id}.`);
        const issue = listed.get(id);
        if (!issue || parseIssueRef(issue.id) !== issue.id) return undefined;

        return ticketDetail(
          {...issue, status: {name: 'Unknown', type: 'unknown'}},
          {},
        );
      }
    },
  );

  const extra = new Map<string, LinearIssue>();
  records.forEach((record, index) => {
    const id = ids[index];
    if (!record || !id) return;
    const canonical = record.issue.id;
    if (canonical !== id) aliases.set(id, canonical);
    if (index < MAX_TICKETS) {
      if (!record.blockers) snapshot.complete = false;
      if (!details.has(canonical)) details.set(canonical, record);
    } else if (!details.has(canonical)) extra.set(canonical, record.issue);
  });

  for (const [id, issue] of listed) {
    if (!details.has(id) && !aliases.has(id) && !extra.has(id))
      extra.set(id, issue);
  }

  for (const {id, project, issues} of linked) {
    const issueIds = [...new Set(issues.map(i => aliases.get(i.id) ?? i.id))];

    if (project) snapshot.projects.push({...project, issueIds});
    else snapshot.unread.push({id, issueIds});
  }

  const external = [
    ...new Set([...details.values()].flatMap(d => d.blockers ?? [])),
  ].filter(id => !statuses.has(id));

  if (external.length > MAX_EXTERNAL_BLOCKERS)
    warnings.push('Too many external blockers to verify them all.');
  await mapLimit(
    external.slice(0, MAX_EXTERNAL_BLOCKERS),
    CONCURRENCY,
    async id => {
      try {
        await readIssue(id);
      } catch {
        failed(`Could not verify blocker ${id}.`);
      }
    },
  );

  snapshot.aliases = [...aliases];
  snapshot.details = [...details.values()];
  snapshot.extraIssues = [...extra.values()];
  snapshot.statuses = [...statuses];

  return snapshot;
}

export function linksFromSnapshot(
  snapshot: LinearSnapshot,
): InvokeResult<'groupLinearIssues'> {
  return {
    projects: snapshot.projects.map(
      ({description: _description, ...project}) => project,
    ),
    issues: [...snapshot.details.map(d => d.issue), ...snapshot.extraIssues],
    ...(snapshot.aliases.length > 0 && {aliases: snapshot.aliases}),
  };
}

export function planFromSnapshot(
  ctx: Pick<PlanContext, 'store'>,
  projectId: string,
  groupId: string,
  snapshot: LinearSnapshot,
): ProjectTicketPlan {
  const group = planGroup(ctx, projectId, groupId);
  if (!group) return {projects: [], tickets: [], warnings: []};
  const {details} = snapshot;
  const warnings = [...snapshot.warnings];
  const projects = snapshot.projects
    .slice(0, MAX_PROJECTS)
    .map(({issueIds: _issueIds, ...project}) => project);

  // Revalidate the exact project context the launcher will include alongside the ticket.
  const scope = revisionJson({
    projectId,
    groupId,
    name: group.name,
    goal: group.description,
    projects,
  });

  const tickets = orderTickets(details, new Map(snapshot.statuses), scope);

  if (tickets.some(t => t.state === 'unknown'))
    warnings.push('Some tickets have unverified status or dependencies.');

  return {projects, tickets, warnings: warnings.sort()};
}

function parseProject(raw: unknown) {
  const row = asRecord(raw);
  const id = asString(row?.id);
  const name = asString(row?.name);
  if (!id || !name) throw new Error('Could not read a Linear project.');

  const summary = asString(row?.summary);

  return {id, name, ...(summary && {summary})};
}

function parseIssues(raw: unknown): LinearIssue[] {
  return extractArray(raw, ['issues', 'nodes', 'items'])
    .map(item => parseIssue(item, ''))
    .filter((i): i is LinearIssue => Boolean(i));
}

/** The PR lookup the sidebar last made for the worktree's branch: through `gh` here, or GitHub's API for Cloud. */
function cachedPr(
  w: StoredWorktree,
  root: string,
  branch: string,
  slug: string | null,
): Promise<BranchPr | null> | undefined {
  if (placementOf(w) !== 'cloud') return cachedBranchPr(root, branch);

  return slug ? cachedBranchPrFromGitHub(slug, branch) : undefined;
}

/**
 * An issue as `get_issue` gives it: `{id: 'CET-1296', title, url, status: 'In Progress', statusType: 'started',
 * team: 'Core Execution', assignee: 'Name', priority: {value, name}, labels: ['backend'], description, attachments}`.
 * Object-shaped fields (`state: {name, type}`, `team: {key, name}`) are read too. Null when it isn't an issue.
 */
export function parseIssue(raw: unknown, asked: string): LinearIssue | null {
  const r = asRecord(raw);
  if (!r) return null;
  const id = (asString(r.identifier) ?? asString(r.id) ?? asked).toUpperCase();
  const title = asString(r.title);
  const url = asString(r.url);
  if (!title || !url || !parseIssueRef(id)) return null;

  const assignee = asString(r.assignee) ?? asString(asRecord(r.assignee)?.name);
  const priority =
    asString(asRecord(r.priority)?.name) ??
    asString(r.priorityLabel) ??
    asString(r.priority);

  const description = asString(r.description);
  const attachments = issueAttachments(r);

  return {
    id,
    provider: 'linear',
    title,
    url,
    status: issueStatus(r),
    team: issueTeam(r, id),
    ...(assignee && {assignee}),
    ...(priority && {priority}),
    labels: extractLabels(r.labels) ?? [],
    ...(description && {description}),
    ...(attachments.length && {attachments}),
  };
}

function issueStatus(
  r: Record<string, unknown>,
  fallback = 'unstarted',
): LinearStatus {
  const state = asRecord(r.state) ?? asRecord(r.status);

  return {
    name: asString(state?.name) ?? asString(r.status) ?? 'Unknown',
    type: asString(state?.type) ?? asString(r.statusType) ?? fallback,
  };
}

function issueTeam(
  r: Record<string, unknown>,
  id: string,
): LinearIssue['team'] {
  const team = asRecord(r.team);

  return {
    // The ID's prefix is the team's key; `get_issue` names the team but doesn't give its key.
    key: asString(team?.key) ?? id.slice(0, id.lastIndexOf('-')),
    name: asString(team?.name) ?? asString(r.team) ?? '',
  };
}

function issueAttachments(
  r: Record<string, unknown>,
): NonNullable<LinearIssue['attachments']> {
  return extractArray(r, ['attachments']).flatMap(a => {
    const title = asString(asRecord(a)?.title);
    const url = asString(asRecord(a)?.url);

    return title && url ? [{title, url}] : [];
  });
}

/**
 * A team's statuses as `list_issue_statuses` gives them (`[{id, type, name}]`), in the team's display order.
 * Within each type the call lists them in reverse (Linear shows In Progress, Review, Blocked; the call gives Blocked,
 * Review, In Progress), so each type's run is turned around; the types keep the order they first appear in.
 */
export function parseStatuses(raw: unknown): LinearStatus[] {
  const byType = new Map<string, LinearStatus[]>();

  for (const row of extractArray(raw, ['statuses', 'states', 'nodes'])) {
    const name = asString(asRecord(row)?.name);
    const type = asString(asRecord(row)?.type);
    if (!name || !type) continue;
    byType.set(type, [...(byType.get(type) ?? []), {name, type}]);
  }

  return [...byType.values()].flatMap(list => list.reverse());
}
