import type {
  LinearStatus,
  ProjectIssues,
} from '@n8n-werk/protocol/host-api/types';

/** A section of the Threads list grouped by issue status. */
export interface StatusGroup {
  /** 'none' for No issue, else `status:<name>`, the same across teams. */
  key: string;
  /** The status the group stands for, as its first team names it; null for No issue. */
  status: LinearStatus | null;
  /** Its worktrees, in the order they were given. */
  worktreeIds: string[];
  /** The main checkout's threads linked to its status; for No issue, every main-checkout thread. */
  mainThreadIds: string[];
  /** Folded until the user opens it: Done and Canceled. */
  defaultFolded: boolean;
}

/** Started first, then not started, backlog, anything else (triage, unknown), then done and canceled. */
const TYPE_RANK: Record<string, number> = {
  started: 0,
  unstarted: 1,
  backlog: 2,
  completed: 4,
  canceled: 5,
};

const rankOf = (type: string) => TYPE_RANK[type] ?? 3;
const DONE_RANK = 4;
const nameKey = (name: string) => `status:${name.trim().toLowerCase()}`;

/**
 * The Threads list grouped by the status of each place's Linear issue: No issue first (the main checkout lives there,
 * with worktrees that have no issue or whose issue isn't read yet), then the statuses of the issues' teams by type,
 * keeping each team's order within a type, with Done and Canceled last and folded. Statuses named alike across teams
 * share a group, placed where the first team lists it. A main-checkout thread linked to an issue shows under No issue
 * and under its issue's status too. Groups with nothing in them are left out, except No issue, unless
 * `emptyFallback` is false: a project without the main checkout has nothing to show there.
 */
export function groupByStatus({
  worktrees,
  mainThreads,
  issues,
  emptyFallback = true,
}: {
  /** The worktrees, in list order, with the issue each shows. */
  worktrees: readonly {id: string; issueId: string | null}[];
  /** The main checkout's threads, in list order, with their issue. */
  mainThreads: readonly {id: string; issueId: string | null}[];
  issues: ProjectIssues | null;
  emptyFallback?: boolean;
}): StatusGroup[] {
  /** Each status by its name, in the order teams list them. */
  const known = new Map<string, {status: LinearStatus; seq: number}>();

  /** The status's group's key, adding the status in order the first time its name comes up. */
  const add = (status: LinearStatus): string => {
    const key = nameKey(status.name);
    if (!known.has(key)) known.set(key, {status, seq: known.size});

    return key;
  };

  for (const list of Object.values(issues?.statuses ?? {}))
    for (const status of list) add(status);

  const none: StatusGroup = {
    key: 'none',
    status: null,
    worktreeIds: [],
    mainThreadIds: [],
    defaultFolded: false,
  };

  const groups = new Map<string, StatusGroup & {seq: number}>();

  /** The group of an issue's status, or null when the issue is unknown or not read yet. */
  const groupOf = (issueId: string | null): StatusGroup | null => {
    const read = issueId ? issues?.issues[issueId]?.status : undefined;
    if (!read) return null;
    // A status its team's list didn't have still gets a group, after the team's own of its type.
    const key = add(read);
    const {status, seq} = known.get(key) ?? {status: read, seq: known.size};
    let group = groups.get(key);

    if (!group) {
      group = {
        key,
        status,
        worktreeIds: [],
        mainThreadIds: [],
        defaultFolded: rankOf(status.type) >= DONE_RANK,
        seq,
      };

      groups.set(key, group);
    }

    return group;
  };

  for (const w of worktrees)
    (groupOf(w.issueId) ?? none).worktreeIds.push(w.id);

  for (const t of mainThreads) {
    const g = groupOf(t.issueId);
    if (g) g.mainThreadIds.push(t.id);
    else none.mainThreadIds.push(t.id);
  }

  const sorted = [...groups.values()]
    .sort(
      (x, y) =>
        rankOf(x.status?.type ?? '') - rankOf(y.status?.type ?? '') ||
        x.seq - y.seq,
    )
    .map(({seq: _, ...group}) => group);

  const listNone =
    emptyFallback ||
    none.worktreeIds.length > 0 ||
    none.mainThreadIds.length > 0;

  return listNone ? [none, ...sorted] : sorted;
}
